import { createHash } from 'node:crypto'
import {
  isValidHttpHeaderName,
  isValidHttpHeaderValue,
} from '@shared/lib/http-header-validation'
import {
  MAX_MEDIA_FORMATS,
  type MediaFormat,
  mediaFormatSchema,
} from '@shared/schemas/media-format'
import { z } from 'zod'
import { isPublicMediaUrl } from './ytdlp-execution'

const MAX_EXTRACTED_STREAMS = 2048
const RESERVED_AUDIO_ROWS = 64
const fields = mediaFormatSchema.shape
const codec = fields.videoCodec
  .nullish()
  .transform((value) => value ?? undefined)
const streamSchema = z.object({
  format_id: z.string().min(1).max(512),
  url: z.string().max(16384).refine(isPublicMediaUrl),
  protocol: z.enum(['https', 'http']).optional(),
  has_drm: z.literal(false).nullish(),
  fragments: z.array(z.unknown()).max(0).nullish(),
  ext: z.enum([
    'mp4',
    'm4v',
    'webm',
    'mkv',
    'mov',
    'avi',
    'ogv',
    'flv',
    '3gp',
    'm4a',
    'aac',
    'opus',
    'mp3',
    'ogg',
    'oga',
    'wav',
    'flac',
  ]),
  vcodec: codec,
  acodec: codec,
  height: fields.height.nullish().transform((value) => value ?? undefined),
  fps: fields.fps.catch(undefined),
  language: fields.language.catch(undefined),
  language_preference: z.number().catch(0),
  tbr: fields.bitrate.catch(undefined),
  abr: fields.bitrate.catch(undefined),
  filesize: fields.size.catch(undefined),
  filesize_approx: fields.size.catch(undefined),
  http_headers: z
    .record(
      z
        .string()
        .refine(
          (name) =>
            isValidHttpHeaderName(name) &&
            !/^(cookie|authorization|proxy-authorization)$/i.test(name)
        ),
      z.string().refine(isValidHttpHeaderValue)
    )
    .refine((headers) => Object.keys(headers).length <= 128)
    .optional(),
})

type Stream = z.infer<typeof streamSchema>
interface Plan {
  format: MediaFormat
  streams: Stream[]
}

/** The existing FFmpeg path writes non-MP4 pairs into Matroska. */
export function containerForFormats(
  videoExt: string | undefined,
  audioExt: string | undefined
): 'mp4' | 'mkv' {
  const mp4Family = new Set(['mp4', 'm4v', 'm4a'])
  const videoOk = !videoExt || mp4Family.has(videoExt.toLowerCase())
  const audioOk = !audioExt || mp4Family.has(audioExt.toLowerCase())
  return videoOk && audioOk ? 'mp4' : 'mkv'
}

function streamIdentity(stream: Stream) {
  return [
    stream.format_id,
    stream.ext,
    stream.vcodec,
    stream.acodec,
    stream.height,
    stream.fps,
    stream.language,
  ]
}

function sameHeaders(
  a: Record<string, string> = {},
  b: Record<string, string> = {}
) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([name, value]) => b[name] === value)
  )
}

function transferSize(streams: Stream[], duration: number | undefined) {
  let size = 0
  let approximate = streams.length > 1
  for (const stream of streams) {
    const rate = stream.tbr ?? stream.abr
    const bytes =
      stream.filesize ??
      stream.filesize_approx ??
      (duration && rate ? Math.round(duration * rate * 125) : undefined)
    if (!bytes) return {}
    size += bytes
    if (!stream.filesize) approximate = true
  }
  return Number.isSafeInteger(size) ? { size, approximate } : {}
}

/**
 * Inspect and submit use the same deterministic plans. The key identifies the
 * page and the exact tracks, never the expiring URLs or a yt-dlp selector.
 */
export function pageFormatPlans(
  raw: unknown,
  pageUrl: string,
  mux: boolean
): Plan[] {
  const info = z
    .object({
      id: z.string().max(1024).optional(),
      extractor_key: z.string().max(256).optional(),
      duration: z.number().positive().optional().catch(undefined),
      formats: z.array(z.unknown()).optional(),
      is_live: z.literal(false).nullish(),
      has_drm: z.literal(false).nullish(),
    })
    .safeParse(raw)
  if (!info.success) return []
  const { id, extractor_key, formats, duration } = info.data
  const scope = createHash('sha256').update(
    JSON.stringify([pageUrl, extractor_key, id])
  )
  // Reject duplicate identities before pairing, including an ambiguous audio
  // track that would otherwise be selected on behalf of every video row.
  const unique = new Map<string, Stream | null>()
  for (const item of (formats ?? [raw]).slice(-MAX_EXTRACTED_STREAMS)) {
    const parsed = streamSchema.safeParse(item)
    if (!parsed.success) continue
    const stream = parsed.data
    if (/\.(?:m3u8|mpd|f4m|ism)$/i.test(new URL(stream.url).pathname)) continue
    const identity = JSON.stringify(streamIdentity(stream))
    unique.set(identity, unique.has(identity) ? null : stream)
  }
  const streams = [...unique.values()].filter(
    (stream): stream is Stream => !!stream
  )
  const audio = streams
    .filter((s) => s.vcodec === 'none' && s.acodec && s.acodec !== 'none')
    .sort(
      (a, b) =>
        b.language_preference - a.language_preference ||
        (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0) ||
        a.format_id.localeCompare(b.format_id)
    )
  const preferred = audio.filter(
    (a) => a.language_preference === audio[0].language_preference
  )
  const mp4Audio = preferred.find((a) => a.ext === 'm4a' || a.ext === 'mp4')
  const webmAudio = preferred.find((a) => a.ext === 'webm')
  const rows: Plan[] = []
  for (const stream of streams) {
    const audioOnly = stream.vcodec === 'none'
    const twitter =
      extractor_key === 'Twitter' &&
      stream.ext === 'mp4' &&
      /^http(?:-\d+)?$/.test(stream.format_id) &&
      !stream.vcodec &&
      !stream.acodec
    if (!twitter && (!stream.vcodec || !stream.acodec)) continue
    const videoOnly = stream.acodec === 'none'
    if (audioOnly && videoOnly) continue
    const companion = stream.ext === 'webm' ? webmAudio : mp4Audio
    const other = videoOnly ? (companion ?? audio[0]) : undefined
    if (videoOnly && (!mux || !other || stream.url === other.url)) continue
    // The mux pipeline applies one header set to both streams. Different
    // per-track request contexts must never be combined or sent cross-origin.
    if (other && !sameHeaders(stream.http_headers, other.http_headers)) continue
    const tracks = other ? [stream, other] : [stream]
    const key = scope
      .copy()
      .update(JSON.stringify(tracks.map(streamIdentity)))
      .digest('hex')
    const sound = other ?? stream
    rows.push({
      streams: tracks,
      format: {
        key,
        ...(other ? { requiresFfmpeg: true as const } : {}),
        kind: audioOnly ? 'audio' : 'video',
        ext: other ? containerForFormats(stream.ext, other.ext) : stream.ext,
        ...(audioOnly
          ? {}
          : {
              height: stream.height,
              fps: stream.fps,
              videoCodec: stream.vcodec,
            }),
        audioCodec: sound.acodec,
        language: sound.language,
        bitrate: audioOnly ? (stream.abr ?? stream.tbr) : stream.tbr,
        ...transferSize(tracks, duration),
      },
    })
  }
  const videos = rows
    .filter((p) => p.format.kind === 'video')
    .sort(
      ({ format: a }, { format: b }) =>
        (b.height ?? 0) - (a.height ?? 0) ||
        (b.fps ?? 0) - (a.fps ?? 0) ||
        (b.bitrate ?? 0) - (a.bitrate ?? 0) ||
        Number(b.ext === 'mp4') - Number(a.ext === 'mp4') ||
        a.key.localeCompare(b.key)
    )
  const sounds = rows
    .filter((p) => p.format.kind === 'audio')
    .sort(
      ({ format: a }, { format: b }) =>
        (b.bitrate ?? 0) - (a.bitrate ?? 0) || a.key.localeCompare(b.key)
    )
  return [
    ...videos.slice(
      0,
      MAX_MEDIA_FORMATS - Math.min(sounds.length, RESERVED_AUDIO_ROWS)
    ),
    ...sounds,
  ].slice(0, MAX_MEDIA_FORMATS)
}
