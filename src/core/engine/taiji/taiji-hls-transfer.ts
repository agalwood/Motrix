import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { newEngineTaskId } from '@core/lib/ids'
import { parseHlsMaster } from '@core/media/hls-parser'
import type { AppliedDownloadProxyPolicyReader } from '@core/proxy/applied-download-proxy-policy'
import type { MediaManifest } from '@core/task/media-meta-store'
import type {
  HlsTransfer,
  MediaCoordinatorDeps,
} from '@core/task/media-task-coordinator'
import { MediaTransferError } from '@core/task/media-transfer-error'
import { admitHttpSource } from '@core/task/source-admission'
import { assertValidHttpHeader } from '@shared/lib/http-header-validation'
import { taskSchedulingSchema } from '@shared/schemas/task-scheduling'
import type { EngineSettings } from '@shared/types/settings'
import { z } from 'zod'
import { taijiFailure } from './taiji-failure'
import type { TaijiRpcClient } from './taiji-rpc-client'

const transferStatus = z.object({
  status: z.enum([
    'waiting',
    'active',
    'paused',
    'complete',
    'removed',
    'error',
  ]),
  errorKind: z.string().optional(),
  completedLength: z.coerce.number().int().nonnegative(),
  downloadSpeed: z.coerce.number().nonnegative(),
  scheduling: taskSchedulingSchema.optional(),
  media: z
    .object({
      tracks: z.array(
        z.object({
          kind: z.string(),
          segmentsDone: z.number().int().nonnegative(),
        })
      ),
    })
    .optional(),
})

// addMedia accepts one URL. A selected audio playlist must be reachable
// alongside the chosen video through that same, unambiguous master.
function selectsBothTracks(manifests: MediaManifest[]): boolean {
  const master = manifests[0]
  if (manifests.length !== 3 || master.name !== 'master.m3u8') return false
  const video = manifests.find((m) => m.name === 'video.m3u8')
  const audio = manifests.find((m) => m.name === 'audio.m3u8')
  if (!video || !audio) return false
  try {
    const selected = parseHlsMaster(master.text, master.url)
    return selected.variantUrl === video.url && selected.audioUrl === audio.url
  } catch {
    return false
  }
}

/** Keep the elected tracks, container and proxy policy of the host's plan. */
export function createTaijiHlsTransfer(
  rpc: TaijiRpcClient,
  route: AppliedDownloadProxyPolicyReader,
  settings: () => EngineSettings,
  available: () => boolean
): NonNullable<MediaCoordinatorDeps['makeHlsTransfer']> {
  return (job, directory) => {
    const manifests = job.manifests ?? []
    const manifest = manifests[0]
    if (job.kind !== 'hls' || !manifest || !available()) return undefined
    const snapshot = route.snapshot()
    if (
      !/\.mp4$/i.test(job.finalName) ||
      job.taskProxy ||
      !snapshot ||
      snapshot.noProxy ||
      (manifest.text.match(/^#EXT-X-STREAM-INF:/gm)?.length ?? 0) > 1 ||
      (manifest.text.match(/^#EXT-X-MEDIA:/gm)?.length ?? 0) > 1 ||
      (job.audio && !selectsBothTracks(manifests)) ||
      [job.video, job.audio].some(
        (plan) =>
          plan &&
          (plan.container !== 'fmp4' ||
            !plan.isComplete ||
            !plan.init ||
            plan.init.key ||
            plan.segments.some((part) => part.key))
      )
    )
      return undefined

    const url = admitHttpSource(manifest.url)
    const header = Object.entries(job.headers).map(([name, value]) => {
      assertValidHttpHeader(name, value)
      return `${name}: ${value}`
    })
    const gid = newEngineTaskId(undefined, 'HLS')
    const controller = new AbortController()
    const { signal } = controller
    let active = false
    let settled: Promise<string> | undefined
    const output = path.join(directory, 'output.mp4')
    const playlist = path.join(directory, '.taiji-b', gid, 'preview.m3u8')

    const run = async (publish: Parameters<HlsTransfer['run']>[0]) => {
      const engine = settings()
      let attempted = false
      let completed = false
      try {
        await route.runWithSnapshot(async (current, lease) => {
          if (!current || current.noProxy || current.proxy !== snapshot.proxy)
            throw new Error('Media route changed')
          signal.throwIfAborted()
          lease.assertCurrent()
          attempted = true
          const returned = await rpc.addMedia(url, {
            gid,
            dir: directory,
            header,
            'media-template': 'output.{ext}',
            'media-muxer': 'native',
            'no-meta': 'true',
            'media-output-format': 'mp4',
            ...(current.proxy ? { 'all-proxy': current.proxy } : {}),
            ...(!Object.keys(job.headers).some(
              (k) => k.toLowerCase() === 'user-agent'
            ) && engine.userAgent
              ? { 'user-agent': engine.userAgent }
              : {}),
            'max-tries': String(engine.maxTries),
            'retry-wait': String(engine.retryWait),
            timeout: String(engine.socketTimeout),
            'connect-timeout': String(engine.connectTimeout),
          })
          if (returned !== gid) throw new Error('Unexpected media task ID')
          active = true
        })
        for (;;) {
          signal.throwIfAborted()
          const view = transferStatus.parse(
            await rpc.tellStatus(gid, [
              'status',
              'errorKind',
              'completedLength',
              'downloadSpeed',
              'media',
              'scheduling',
            ])
          )
          signal.throwIfAborted()
          const failure =
            view.status === 'error' && taijiFailure(view.errorKind)
          if (failure) throw new MediaTransferError(failure)
          if (view.status === 'error' || view.status === 'removed')
            throw new Error('Media transfer failed')
          completed = view.status === 'complete'
          const tracks = view.media?.tracks ?? []
          const video =
            tracks.find((t) => t.kind === 'video')?.segmentsDone ?? 0
          const audio =
            tracks.find((t) => t.kind === 'audio')?.segmentsDone ?? 0
          // The engine fetches the master again. Reject a missing track
          // before the coordinator marks both legs complete and publishes it.
          if (completed && job.audio && (!video || !audio))
            throw new Error('Missing selected media track')
          publish({
            scheduling: view.scheduling,
            video,
            audio,
            bytes: view.completedLength,
            speed: view.downloadSpeed,
            completed,
          })
          if (completed) {
            if (!(await lstat(output)).isFile())
              throw new Error('Missing media output')
            return output
          }
          await delay(500, undefined, { signal })
        }
      } catch (error) {
        if (!signal.aborted && error instanceof MediaTransferError) throw error
        // Native errors may echo a signed URL or request credentials.
        throw new Error(signal.aborted ? 'mux-aborted' : 'mux-failed')
      } finally {
        // An add can lose its reply. Only clean up a task whose identity we
        // know, never an unrelated task that rejected a duplicate GID.
        let owned = active
        active = false
        if (!owned && attempted) {
          const row = await rpc.tellStatus(gid, ['dir']).catch(() => null)
          owned = row?.dir === directory
        }
        if (owned) {
          if (!completed) await rpc.forceRemove(gid).catch(() => {})
          await rpc.removeDownloadResult(gid).catch(() => {})
        }
      }
    }

    const transfer: HlsTransfer = {
      gid,
      run: (publish) => (settled ??= run(publish)),
      activeGids: () => (active ? [gid] : []),
      async cancel() {
        controller.abort()
        await settled?.catch(() => {})
      },
      async preview() {
        if (!active || signal.aborted) return null
        const result = await rpc.getMediaPreview(gid)
        if (
          !active ||
          signal.aborted ||
          result.status !== 'ready' ||
          result.playlist !== playlist ||
          !(await lstat(playlist)).isFile()
        )
          return null
        return playlist
      },
    }
    return transfer
  }
}
