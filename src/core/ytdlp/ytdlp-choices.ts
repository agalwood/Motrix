import type { YtdlpRow } from '@shared/schemas/ytdlp'

export interface YtdlpFormat {
  format_id?: string
  ext?: string
  vcodec?: string
  acodec?: string
  height?: number | null
  tbr?: number | null
  abr?: number | null
  filesize?: number | null
  filesize_approx?: number | null
  protocol?: string
  url?: string
  http_headers?: Record<string, string>
  language?: string | null
  language_preference?: number | null
}

export interface YtdlpInfo {
  title?: unknown
  duration?: number | null
  extractor_key?: unknown
  formats?: unknown
  thumbnail?: unknown
  thumbnails?: unknown
  subtitles?: unknown
  automatic_captions?: unknown
}

/** How yt-dlp.exe downloads a row by itself (other sites, mp3). */
export interface DirectPlan {
  /** yt-dlp -f value, for example "hls-720" or "hls-1035+hls-audio0-medium". */
  formatSpec: string
  /** Extension of the file yt-dlp writes, without the dot. */
  ext: string
  /** Parallel pieces for chunked (HLS/DASH) streams: yt-dlp -N. */
  fragments?: number
  /** Audio rows: convert to this format. */
  audioFormat?: 'mp3'
}

export interface Choice {
  row: YtdlpRow
  /**
   * Plain file streams the engine can download with many connections.
   * YouTube: video + audio. Other sites: one file, or a video + audio pair.
   */
  streams?: YtdlpFormat[]
  /** Other sites: how yt-dlp.exe downloads this row by itself. */
  direct?: DirectPlan
  /**
   * Other sites: the row is HLS. The engine downloads the playlist pieces with
   * many connections (video playlist and, for a video-only stream, audio).
   */
  hls?: { video: YtdlpFormat; audio?: YtdlpFormat }
}

const MAX_VIDEO_CHOICES = 8
/** Parallel pieces for chunked streams (same as the engine's 16 connections). */
export const CHUNKED_PIECES = 16

export function isDirectStream(f: YtdlpFormat): boolean {
  return !/m3u8|dash|f4m|ism/i.test(`${f.protocol ?? ''} ${f.url ?? ''}`)
}

function scoreVideo(f: YtdlpFormat): number {
  let score = f.tbr ?? 0
  if (f.ext === 'mp4') score += 1e4
  if (f.vcodec?.startsWith('avc')) score += 5e3
  return score
}

export function codecName(vcodec: string | undefined): string {
  const c = (vcodec ?? '').toLowerCase()
  if (c.startsWith('avc')) return 'H.264'
  if (c.startsWith('hev') || c.startsWith('hvc')) return 'H.265'
  if (c.startsWith('vp09') || c.startsWith('vp9')) return 'VP9'
  if (c.startsWith('vp8')) return 'VP8'
  if (c.startsWith('av01') || c === 'av1') return 'AV1'
  return ''
}

function codecLabel(container: string, vcodec: string | undefined): string {
  const name = codecName(vcodec)
  return name ? `${container} · ${name}` : container
}

function getFormats(info: YtdlpInfo): YtdlpFormat[] {
  return Array.isArray(info.formats)
    ? (info.formats as unknown[]).filter(
        (f): f is YtdlpFormat => Boolean(f) && typeof f === 'object'
      )
    : []
}

function makeBytesOf(info: YtdlpInfo) {
  return (f: YtdlpFormat | undefined): number => {
    if (!f) return 0
    const direct = f.filesize ?? f.filesize_approx
    if (direct) return direct
    return f.tbr && info.duration ? Math.round(f.tbr * 125 * info.duration) : 0
  }
}

// Original language first (YouTube dubbed tracks rank lower), then bitrate.
const byAbr = (a: YtdlpFormat, b: YtdlpFormat) =>
  (b.language_preference ?? 0) - (a.language_preference ?? 0) ||
  (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0)

function audioOnlyOf(formats: YtdlpFormat[]): YtdlpFormat[] {
  return formats.filter(
    (f) =>
      Boolean(f.acodec) &&
      f.acodec !== 'none' &&
      (!f.vcodec || f.vcodec === 'none')
  )
}

/** Video rows for one mode. The webm list is empty when YouTube has no webm pair. */
export function buildVideoChoices(
  info: YtdlpInfo,
  mode: 'mp4' | 'webm',
  youtube: boolean
): Choice[] {
  const formats = getFormats(info)
  const bytesOf = makeBytesOf(info)
  const audioOnly = audioOnlyOf(formats)
  const bestAudio = [...audioOnly].sort(byAbr)[0]
  const audioSize = bytesOf(bestAudio) || undefined
  const webmAudio = audioOnly.filter((f) => f.ext === 'webm')
  const bestWebmAudio = [...webmAudio].sort(byAbr)[0]
  const bestM4a = [...audioOnly.filter((f) => f.ext === 'm4a')].sort(byAbr)[0]
  const videos = formats.filter(
    (f) => Boolean(f.vcodec) && f.vcodec !== 'none' && Boolean(f.height)
  )
  const webmVideos =
    youtube && mode === 'webm' ? videos.filter((f) => f.ext === 'webm') : []
  const useWebm = webmVideos.length > 0 && webmAudio.length > 0
  if (mode === 'webm' && !useWebm) return []

  const pool = useWebm ? webmVideos : videos
  const heights = [...new Set(pool.map((f) => f.height as number))].sort(
    (a, b) => b - a
  )
  const choices: Choice[] = []
  for (const height of heights.slice(0, MAX_VIDEO_CHOICES)) {
    const all = pool.filter((f) => f.height === height)
    const mp4s =
      youtube && !useWebm && bestM4a ? all.filter((f) => f.ext === 'mp4') : []
    const directMp4s = mp4s.filter(isDirectStream)
    const candidates =
      directMp4s.length > 0 ? directMp4s : mp4s.length > 0 ? mp4s : all
    const best = [...candidates].sort((a, b) =>
      useWebm ? (b.tbr ?? 0) - (a.tbr ?? 0) : scoreVideo(b) - scoreVideo(a)
    )[0]
    if (!best) continue
    const muxed = Boolean(best.acodec) && best.acodec !== 'none'
    const audioStream = useWebm
      ? bestWebmAudio
      : mp4s.length > 0
        ? bestM4a
        : undefined
    const pinned =
      Boolean(best.format_id) &&
      (muxed || Boolean(audioStream?.format_id)) &&
      (useWebm || mp4s.length > 0)
    const audioBytes = audioStream ? bytesOf(audioStream) : audioSize
    const size =
      (bytesOf(best) || Math.max(0, ...candidates.map(bytesOf))) +
      (muxed ? 0 : (audioBytes ?? 0))
    const container = useWebm ? 'webm' : 'mp4'
    choices.push({
      row: {
        id: `v-${height}`,
        kind: 'video',
        height,
        codec: codecLabel(container, best.vcodec),
        size: size > 0 ? size : null,
        sizeExact: false,
      },
      streams: pinned
        ? muxed || !audioStream
          ? [best]
          : [best, audioStream]
        : undefined,
    })
  }
  if (choices.length === 0 && mode === 'mp4') {
    choices.push({
      row: {
        id: 'v-best',
        kind: 'video',
        height: null,
        codec: 'mp4',
        size: null,
        sizeExact: false,
      },
    })
  }
  return choices
}

/** Opus first (YouTube only), then mp3. Same rows in mp4 and webm mode. */
export function buildAudioChoices(info: YtdlpInfo, youtube: boolean): Choice[] {
  const formats = getFormats(info)
  const bytesOf = makeBytesOf(info)
  const audioOnly = audioOnlyOf(formats)
  const bestAudio = [...audioOnly].sort(byAbr)[0]
  const audioSize = bytesOf(bestAudio)
  const bestWebmAudio = [...audioOnly.filter((f) => f.ext === 'webm')].sort(
    byAbr
  )[0]
  const choices: Choice[] = []
  if (youtube) {
    const bestOpus =
      [...audioOnly.filter((f) => f.acodec === 'opus')].sort(byAbr)[0] ??
      bestWebmAudio
    if (bestOpus) {
      const bytes = bytesOf(bestOpus)
      choices.push({
        row: {
          id: 'a-opus',
          kind: 'audio',
          height: null,
          codec: 'opus',
          size: bytes > 0 ? bytes : null,
          sizeExact: false,
        },
        streams: bestOpus.format_id ? [bestOpus] : undefined,
      })
    }
  }
  choices.push({
    row: {
      id: 'a-mp3',
      kind: 'audio',
      height: null,
      codec: 'mp3',
      size: audioSize > 0 ? audioSize : null,
      sizeExact: false,
    },
  })
  return choices
}

// ---------------------------------------------------------------------------
// Other sites (5c). YouTube keeps the functions above.
// ---------------------------------------------------------------------------

// Containers we can name a file with. Others are not shown.
const VIDEO_EXTS = new Set([
  'mp4',
  'webm',
  'mkv',
  'mov',
  'avi',
  'ogv',
  'm4v',
  'flv',
  '3gp',
])

// Containers the engine can write as one plain file (see ffmpeg-service.ts).
const ENGINE_SINGLE_EXTS = new Set([
  'mp4',
  'webm',
  'mkv',
  'mov',
  'm4v',
  'flv',
  'avi',
  'ogv',
])

/** A plain https file: many connections are possible. HLS and DASH are chunked. */
function isPlainHttp(f: YtdlpFormat): boolean {
  return (
    Boolean(f.url) &&
    /^https?:\/\//i.test(f.url ?? '') &&
    isDirectStream(f) &&
    (!f.protocol || /^https?$/i.test(f.protocol))
  )
}

/** An HLS playlist link the engine can read. */
function isHlsStream(f: YtdlpFormat): boolean {
  return (
    Boolean(f.url) &&
    /^https?:\/\//i.test(f.url ?? '') &&
    /m3u8/i.test(f.protocol ?? '')
  )
}

/** Best item by score. On a tie the later one wins (yt-dlp lists worst to best). */
function bestOf<T>(list: T[], score: (item: T) => number): T | undefined {
  let best: T | undefined
  let bestScore = Number.NEGATIVE_INFINITY
  for (const item of list) {
    const value = score(item)
    if (value >= bestScore) {
      best = item
      bestScore = value
    }
  }
  return best
}

interface Plan {
  video: YtdlpFormat
  audio?: YtdlpFormat
}

/**
 * Rows for sites other than YouTube. A codec that yt-dlp reports as unknown
 * counts as "present" (archive.org and TED give plain mp4 files that way);
 * only 'none' means the stream is missing.
 */
export function buildOtherChoices(info: YtdlpInfo): {
  video: Choice[]
  audio: Choice[]
} {
  const formats = getFormats(info).filter((f) => Boolean(f.format_id))
  const bytesOf = makeBytesOf(info)
  const abrOf = (f: YtdlpFormat) => f.abr ?? f.tbr ?? 0
  const audioOnly = formats.filter(
    (f) => f.vcodec === 'none' && f.acodec !== 'none'
  )
  const videoLike = formats.filter(
    (f) => f.vcodec !== 'none' && VIDEO_EXTS.has(f.ext ?? '')
  )

  // Formats with a height make the rows. Formats without one only make a
  // single "best available" row when nothing has a height.
  const withHeight = videoLike.filter((f) => Boolean(f.height))
  const pool = withHeight.length > 0 ? withHeight : videoLike
  const heights: Array<number | null> =
    withHeight.length > 0
      ? [...new Set(withHeight.map((f) => f.height as number))].sort(
          (a, b) => b - a
        )
      : videoLike.length > 0
        ? [null]
        : []

  const pickAudio = (wantPlain: boolean): YtdlpFormat | undefined => {
    const plainOnes = audioOnly.filter(isPlainHttp)
    const from = wantPlain && plainOnes.length > 0 ? plainOnes : audioOnly
    return bestOf(from, (a) => abrOf(a) + (a.ext === 'm4a' ? 0.5 : 0))
  }
  const plainOf = (p: Plan) =>
    isPlainHttp(p.video) && (!p.audio || isPlainHttp(p.audio))
  const score = (p: Plan) =>
    (plainOf(p) ? 1e7 : 0) +
    (p.video.ext === 'mp4' ? 1e4 : 0) +
    (p.video.vcodec?.startsWith('avc') ? 5e3 : 0) +
    (p.video.tbr ?? 0)

  const video: Choice[] = []
  for (const height of heights.slice(0, MAX_VIDEO_CHOICES)) {
    const all = pool.filter((f) =>
      height === null ? !f.height : f.height === height
    )
    const plans: Plan[] = []
    for (const f of all) {
      if (f.acodec !== 'none') {
        plans.push({ video: f })
      } else {
        const audio = pickAudio(isPlainHttp(f))
        if (audio) plans.push({ video: f, audio })
      }
    }
    const plan = bestOf(plans, score)
    if (!plan) continue
    const { video: v, audio: a } = plan
    const plain = plainOf(plan)
    // A video + audio pair is joined into mp4. One file keeps its own container.
    const ext = a ? 'mp4' : (v.ext ?? 'mp4')
    const size = bytesOf(v) + (a ? bytesOf(a) : 0)
    // The engine only copies (never converts). One file keeps its container
    // (the engine knows these extensions); a pair is joined into mp4.
    const engineOk =
      plain &&
      (a
        ? v.ext === 'mp4' && (a.ext === 'm4a' || a.ext === 'mp4')
        : ENGINE_SINGLE_EXTS.has(v.ext ?? ''))
    video.push({
      row: {
        id: height ? `v-${height}` : 'v-best',
        kind: 'video',
        height,
        codec: codecLabel(ext, v.vcodec),
        size: size > 0 ? size : null,
        sizeExact: false,
      },
      ...(engineOk ? { streams: a ? [v, a] : [v] } : {}),
      ...(isHlsStream(v) && (!a || isHlsStream(a))
        ? { hls: a ? { video: v, audio: a } : { video: v } }
        : {}),
      direct: {
        formatSpec: a ? `${v.format_id}+${a.format_id}` : (v.format_id ?? ''),
        ext,
        ...(plain ? {} : { fragments: CHUNKED_PIECES }),
      },
    })
  }

  // mp3: yt-dlp.exe downloads the audio and ffmpeg converts it. With no
  // audio-only stream it takes the smallest file that has sound.
  const audio: Choice[] = []
  const withSound = videoLike.filter((f) => f.acodec !== 'none')
  if (audioOnly.length > 0 || withSound.length > 0) {
    const bestAudio = bestOf(audioOnly, abrOf)
    const source =
      bestAudio ?? bestOf(withSound, (f) => -(f.tbr ?? f.height ?? 0))
    const bytes = bestAudio ? bytesOf(bestAudio) : 0
    audio.push({
      row: {
        id: 'a-mp3',
        kind: 'audio',
        height: null,
        codec: 'mp3',
        size: bytes > 0 ? bytes : null,
        sizeExact: false,
      },
      direct: {
        formatSpec: 'ba/w',
        ext: 'mp3',
        audioFormat: 'mp3',
        ...(source && !isPlainHttp(source)
          ? { fragments: CHUNKED_PIECES }
          : {}),
      },
    })
  }
  return { video, audio }
}
