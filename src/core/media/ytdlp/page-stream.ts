import { admitHttpSource } from '@core/task/source-admission'
import {
  isValidHttpHeaderName,
  isValidHttpHeaderValue,
} from '@shared/lib/http-header-validation'
import { mediaFormatSchema } from '@shared/schemas/media-format'
import { z } from 'zod'
import { resolveUri, type SegmentPlan } from '../segment-plan'
import { isPublicMediaUrl } from './ytdlp-execution'

const audioExtensions = [
  'm4a',
  'm4b',
  'weba',
  'mka',
  'aiff',
  'alac',
  'ac3',
  'eac3',
  'aac',
  'opus',
  'mp3',
  'ogg',
  'oga',
  'wav',
  'flac',
] as const
const audioFiles = new Set<string>(audioExtensions)
const mediaExtension = z
  .string()
  .toLowerCase()
  .pipe(
    z.enum([
      ...audioExtensions,
      'mp4',
      'ts',
      'm2ts',
      '3g2',
      'wmv',
      'asf',
      'm4v',
      'webm',
      'mkv',
      'mov',
      'avi',
      'ogv',
      'flv',
      '3gp',
    ])
  )

const fields = mediaFormatSchema.shape
const codec = z
  .string()
  .trim()
  .transform((value) =>
    value.toLowerCase() === 'none'
      ? 'none'
      : fields.videoCodec.safeParse(value).data
  )
  .nullish()
  .transform((value) => value ?? undefined)
const sensitiveHeader = /^(cookie|authorization|proxy-authorization)$/i
const streamSchema = z.object({
  format_id: z.union([
    z.string().min(1).max(512),
    z.int().nonnegative().transform(String),
  ]),
  url: z.string().max(16384).refine(isPublicMediaUrl),
  protocol: z
    .enum(['https', 'http', 'm3u8', 'm3u8_native', 'http_dash_segments'])
    .nullish()
    .transform((v) => v ?? undefined),
  request_data: z.null().optional(),
  hls_media_playlist_data: z
    .string()
    .max(5 * 1024 * 1024)
    .nullish(),
  format_index: z.int().nonnegative().nullish(),
  extra_param_to_segment_url: z.string().max(16384).nullish(),
  manifest_url: z.string().max(16384).nullish().catch(undefined),
  cookies: z.literal('').nullish(),
  has_drm: z.literal(false).nullish(),
  is_live: z.literal(false).nullish(),
  fragment_base_url: z.string().max(16384).refine(isPublicMediaUrl).nullish(),
  fragments: z
    .array(
      z.object({
        url: z.string().min(1).max(16384).optional(),
        path: z.string().min(1).max(16384).optional(),
        range: z.never().optional(),
        byte_range: z.never().optional(),
        decrypt_info: z.never().optional(),
      })
    )
    .max(20000)
    .nullish(),
  ext: mediaExtension,
  vcodec: codec,
  acodec: codec,
  height: fields.height.catch(undefined),
  fps: fields.fps.catch(undefined),
  language: fields.language.catch(undefined),
  language_preference: z.number().catch(0),
  tbr: fields.bitrate.catch(undefined),
  abr: fields.bitrate.catch(undefined),
  filesize: fields.size.catch(undefined),
  downloader_options: z
    .object({
      http_chunk_size: z.int().positive(),
    })
    .optional()
    .catch(undefined),
  filesize_approx: fields.size.catch(undefined),
  http_headers: z
    .record(
      z
        .string()
        .refine(
          (name) => isValidHttpHeaderName(name) && !sensitiveHeader.test(name)
        ),
      z.string().refine(isValidHttpHeaderValue)
    )
    .refine((headers) => Object.keys(headers).length <= 128)
    .nullish()
    .transform((v) => v ?? undefined),
})

export function emptyFormatReason(value: unknown) {
  if (!Array.isArray(value) || !value.length) return
  if (value.every((f) => f?.has_drm === true)) return 'drm'
  if (value.every((f) => f?.is_live === true)) return 'live'
  if (
    value.every(
      (f) =>
        f?.http_headers &&
        Object.keys(f.http_headers).some((key) => sensitiveHeader.test(key))
    )
  )
    return 'restricted'
}
type RawStream = z.infer<typeof streamSchema>
export type PageStream = RawStream &
  (
    | { delivery: 'direct' | 'hls'; dashPlan?: never }
    | { delivery: 'dash'; dashPlan: SegmentPlan }
  )

function normalizeStream(raw: RawStream): PageStream | undefined {
  // An omitted codec is unknown, while "none" explicitly means no such track.
  if (raw.vcodec === undefined && audioFiles.has(raw.ext)) raw.vcodec = 'none'
  const url = admitHttpSource(raw.url)
  const file = new URL(url).pathname
  if (raw.protocol === 'http_dash_segments') {
    if (!raw.fragments?.length) return
    // yt-dlp gives all DASH representations the same MPD URL. Its ordered
    // fragment list, including the initialization part, identifies this track.
    const base = raw.fragment_base_url
    if (base && raw.fragments.length * base.length > 16 * 1024 * 1024) return
    const segments = raw.fragments.map(({ url: absolute, path }, index) => {
      const part = absolute
        ? admitHttpSource(absolute)
        : path && base
          ? resolveUri(base, path)
          : undefined
      if (!part || /\.(?:m3u8|mpd|f4m|ism)$/i.test(new URL(part).pathname))
        throw new Error('Invalid media fragment')
      return { url: part, index }
    })
    return {
      ...raw,
      url,
      delivery: 'dash',
      dashPlan: { container: 'fmp4', segments, isComplete: true },
    }
  }
  if (/\.(?:mpd|f4m|ism)$/i.test(file)) return
  if (
    raw.hls_media_playlist_data ||
    raw.protocol === 'm3u8' ||
    raw.protocol === 'm3u8_native' ||
    /\.m3u8$/i.test(file)
  ) {
    return { ...raw, url, delivery: 'hls' }
  }
  if (raw.fragments?.length) return
  return { ...raw, url, delivery: 'direct' }
}

/** Validate each source independently. Missing optional fields must not hide
 * valid siblings, and rejecting a fragment rejects its entire representation. */
export function parsePageStream(
  item: unknown,
  single: boolean,
  extraQuery?: string | null
): PageStream | undefined {
  if (!item || typeof item !== 'object') return
  let candidate = item
  if (
    single &&
    (!('format_id' in item) || item.format_id == null || item.format_id === '')
  )
    candidate = { ...candidate, format_id: 'source' }
  if (
    (!('ext' in item) || item.ext == null) &&
    'url' in item &&
    typeof item.url === 'string'
  ) {
    const path = URL.parse(item.url)?.pathname
    const ext = path?.match(/\.([a-zA-Z0-9]{2,5})$/)?.[1]
    if (ext) candidate = { ...candidate, ext }
  }
  const parsed = streamSchema.safeParse(candidate)
  if (!parsed.success) return
  parsed.data.extra_param_to_segment_url ??= extraQuery
  try {
    return normalizeStream(parsed.data)
  } catch {
    return
  }
}
