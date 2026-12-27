import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  type MediaCatalog,
  type MediaInspectionFailure,
  mediaLanguageSchema,
} from '@shared/schemas/media-selection'
import type { PublishSubtitle } from '../subtitle-files'
import { pageFormatPlans } from './page-formats'
import { safeYtdlpArgs, spawnResolve } from './ytdlp-execution'
import { parseFormatEntries } from './ytdlp-formats'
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

function inspectionFailure(stderr: string): MediaInspectionFailure {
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
  switch (unsupportedReason(stderr)) {
    case 'unsupported-url':
      return 'unsupportedPage'
    case 'sign-in-required':
      return 'restricted'
    case 'drm-protected':
      return 'drm'
    case 'format-unavailable':
    case 'video-unavailable':
      return 'unavailable'
  }
  if (
    /network is unreachable|connection (?:refused|reset)|name resolution|unable to resolve|unable to download webpage|certificate verify failed/i.test(
      stderr
    )
  )
    return 'network'
  return 'failed'
}

type Track = MediaCatalog['subtitles'][number]
type SubtitleFormat = {
  ext?: string
  url?: string
  name?: string
  protocol?: string
}
type Info = Parameters<typeof parseFormatEntries>[0] & {
  thumbnail?: string
  thumbnails?: { url?: string; width?: number; height?: number }[]
  format_id?: string
  height?: number
  requested_formats?: { height?: number }[]
  subtitles?: Record<string, SubtitleFormat[]>
  automatic_captions?: Record<string, SubtitleFormat[]>
}
export function pageCatalog(info: Info, mux: boolean): MediaCatalog {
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
  const height =
    info.requested_formats?.find((f) => f.height)?.height ?? info.height
  return {
    ...(typeof info.duration === 'number' &&
      Number.isFinite(info.duration) &&
      info.duration >= 0 && { duration: info.duration }),
    title: typeof info.title === 'string' ? info.title.slice(0, 500) : '',
    heights: parseFormatEntries(info, mux).flatMap((x) =>
      x.kind === 'video' && x.height ? [x.height] : []
    ),
    defaultHeight: height && Number.isFinite(height) ? height : null,
    subtitles,
  }
}
export interface PageTool {
  binary: string
  spawn: SpawnLike
  proxy?: string
  format: string
  mux: boolean
  sortByHeight: boolean
}
export async function inspectPage(
  url: string,
  tool: PageTool,
  signal: AbortSignal,
  onCover?: (url: string, proxy?: string) => void,
  includeFormats = false
) {
  const inspect = (format: string) =>
    spawnResolve(
      tool.binary,
      [
        ...buildYtdlpArgs(url, {
          format,
          proxy: tool.proxy,
          sortByHeight: tool.sortByHeight,
        }),
        '--ignore-no-formats-error',
      ],
      60_000,
      tool.spawn,
      { input: `${url}\n`, signal }
    )
  let result = await inspect(tool.format)
  // A syntactically invalid custom selector fails before yt-dlp emits metadata.
  const invalidSelector =
    result.code !== 0 &&
    /(?:invalid format|syntaxerror|invalid filter)/i.test(result.stderr)
  if (invalidSelector) result = await inspect('best')
  if (result.code !== 0)
    throw new MediaInspectionError(inspectionFailure(result.stderr))
  const info = parseYtdlpStdout<Info & { has_drm?: boolean }>(result.stdout)
  if (includeFormats && info.has_drm === true)
    throw new MediaInspectionError('drm')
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
  const defaultAvailable = !invalidSelector && !!info.format_id
  return {
    ...pageCatalog(info, tool.mux),
    ...(includeFormats
      ? {
          formats: pageFormatPlans(info, url, tool.mux).map(
            (plan) => plan.format
          ),
        }
      : {}),
    defaultAvailable,
    ...(!defaultAvailable && { defaultHeight: null }),
  }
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
        { input: url + '\n', signal }
      )
      if (result.code !== 0) throw new Error('subtitles')
      const files = (await readdir(stage, { withFileTypes: true })).filter(
        (f) => f.isFile() && f.name.endsWith('.' + track.ext)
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
