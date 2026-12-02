import { parseDash } from '@core/media/dash-parser'
import { parseHlsMaster, parseHlsMedia } from '@core/media/hls-parser'
import { admitMediaRequest } from '@core/media/media-request-policy'
import type { SegmentPlan } from '@core/media/segment-plan'
import { MediaParseError } from '@core/media/segment-plan'
import type { ResolvedHls } from '@core/plugin/resolve-to-hls'
import type { CreateRequestReceipt } from '@core/task/create-request-id'
import type { MediaManifest } from '@core/task/media-meta-store'
import type {
  MediaJob,
  MediaTaskCoordinator,
} from '@core/task/media-task-coordinator'
import type { SourceMeta } from '@shared/types/task'
import { BridgeReceiverError } from '../errors'
import type { AdaptedDash, AdaptedHls } from '../submit-download-adapter'
import { ensureMediaExtension } from './media-final-name'

export interface AdaptedResolvedHls {
  createdAt?: number
  taskId: string
  saveDir: string
  finalName: string
  sourceMeta: SourceMeta
  receipt?: CreateRequestReceipt
  resolved: ResolvedHls
}

export interface HlsDashPipelineDeps {
  fetchManifest: (
    url: string,
    opts: { headers?: Record<string, string> }
  ) => Promise<string>
  coordinator: Pick<MediaTaskCoordinator, 'submit'>
  /** Reject before fetching manifests or creating a task if FFmpeg is absent. */
  assertFfmpegAvailable?: () => Promise<void>
}

/**
 * Pipeline for HLS and DASH manifests. Fetches and parses the manifest,
 * builds a MediaJob, and hands it to MediaTaskCoordinator.start.
 *
 * HLS flow:
 *  - MASTER playlist (contains #EXT-X-STREAM-INF): parseHlsMaster → fetch
 *    variantUrl → parseHlsMedia (video); if audioUrl present → fetch it →
 *    parseHlsMedia (audio).
 *  - MEDIA playlist directly: parseHlsMedia (video only).
 *
 * DASH flow: parseDash → { video, audio? }.
 *
 * Error mapping:
 *  - Fetch failure → BridgeReceiverError('transient-failure', …)
 *  - MediaParseError → BridgeReceiverError(e.code, e.message)
 */
export class HlsDashPipeline {
  constructor(private readonly deps: HlsDashPipelineDeps) {}

  async dispatchResolved(
    adapted: AdaptedResolvedHls
  ): Promise<{ taskId: string }> {
    await this.deps.assertFfmpegAvailable?.()
    const { resolved } = adapted
    const parse = (input: {
      playlist: string
      baseUrl: string
    }): SegmentPlan => {
      const baseUrl = admitMediaRequest(input.baseUrl, resolved.requestPolicy)
      if (!input.playlist.startsWith('#EXTM3U')) {
        throw new BridgeReceiverError(
          'invalid-payload',
          'Invalid HLS playlist header'
        )
      }
      if (/^#EXT-X-STREAM-INF:/m.test(input.playlist)) {
        throw new BridgeReceiverError(
          'unsupported-master',
          'Resolve the HLS media playlist before submission'
        )
      }
      if (!/^#EXT-X-ENDLIST\s*$/m.test(input.playlist)) {
        throw new BridgeReceiverError(
          'unsupported-live',
          'Resolved HLS requires a complete VOD playlist'
        )
      }
      const plan = parseHlsMedia(input.playlist, baseUrl)
      if (plan.segments.length === 0 || plan.segments.length > 100_000) {
        throw new BridgeReceiverError(
          'invalid-payload',
          'Invalid HLS segment count'
        )
      }
      for (const part of plan.init
        ? [plan.init, ...plan.segments]
        : plan.segments) {
        admitMediaRequest(part.url, resolved.requestPolicy)
        if (part.key) admitMediaRequest(part.key.uri, resolved.requestPolicy)
        const range = part.byteRange
        if (
          range &&
          (!Number.isSafeInteger(range.offset) ||
            range.offset < 0 ||
            !Number.isSafeInteger(range.length) ||
            range.length <= 0 ||
            !Number.isSafeInteger(range.offset + range.length))
        ) {
          throw new BridgeReceiverError(
            'invalid-payload',
            'Invalid HLS byte range'
          )
        }
      }
      return plan
    }
    try {
      const video = parse(resolved)
      const audio = resolved.audio ? parse(resolved.audio) : undefined
      const manifests: MediaManifest[] = [
        { name: 'video.m3u8', url: resolved.baseUrl, text: resolved.playlist },
        ...(resolved.audio
          ? [
              {
                name: 'audio.m3u8' as const,
                url: resolved.audio.baseUrl,
                text: resolved.audio.playlist,
              },
            ]
          : []),
      ]
      return await this.deps.coordinator.submit({
        taskId: adapted.taskId,
        ...(adapted.createdAt !== undefined
          ? { createdAt: adapted.createdAt }
          : {}),
        receipt: adapted.receipt,
        kind: 'hls',
        video,
        ...(audio ? { audio } : {}),
        manifests,
        headers: sanitizeResolvedHeaders(resolved.headers),
        keyHeaders: sanitizeResolvedHeaders(
          resolved.keyHeaders ?? resolved.headers
        ),
        requestPolicy: resolved.requestPolicy,
        saveDir: adapted.saveDir,
        finalName: ensureMediaExtension(
          adapted.finalName,
          resolved.container,
          true
        ),
        sourceMeta: adapted.sourceMeta,
      })
    } catch (error) {
      if (error instanceof MediaParseError)
        throw new BridgeReceiverError(error.code, error.message)
      throw error
    }
  }

  async dispatch(
    adapted: AdaptedHls | AdaptedDash
  ): Promise<{ taskId: string }> {
    await this.deps.assertFfmpegAvailable?.()
    const { fetchManifest, coordinator } = this.deps
    const headers = adapted.sanitizedHeaders
    // ffmpeg needs an output extension or it can't pick a muxer (exit 234) —
    // a manifest-derived finalName may lack one. Compute once for all branches.
    const finalName = ensureMediaExtension(adapted.finalName, adapted.container)

    // --- fetch primary manifest ---
    let manifestText: string
    try {
      manifestText = await fetchManifest(adapted.manifestUrl, { headers })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new BridgeReceiverError(
        'transient-failure',
        `manifest fetch failed: ${msg}`
      )
    }

    try {
      if (adapted.kind === 'dash') {
        // DASH
        const { video, audio } = parseDash(manifestText, adapted.manifestUrl)
        const job: MediaJob = {
          taskId: adapted.taskId,
          kind: 'dash',
          manifests: [
            {
              name: 'manifest.mpd',
              url: adapted.manifestUrl,
              text: manifestText,
            },
          ],
          video,
          ...(audio !== undefined ? { audio } : {}),
          headers,
          saveDir: adapted.saveDir,
          finalName,
          sourceMeta: adapted.sourceMeta,
          ...(adapted.durationSec !== undefined
            ? { durationSec: adapted.durationSec }
            : {}),
        }
        return coordinator.submit(job)
      }

      // HLS
      const isMaster = manifestText.includes('#EXT-X-STREAM-INF')

      if (isMaster) {
        const { variantUrl, audioUrl } = parseHlsMaster(
          manifestText,
          adapted.manifestUrl
        )

        let variantText: string
        try {
          variantText = await fetchManifest(variantUrl, { headers })
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          throw new BridgeReceiverError(
            'transient-failure',
            `variant fetch failed: ${msg}`
          )
        }
        const video = parseHlsMedia(variantText, variantUrl)
        const manifests: MediaManifest[] = [
          { name: 'master.m3u8', url: adapted.manifestUrl, text: manifestText },
          { name: 'video.m3u8', url: variantUrl, text: variantText },
        ]

        let audioJob: ReturnType<typeof parseHlsMedia> | undefined
        if (audioUrl !== undefined) {
          let audioText: string
          try {
            audioText = await fetchManifest(audioUrl, { headers })
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            throw new BridgeReceiverError(
              'transient-failure',
              `audio fetch failed: ${msg}`
            )
          }
          audioJob = parseHlsMedia(audioText, audioUrl)
          manifests.push({ name: 'audio.m3u8', url: audioUrl, text: audioText })
        }

        const job: MediaJob = {
          taskId: adapted.taskId,
          kind: 'hls',
          manifests,
          video,
          ...(audioJob !== undefined ? { audio: audioJob } : {}),
          headers,
          saveDir: adapted.saveDir,
          finalName,
          sourceMeta: adapted.sourceMeta,
          ...(adapted.durationSec !== undefined
            ? { durationSec: adapted.durationSec }
            : {}),
        }
        return coordinator.submit(job)
      }

      // Media playlist (not master)
      const video = parseHlsMedia(manifestText, adapted.manifestUrl)
      const job: MediaJob = {
        taskId: adapted.taskId,
        kind: 'hls',
        manifests: [
          { name: 'video.m3u8', url: adapted.manifestUrl, text: manifestText },
        ],
        video,
        headers,
        saveDir: adapted.saveDir,
        finalName,
        sourceMeta: adapted.sourceMeta,
        ...(adapted.durationSec !== undefined
          ? { durationSec: adapted.durationSec }
          : {}),
      }
      return coordinator.submit(job)
    } catch (e) {
      if (e instanceof MediaParseError) {
        throw new BridgeReceiverError(e.code, e.message)
      }
      throw e
    }
  }
}

function sanitizeResolvedHeaders(
  headers: Record<string, string> = {}
): Record<string, string> {
  const controlled = new Set([
    'host',
    'content-length',
    'connection',
    'transfer-encoding',
    'upgrade',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'range',
  ])
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !controlled.has(name.toLowerCase())
    )
  )
}
