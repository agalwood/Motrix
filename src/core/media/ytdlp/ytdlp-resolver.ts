import { spawn as nodeSpawn } from 'node:child_process'
import {
  classifyMediaUrl,
  isMediaSiteUrl,
  isYouTubeUrl,
} from '@shared/lib/media-url'
import {
  type MediaFormat,
  mediaFormatKeySchema,
} from '@shared/schemas/media-format'
import type { YtdlpMaxHeight } from '@shared/schemas/media-settings'
import type {
  DirectResolution,
  MediaQualityHint,
  MediaResolution,
  MediaResolveOptions,
  MuxResolution,
  SegmentedResolution,
} from './media-resolver'
import { containerForFormats, pageFormatPlans } from './page-formats'
import { resolvePageSegments } from './page-segments'
import { type PageStream, parsePageStream } from './page-stream'
import type { QuickJsPaths } from './quickjs-session'
import { type YouTubeInfo, youtubeChunks } from './youtube-chunks'
import {
  canonicalPublicMediaUrl,
  isPublicMediaUrl,
  isYtdlpAbort,
  safeYtdlpArgs,
  spawnResolve,
  throwIfYtdlpAborted,
  YtdlpExecutionError,
} from './ytdlp-execution'
import type { SpawnLike } from './ytdlp-locator'

/**
 * yt-dlp backed media resolver.
 *
 * Runs `yt-dlp --dump-single-json` to ask a site extractor for the real
 * stream URLs, then maps the answer onto Motrix's media contracts: separate
 * video + audio streams become a `mux` resolution (downloaded by the segment
 * downloader and muxed by FFmpeg), a single self-contained stream becomes a
 * `direct` resolution whose URL replaces the page URL in the normal HTTP
 * path.
 *
 * Unsupported results distinguish URLs no extractor claims from media pages
 * whose streams Motrix cannot download.
 */

const DIRECT_FORMAT_FILTER = "[protocol~='^https?$']"
export const DEFAULT_YTDLP_FORMAT = `bv*${DIRECT_FORMAT_FILTER}+ba${DIRECT_FORMAT_FILTER}/b${DIRECT_FORMAT_FILTER}`
const RESOLVE_TIMEOUT_MS = 60_000

export type YtdlpResolveOutcome =
  | { status: 'resolved'; resolution: MediaResolution }
  | { status: 'unsupported' | 'failed'; reason: string }

export interface YtdlpResolveOptions {
  binaryPath: string
  /** yt-dlp `-f` selector. Defaults to best video + best audio. */
  format?: string
  selection?: { key: string; mux: boolean }
  sortByHeight?: boolean
  proxy?: string
  signal?: AbortSignal
  timeoutMs?: number
  spawnImpl?: SpawnLike
  quickjs?: QuickJsPaths
  canRefresh?: () => boolean
}

interface RawFormat {
  url?: string
  ext?: string
  protocol?: string
  vcodec?: string
  acodec?: string
  height?: number
  http_headers?: Record<string, string>
}

interface RawInfo extends YouTubeInfo {
  is_live?: boolean
  has_drm?: boolean
  title?: string
  ext?: string
  duration?: number
  url?: string
  vcodec?: string
  acodec?: string
  protocol?: string
  http_headers?: Record<string, string>
  requested_formats?: RawFormat[]
  format_id?: string
}

const DIRECT_PROTOCOLS = new Set(['https', 'http'])

function isDirectProtocol(protocol: string | undefined): boolean {
  // `m3u8_native` / `http_dash_segments` are manifests or segment lists, not
  // fetchable single files; the HLS/DASH pipelines own those.
  return protocol === undefined || DIRECT_PROTOCOLS.has(protocol)
}

export { containerForFormats }

function headerSet(
  ...sources: readonly (Record<string, string> | undefined)[]
) {
  const headers: Record<string, string> = {}
  for (const source of sources) {
    if (!source) continue
    for (const [name, value] of Object.entries(source)) {
      if (typeof value === 'string' && value.length > 0) headers[name] = value
    }
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

export function buildYtdlpArgs(
  url: string,
  options: Omit<
    YtdlpResolveOptions,
    'binaryPath' | 'spawnImpl' | 'timeoutMs'
  > & { listFormats?: boolean }
): string[] {
  const args = safeYtdlpArgs(options.proxy, options.listFormats)
  if (!args || !isPublicMediaUrl(url)) {
    throw new Error('Unsupported public media request')
  }
  // Reinspect all public streams. No value from the selected row or the
  // settings format expression is passed to the extractor for exact choices.
  if (options.selection) return [...args, '--ignore-no-formats-error']
  if (options.listFormats) {
    if (options.format?.trim()) args.push('--format', options.format.trim())
    return [...args, '--ignore-no-formats-error']
  }
  if (options.sortByHeight) {
    // Extractor preferences can outrank user sort fields unless force is set.
    args.push(
      '--format-sort-force',
      '--format-sort',
      'height,vext:mp4,aext:m4a'
    )
  }
  args.push('--format', options.format?.trim() || DEFAULT_YTDLP_FORMAT)
  return args
}

/** Map parsed yt-dlp output onto a Motrix media resolution. */
export function mapYtdlpInfo(
  info: RawInfo
): DirectResolution | MuxResolution | null {
  const requested = (info.requested_formats ?? []).filter((f) => f.url)
  const headers = headerSet(info.http_headers)

  if (requested.length >= 2) {
    const video = requested.find((f) => f.vcodec && f.vcodec !== 'none')
    const audio = requested.find((f) => f.acodec && f.acodec !== 'none')
    if (
      video?.url &&
      audio?.url &&
      isDirectProtocol(video.protocol) &&
      isDirectProtocol(audio.protocol)
    ) {
      const mux: MuxResolution = {
        kind: 'mux',
        videoUrl: video.url,
        audioUrl: audio.url,
        container: containerForFormats(video.ext, audio.ext),
        headers: headerSet(video.http_headers, audio.http_headers, headers),
        ...(info.title ? { title: info.title } : {}),
        ...(typeof info.duration === 'number'
          ? { durationSec: info.duration }
          : {}),
      }
      return mux
    }
    // When multiple streams were selected, an unsupported pair must be declined;
    // requested[0] is typically video-only and would silently discard audio.
    return null
  }

  const single = requested.length === 1 ? requested[0] : undefined
  const protocol = single?.protocol ?? info.protocol
  const url = single?.url ?? info.url
  if (!url || !isDirectProtocol(protocol)) return null
  const ext = single?.ext ?? info.ext
  const direct: DirectResolution = {
    kind: 'direct',
    url,
    headers: headerSet(single?.http_headers, headers),
    ...(info.title && ext
      ? { filename: `${info.title}.${ext}` }
      : info.title
        ? { title: info.title }
        : {}),
    ...(info.title ? { title: info.title } : {}),
    ...(typeof info.duration === 'number'
      ? { durationSec: info.duration }
      : {}),
  }
  return direct
}

const UNSUPPORTED_MARKERS = [
  ['unsupported url', 'unsupported-url'],
  ['no suitable extractor', 'unsupported-url'],
  ['requested format is not available', 'format-unavailable'],
  ['this video is unavailable', 'video-unavailable'],
  ['sign in to confirm', 'sign-in-required'],
  ['confirm your age', 'sign-in-required'],
  ['video unavailable', 'video-unavailable'],
  ['drm', 'drm-protected'],
] as const

/** Only stable reason codes may reach the caller; stderr can contain signed URLs. */
export function unsupportedReason(stderr: string) {
  const lower = stderr.toLowerCase()
  return UNSUPPORTED_MARKERS.find(([marker]) => lower.includes(marker))?.[1]
}

export function looksUnsupported(stderr: string): boolean {
  return unsupportedReason(stderr) !== undefined
}

/** --dump-single-json emits one object. Diagnostics can contain braces. */
export function parseYtdlpStdout<T>(stdout: string): T {
  const lines = stdout.trim().split(/\r?\n/)
  const start = lines.findIndex((line) => line.trimStart().startsWith('{'))
  let end = lines.length - 1
  while (end >= 0 && !lines[end].trimEnd().endsWith('}')) end--
  if (start < 0 || end < start) throw new Error('no JSON object on stdout')
  return JSON.parse(lines.slice(start, end + 1).join('\n')) as T
}

// Preserve the format label and extension through filename sanitization,
// including for long titles with multibyte characters.
function selectedTitle(title: string | undefined, format: MediaFormat): string {
  const descriptor = [
    format.height && `${format.height}p`,
    format.fps && `${format.fps}fps`,
    (format.videoCodec ?? format.audioCodec)?.split('.')[0],
    format.kind === 'audio' &&
      format.bitrate &&
      `${Math.round(format.bitrate)}kbps`,
    format.language,
  ]
    .filter(Boolean)
    .join(' ')
  const suffix = descriptor ? ` [${descriptor}]` : ''
  const budget = 190 - suffix.length
  let name = ''
  let bytes = 0
  for (const character of title?.trim() || 'download') {
    bytes += Buffer.byteLength(character)
    if (bytes > budget) break
    name += character
  }
  return name.trimEnd() + suffix
}

// Refresh only a public YouTube track after a rejected transfer. A normal
// preview never probes or downloads any media. The refresh has its own
// lifetime because the original selection request has already completed.
function youtubeTrackFactory(
  page: string,
  options: YtdlpResolveOptions,
  info: RawInfo
) {
  const sourceId = info.id
  if (
    !isYouTubeUrl(page) ||
    typeof sourceId !== 'string' ||
    !sourceId ||
    info.is_live ||
    info.has_drm
  )
    return
  let pending: Promise<YouTubeInfo | undefined> | undefined
  let remaining = 2
  const fetchInfo = async (signal: AbortSignal) => {
    if (options.canRefresh?.() === false || remaining-- <= 0) return
    const result = await spawnResolve(
      options.binaryPath,
      buildYtdlpArgs(page, { listFormats: true, proxy: options.proxy }),
      options.timeoutMs ?? RESOLVE_TIMEOUT_MS,
      options.spawnImpl ?? (nodeSpawn as unknown as SpawnLike),
      { input: `${page}\n`, signal, quickjs: options.quickjs }
    )
    if (result.code !== 0 || options.canRefresh?.() === false) return
    return parseYtdlpStdout<YouTubeInfo>(result.stdout)
  }
  const refresh = (signal: AbortSignal) =>
    (pending ??= fetchInfo(signal).finally(() => {
      pending = undefined
    }))
  return (stream: PageStream) => youtubeChunks(stream, sourceId, refresh)
}

function chunkedResolution(
  prepare: ReturnType<typeof youtubeTrackFactory>,
  durationSec: number | undefined,
  streams: (PageStream | undefined)[],
  title?: string,
  container?: 'mp4' | 'mkv'
): SegmentedResolution | undefined {
  const [primary, secondary] = streams
  if (!prepare || !primary || !title || (streams.length > 1 && !secondary))
    return
  const ext = container ?? primary.ext
  if (ext !== 'mp4' && ext !== 'webm' && ext !== 'm4a' && ext !== 'mkv') return
  const video = prepare(primary)
  const audio = secondary && prepare(secondary)
  if (!video || (secondary && !audio)) return
  return {
    kind: 'segments',
    transport: 'dash',
    video,
    audio,
    container: ext,
    title,
    durationSec,
    headers: video.httpChunks?.headers,
  }
}

/** Ask yt-dlp for the stream URLs or a sanitized extraction failure. */
export async function resolveWithYtdlp(
  url: string,
  options: YtdlpResolveOptions
): Promise<YtdlpResolveOutcome> {
  throwIfYtdlpAborted(options.signal)
  const targetUrl = canonicalPublicMediaUrl(url)
  if (!targetUrl) return { status: 'unsupported', reason: 'not-allowed' }
  if (!safeYtdlpArgs(options.proxy))
    return { status: 'unsupported', reason: 'proxy-credentials-unsupported' }
  try {
    const result = await spawnResolve(
      options.binaryPath,
      buildYtdlpArgs(targetUrl, options),
      options.timeoutMs ?? RESOLVE_TIMEOUT_MS,
      options.spawnImpl ?? (nodeSpawn as unknown as SpawnLike),
      {
        ...(options.signal ? { signal: options.signal } : {}),
        input: `${targetUrl}\n`,
        quickjs: options.quickjs,
      }
    )
    throwIfYtdlpAborted(options.signal)
    if (result.code !== 0) {
      const reason = unsupportedReason(result.stderr)
      return {
        status: reason ? 'unsupported' : 'failed',
        reason: reason ?? 'extraction-failed',
      }
    }
    const info = parseYtdlpStdout<RawInfo>(result.stdout)
    const prepare = youtubeTrackFactory(targetUrl, options, info)
    if (options.selection) {
      const { key, mux } = options.selection
      const plan = pageFormatPlans(info, targetUrl, mux).find(
        (entry) => entry.format.key === key
      )
      if (!plan) return { status: 'unsupported', reason: 'format-unavailable' }
      const entry = plan.format.entry
      const title = entry
        ? entry.title || `#${entry.index}`
        : typeof info.title === 'string'
          ? info.title
          : undefined
      const duration = entry
        ? plan.entryDuration
        : typeof info.duration === 'number' &&
            Number.isFinite(info.duration) &&
            info.duration >= 0
          ? info.duration
          : undefined
      const selected = selectedTitle(title, plan.format)
      if (plan.container) {
        const resolution = await resolvePageSegments(
          plan,
          plan.container,
          selected,
          duration,
          options.proxy,
          options.signal,
          prepare
        )
        return { status: 'resolved', resolution }
      }
      const [primary, audio] = plan.streams
      const chunked = chunkedResolution(
        prepare,
        duration,
        plan.streams,
        selected,
        audio ? containerForFormats(primary.ext, audio.ext) : undefined
      )
      if (chunked) return { status: 'resolved', resolution: chunked }
      // The selected pair is already ordered and validated by pageFormatPlans.
      // Generic extractors can omit the codec names even on separate tracks.
      if (audio) {
        return {
          status: 'resolved',
          resolution: {
            kind: 'mux',
            videoUrl: primary.url,
            audioUrl: audio.url,
            title: selected,
            durationSec: duration,
            container: containerForFormats(primary.ext, audio.ext),
            headers: primary.http_headers,
          },
        }
      }
      return {
        status: 'resolved',
        resolution: {
          kind: 'direct',
          url: primary.url,
          filename: `${selected}.${plan.format.ext}`,
          title,
          durationSec: duration,
          headers: primary.http_headers,
        },
      }
    }
    const resolution = mapYtdlpInfo(info)
    if (resolution && prepare) {
      const candidates = info.requested_formats?.length
        ? info.requested_formats
        : [info]
      const urls =
        resolution.kind === 'mux'
          ? [resolution.videoUrl, resolution.audioUrl]
          : [resolution.url]
      const tracks = urls.map((url) =>
        parsePageStream(
          candidates.find((c) => c.url === url),
          true
        )
      )
      const chunked = chunkedResolution(
        prepare,
        resolution.durationSec,
        tracks,
        info.title,
        resolution.kind === 'mux' ? resolution.container : undefined
      )
      if (chunked) return { status: 'resolved', resolution: chunked }
    }
    return resolution
      ? { status: 'resolved', resolution }
      : {
          status: 'unsupported',
          reason: 'no-direct-stream',
        }
  } catch (error) {
    if (isYtdlpAbort(error)) throw error
    return {
      status: 'failed',
      reason:
        error instanceof YtdlpExecutionError
          ? error.reason
          : 'extraction-failed',
    }
  }
}

export interface YtdlpResolverDeps {
  /** Resolves the yt-dlp binary path; returns null when yt-dlp is absent. */
  resolveBinaryPath: (signal?: AbortSignal) => Promise<string | null>
  readOptions?: () => {
    enabled: boolean
    configuredBinaryPath?: string
    maxHeight?: YtdlpMaxHeight
    format?: string
    proxy?: string
    proxyUnsupportedReason?: 'proxy-bypass-unsupported'
  }
  /**
   * Whether the FFmpeg mux pipeline can accept a two-stream resolution.
   * When false (FFmpeg absent, or the shell has no media pipeline) the
   * resolver asks yt-dlp for a single progressive stream instead, so the
   * caller still gets a file rather than a mux task it cannot run.
   */
  isMuxAvailable?: () => boolean | Promise<boolean>
  spawnImpl?: SpawnLike
  quickjs?: QuickJsPaths
}

const PROGRESSIVE_FORMAT = `b[ext=mp4]${DIRECT_FORMAT_FILTER}/b${DIRECT_FORMAT_FILTER}`

/**
 * Map a submitter's quality hint onto a yt-dlp `-f` selector.
 *
 * - audioOnly → best audio stream, single format (never a mux pair), which
 *   the receiver routes to MP3 extraction after the download.
 * - height    → direct streams at or below the cap. The height-first sort
 *   resolves ties in favor of MP4/M4A without lowering the selected height.
 * - no hint   → the settings default (or the progressive fallback when no
 *   mux pipeline can run).
 */
export function buildQualityFormat(
  hint: MediaQualityHint,
  muxAvailable: boolean
): string {
  if (hint.audioOnly)
    return `bestaudio${DIRECT_FORMAT_FILTER}/best[acodec!=none]${DIRECT_FORMAT_FILTER}`
  const height = hint.height
  if (!height) {
    return muxAvailable ? DEFAULT_YTDLP_FORMAT : PROGRESSIVE_FORMAT
  }
  const video = `[height<=${height}]${DIRECT_FORMAT_FILTER}`
  return muxAvailable
    ? `bv*${video}+ba${DIRECT_FORMAT_FILTER}/b${video}`
    : `b${video}`
}

/**
 * Build a `MediaResolver` backed by yt-dlp.
 *
 * Decline unmatched links or automatic requests when extraction is disabled.
 * The caller decides how to handle an unclaimed page for its submission source.
 */
export function createYtdlpMediaResolver(
  deps: YtdlpResolverDeps,
  isMediaSite: (url: string) => boolean = isMediaSiteUrl
) {
  return async (
    url: string,
    cookieHeader?: string,
    resolverOptions?: MediaResolveOptions
  ): Promise<
    MediaResolution | { kind: 'unavailable'; reason: string } | null
  > => {
    const signal = resolverOptions?.signal
    throwIfYtdlpAborted(signal)
    // Site-specific plugins may use credentials before this fallback is reached.
    // The generic extractor cannot preserve browser Cookie scope, so decline.
    const targetUrl = canonicalPublicMediaUrl(url)
    const forced = resolverOptions?.forcePageExtraction === true
    const unavailable = (reason: string) => ({
      kind: 'unavailable' as const,
      reason,
    })
    const key = resolverOptions?.formatKey
    if (key !== undefined && !mediaFormatKeySchema.safeParse(key).success)
      return unavailable('format-unavailable')
    if (!targetUrl) return forced || key ? unavailable('not-allowed') : null
    const kind = classifyMediaUrl(targetUrl)
    if (kind === 'direct-file') return key ? unavailable('not-allowed') : null
    // Extension choices retain the browser format lookup's site allowlist.
    // Only the desktop's per-task intent admits an otherwise unknown page.
    if (
      resolverOptions?.qualityHint
        ? !isMediaSite(targetUrl)
        : !forced && kind !== 'video-page'
    )
      return key ? unavailable('not-allowed') : null
    const readOptions = () => {
      const global = deps.readOptions?.()
      if (!global || !resolverOptions?.taskProxy) return global
      return { ...global, proxy: resolverOptions.taskProxy }
    }
    const initialOptions = readOptions()
    if (!initialOptions?.enabled)
      return forced || key ? unavailable('disabled') : null

    if (cookieHeader) return unavailable('credentials-unsupported')
    const proxyFailure = (options: typeof initialOptions) =>
      options.proxyUnsupportedReason ??
      (safeYtdlpArgs(options.proxy) ? null : 'proxy-credentials-unsupported')
    const initialFailure = proxyFailure(initialOptions)
    if (initialFailure) return unavailable(initialFailure)

    const permittedOptions = () => {
      const options = readOptions()
      return options?.enabled &&
        options.configuredBinaryPath === initialOptions.configuredBinaryPath &&
        (!key || options.proxy === initialOptions.proxy) &&
        !proxyFailure(options)
        ? options
        : null
    }
    const binaryPath = await deps.resolveBinaryPath(signal)
    throwIfYtdlpAborted(signal)
    if (!permittedOptions()) return unavailable('settings-changed')
    if (!binaryPath) return unavailable('binary-missing')
    const muxAvailable = (await deps.isMuxAvailable?.()) ?? false
    throwIfYtdlpAborted(signal)
    const options = permittedOptions()
    if (!options) return unavailable('settings-changed')
    const hint =
      resolverOptions?.qualityHint ??
      (options.maxHeight ? { height: options.maxHeight } : undefined)
    const exact = resolverOptions?.exactHeight
    const exactFilter = `[height=${exact}]${DIRECT_FORMAT_FILTER}`
    const format = exact
      ? muxAvailable
        ? `bv*${exactFilter}+ba${DIRECT_FORMAT_FILTER}/b${exactFilter}`
        : `b${exactFilter}`
      : hint
        ? buildQualityFormat(hint, muxAvailable)
        : options.format?.trim() ||
          (muxAvailable ? DEFAULT_YTDLP_FORMAT : PROGRESSIVE_FORMAT)
    const outcome = await resolveWithYtdlp(targetUrl, {
      binaryPath,
      canRefresh: () => {
        const current = permittedOptions()
        return !!current && current.proxy === options.proxy
      },
      ...(key ? { selection: { key, mux: muxAvailable } } : { format }),
      sortByHeight: Boolean(hint?.height && !hint.audioOnly),
      ...(options.proxy ? { proxy: options.proxy } : {}),
      quickjs: deps.quickjs,
      ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
      ...(signal ? { signal } : {}),
    })
    throwIfYtdlpAborted(signal)
    if (!permittedOptions()) return unavailable('settings-changed')
    if (outcome.status === 'resolved') return outcome.resolution
    return unavailable(outcome.reason)
  }
}
