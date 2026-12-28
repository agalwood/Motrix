import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  type MediaCatalog,
  type MediaInspectionFailure,
  mediaLanguageSchema,
} from '@shared/schemas/media-selection'
import type { PublishSubtitle } from '../subtitle-files'
import { type PageFormatPlan, pageFormatPlans } from './page-formats'
import { emptyFormatReason } from './page-stream'
import type { QuickJsPaths } from './quickjs-session'
import { safeYtdlpArgs, spawnResolve } from './ytdlp-execution'
import type { SpawnLike } from './ytdlp-locator'
import {
  buildYtdlpArgs,
  parseYtdlpStdout,
  unsupportedReason,
} from './ytdlp-resolver'

export class MediaInspectionError extends Error {
  constructor(readonly failure: MediaInspectionFailure) {
    super('Media inspection failed')
  }
}

function inspectionFailure(output: string): MediaInspectionFailure {
  // Do not match numbers, error words or query parameters in signed URLs.
  const stderr = output.replace(/https?:\/\/\S+/gi, '')
  if (
    /\bHTTP (?:Error )?429\b|too many requests|rate[ -]limit(?:ed| exceeded)/i.test(
      stderr
    )
  )
    return 'rateLimited'
  if (
    /no such option|unrecognized (?:arguments|option)|unknown option/i.test(
      stderr
    )
  )
    return 'incompatible'
  if (/\btimed? ?out\b/i.test(stderr)) return 'timeout'
  if (/proxy error|proxy authentication|HTTP Error 407/i.test(stderr))
    return 'proxy'
  if (
    /login required|log in to|sign in|private video|members.only|HTTP Error 401/i.test(
      stderr
    )
  )
    return 'restricted'
  if (
    /no supported JavaScript runtime|no (?:usable |available )?JS runtime|javascript runtime (?:is )?(?:not found|unavailable)/i.test(
      stderr
    )
  )
    return 'jsRuntime'
  const reason = unsupportedReason(stderr)
  switch (reason) {
    case 'unsupported-url':
      return 'unsupportedPage'
    case 'sign-in-required':
      return 'restricted'
    case 'drm-protected':
      return 'drm'
    case 'video-unavailable':
      return 'unavailable'
  }
  if (
    /network is unreachable|connection (?:refused|reset)|name resolution|unable to resolve|unable to download webpage|certificate verify failed/i.test(
      stderr
    )
  )
    return 'network'
  return reason === 'format-unavailable' ? 'unavailable' : 'failed'
}

type Track = MediaCatalog['subtitles'][number]
type SubtitleFormat = {
  ext?: string
  url?: string
  name?: string
  protocol?: string
}
interface Info {
  title?: string
  duration?: number
  formats?: unknown[]
  thumbnail?: string
  thumbnails?: { url?: string; width?: number; height?: number }[]
  format_id?: string
  height?: number
  requested_formats?: { format_id?: string }[]
  subtitles?: Record<string, SubtitleFormat[]>
  automatic_captions?: Record<string, SubtitleFormat[]>
}
function pageCatalog(
  info: Info,
  plans: PageFormatPlan[],
  preferred: PageFormatPlan | undefined
): MediaCatalog {
  const subtitles: Track[] = []
  for (const [automatic, group] of [
    [false, info.subtitles],
    [true, info.automatic_captions],
  ] as const) {
    for (const [language, formats] of Object.entries(group ?? {})) {
      if (
        !mediaLanguageSchema.safeParse(language).success ||
        !Array.isArray(formats)
      )
        continue
      const usable = formats.filter(
        (f) => f && typeof f.url === 'string' && /^https?:\/\//i.test(f.url)
      )
      const track =
        usable.find((f) => f.ext === 'vtt') ??
        usable.find((f) => f.ext === 'srt')
      if (track?.ext !== 'vtt' && track?.ext !== 'srt') continue
      subtitles.push({
        key: `${automatic ? 'auto' : 'manual'}:${language}`,
        language,
        automatic,
        name:
          typeof track.name === 'string' ? track.name.slice(0, 160) : language,
        ext: track.ext,
      })
    }
  }
  const formats = plans.map((plan) => plan.format)
  return {
    ...(typeof info.duration === 'number' &&
      Number.isFinite(info.duration) &&
      info.duration >= 0 && { duration: info.duration }),
    title: typeof info.title === 'string' ? info.title.slice(0, 500) : '',
    formats,
    heights: [
      ...new Set(
        formats.flatMap((row) =>
          row.kind === 'video' && row.height ? [row.height] : []
        )
      ),
    ].sort((a, b) => b - a),
    defaultAvailable: !!preferred,
    defaultFormatKey: preferred?.format.key,
    defaultHeight: preferred?.format.height ?? null,
    // Subtitles are page-scoped, never copy them between playlist entries.
    subtitles: formats.some((f) => f.entry) ? [] : subtitles,
  }
}

function defaultPlan(
  info: Info,
  plans: PageFormatPlan[],
  tool: PageTool,
  invalidSelector: boolean
) {
  if (!plans.length || invalidSelector) return
  // Multiple items require an explicit choice in the same compact menu.
  if (plans.some((p) => p.format.entry?.index !== plans[0].format.entry?.index))
    return
  const videos = plans.filter((p) => p.format.kind === 'video')
  const cap = tool.maxHeight
  if (cap && videos.length)
    return videos.find((p) => p.format.height && p.format.height <= cap)
  const ids =
    Array.isArray(info.requested_formats) && info.requested_formats.length
      ? info.requested_formats.map((f) => f?.format_id)
      : [info.format_id]
  const selected = plans.find(
    (p) =>
      p.streams.length === ids.length &&
      p.streams.every((s, i) => s.format_id === ids[i])
  )
  if (tool.customFormat && !cap) return selected
  if (selected && (selected.format.kind === 'video' || !videos.length))
    return selected
  return videos[0] ?? plans[0]
}

export interface PageTool {
  quickjs?: QuickJsPaths
  binary: string
  spawn: SpawnLike
  proxy?: string
  customFormat?: string
  maxHeight?: number | null
  mux: boolean
}
export async function inspectPage(
  url: string,
  tool: PageTool,
  signal: AbortSignal,
  onCover?: (url: string, proxy?: string) => void
) {
  // Both page entry points inspect the same public catalog. A saved selector
  // influences only the default. Its failure must not hide manual alternatives.
  const inspect = (format?: string) =>
    spawnResolve(
      tool.binary,
      buildYtdlpArgs(url, { proxy: tool.proxy, format, listFormats: true }),
      60_000,
      tool.spawn,
      { input: `${url}\n`, signal, quickjs: tool.quickjs }
    )
  const selector = tool.maxHeight ? undefined : tool.customFormat
  let result = await inspect(selector)
  // A syntactically invalid custom selector fails before yt-dlp emits metadata.
  const invalidSelector =
    !!selector &&
    result.code !== 0 &&
    /(?:invalid format|syntaxerror|invalid filter)/i.test(result.stderr)
  if (invalidSelector) result = await inspect()
  if (result.code !== 0)
    throw new MediaInspectionError(inspectionFailure(result.stderr))
  const info = parseYtdlpStdout<
    Info & {
      has_drm?: boolean
      _has_drm?: boolean
      is_live?: boolean
      live_status?: string
      availability?: string
      entries?: unknown[]
    }
  >(result.stdout)
  if (info.has_drm === true) throw new MediaInspectionError('drm')
  if (info.is_live === true || info.live_status === 'is_live')
    throw new MediaInspectionError('live')
  const plans = pageFormatPlans(info, url, tool.mux)
  // Keep audio-only alternatives available, but never silently drop the
  // requested video merely because the mux pipeline is unavailable.
  const withFfmpeg =
    !tool.mux && !plans.some((p) => p.format.kind === 'video')
      ? pageFormatPlans(info, url, true)
      : []
  if (!plans.length) {
    if (withFfmpeg.length) throw new MediaInspectionError('ffmpeg')
    if (info._has_drm === true) throw new MediaInspectionError('drm')
    if (info.live_status === 'is_upcoming')
      throw new MediaInspectionError('unavailable')
    if (
      info.availability &&
      ['private', 'needs_auth', 'premium_only', 'subscriber_only'].includes(
        info.availability
      )
    )
      throw new MediaInspectionError('restricted')
    const failure = emptyFormatReason(info.entries ?? info.formats ?? [info])
    if (failure) throw new MediaInspectionError(failure)
    // --ignore-no-formats-error can return exit 0 and only storyboard images.
    // Classify bounded diagnostics only after ruling out usable media.
    const reason = inspectionFailure(result.stderr)
    if (reason !== 'failed' && reason !== 'unavailable')
      throw new MediaInspectionError(reason)
  }
  if (onCover) {
    const candidates = Array.isArray(info.thumbnails)
      ? info.thumbnails.filter(
          (t) =>
            typeof t?.url === 'string' &&
            t.width &&
            t.width >= 160 &&
            t.width <= 1280 &&
            (!t.height || t.width / t.height < 3)
        )
      : []
    const cover =
      candidates.sort(
        (a, b) =>
          Math.abs((a.width ?? 0) - 320) - Math.abs((b.width ?? 0) - 320)
      )[0]?.url ?? info.thumbnail
    if (typeof cover === 'string') onCover(cover, tool.proxy)
  }
  const blockedVideo =
    withFfmpeg.some((p) => p.format.kind === 'video') && !selector
  return pageCatalog(
    info,
    plans,
    blockedVideo ? undefined : defaultPlan(info, plans, tool, invalidSelector)
  )
}
export async function writePageSubtitles(
  url: string,
  videoPath: string,
  tracks: Track[],
  tool: PageTool,
  signal: AbortSignal,
  publish: PublishSubtitle
) {
  const dir = path.dirname(videoPath)
  const video = await stat(videoPath)
  const stem = path.parse(videoPath).name
  const args = safeYtdlpArgs(tool.proxy)
  if (!args) throw new Error('proxy')
  for (const track of tracks) {
    signal.throwIfAborted()
    const stage = await mkdtemp(path.join(dir, '.motrix-captions-'))
    try {
      const result = await spawnResolve(
        tool.binary,
        [
          ...args.filter((arg) => arg !== '--dump-single-json'),
          '--no-simulate',
          track.automatic ? '--write-auto-subs' : '--write-subs',
          '--sub-langs',
          `^${track.language}$`,
          '--sub-format',
          track.ext,
          '--paths',
          stage,
          '--output',
          'caption.%(ext)s',
        ],
        90_000,
        tool.spawn,
        { input: `${url}\n`, signal, quickjs: tool.quickjs }
      )
      if (result.code !== 0) throw new Error('subtitles')
      const files = (await readdir(stage, { withFileTypes: true })).filter(
        (f) => f.isFile() && f.name.endsWith(`.${track.ext}`)
      )
      if (files.length !== 1) throw new Error('subtitles')
      const file = path.join(stage, files[0].name)
      const size = (await stat(file)).size
      if (!size || size > 16 * 1024 * 1024) throw new Error('subtitles')
      const bytes = await readFile(file)
      if (
        track.ext === 'vtt' &&
        !bytes
          .toString('utf8', 0, 24)
          .replace(/^\uFEFF/, '')
          .startsWith('WEBVTT')
      )
        throw new Error('subtitles')
      if (!bytes.includes(Buffer.from('-->')))
        throw new Error('Empty subtitle track')
      const target = path.join(
        dir,
        `${stem}.${track.language}${track.automatic ? '.auto' : ''}.${track.ext}`
      )
      signal.throwIfAborted()
      const current = await stat(videoPath)
      if (
        current.dev !== video.dev ||
        current.ino !== video.ino ||
        current.size !== video.size
      )
        throw new Error('Video changed')
      await publish(file, target, bytes)
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
}
