import { createHash } from 'node:crypto'
import {
  MAX_MEDIA_FORMATS,
  type MediaFormat,
} from '@shared/schemas/media-format'
import { z } from 'zod'
import { type PageStream, parsePageStream } from './page-stream'

const MAX_EXTRACTED_STREAMS = 2048
const RESERVED_AUDIO_ROWS = 64

export interface PageFormatPlan {
  format: MediaFormat
  entryDuration?: number
  streams: PageStream[]
  container?: 'mp4' | 'mkv' | 'm4a' | 'webm'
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

function streamIdentity(stream: PageStream) {
  return [
    stream.format_id,
    stream.ext,
    stream.vcodec,
    stream.acodec,
    stream.height,
    stream.fps,
    stream.language,
    ...(stream.delivery === 'direct' ? [] : [stream.delivery]),
    ...(stream.delivery === 'hls' && stream.format_index != null
      ? [stream.format_index]
      : []),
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

function transferSize(streams: PageStream[], duration: number | undefined) {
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
): PageFormatPlan[] {
  const root = pageInfoSchema.safeParse(raw)
  if (
    !root.success ||
    root.data.live_status === 'is_live' ||
    root.data.live_status === 'is_upcoming'
  )
    return []
  const { entries, id, extractor_key } = root.data
  if (!entries?.length) return itemPlans(raw, root.data, pageUrl, mux)
  // A single HTML page can return multiple videos even with --no-playlist.
  // A format id is unique only within one entry. Never pair across entries.
  const groups: PageFormatPlan[][] = []
  for (const [offset, entry] of entries
    .slice(0, MAX_EXTRACTED_STREAMS)
    .entries()) {
    if (groups.length === MAX_MEDIA_FORMATS) break
    const parsed = pageInfoSchema.safeParse(entry)
    if (!parsed.success || !parsed.data.id || parsed.data.entries?.length)
      continue
    const index = offset + 1
    const title = parsed.data.title ?? ''
    const label = {
      index,
      title: /https?:\/\//i.test(title) ? '' : title.slice(0, 160),
    }
    const scope = JSON.stringify([pageUrl, extractor_key, id, index])
    const plans = itemPlans(entry, parsed.data, scope, mux)
    for (const plan of plans) {
      plan.format.entry = label
      plan.entryDuration = parsed.data.duration
    }
    if (plans.length) groups.push(plans)
  }
  // Leave room for at least one choice per item, preserving page order.
  let available = MAX_MEDIA_FORMATS
  return groups.flatMap((plans, i) => {
    const take = Math.min(plans.length, available - (groups.length - i - 1))
    available -= take
    return plans.slice(0, take)
  })
}

const pageInfoSchema = z.object({
  id: z.union([z.string().max(1024), z.int().transform(String)]).nullish(),
  extractor_key: z.string().max(256).nullish(),
  title: z.string().optional().catch(undefined),
  duration: z.number().positive().optional().catch(undefined),
  formats: z.array(z.unknown()).nullish(),
  entries: z.array(z.unknown()).nullish(),
  requested_formats: z.array(z.unknown()).nullish().catch(undefined),
  requested_downloads: z.array(z.unknown()).nullish().catch(undefined),
  is_live: z.literal(false).nullish(),
  live_status: z.string().nullish(),
  has_drm: z.literal(false).nullish(),
  _type: z.string().nullish(),
  extra_param_to_segment_url: z.string().max(16384).nullish(),
})

function streamCandidates(
  info: z.infer<typeof pageInfoSchema>,
  raw: unknown
): unknown[] {
  // Do not re-add the selected top-level format to a complete catalog.
  if (info.formats?.length) return info.formats
  if (info.requested_formats?.length) return info.requested_formats
  if (info.requested_downloads?.length) {
    const tracks = info.requested_downloads.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      if (
        'requested_formats' in item &&
        Array.isArray(item.requested_formats) &&
        item.requested_formats.length
      )
        return item.requested_formats
      return 'url' in item && item.url ? [item] : []
    })
    if (tracks.length) return tracks
  }
  return [raw]
}

function itemPlans(
  raw: unknown,
  info: z.infer<typeof pageInfoSchema>,
  pageUrl: string,
  mux: boolean
): PageFormatPlan[] {
  if (
    info.live_status === 'is_live' ||
    info.live_status === 'is_upcoming' ||
    (info._type && info._type !== 'video')
  )
    return []
  const { id, extractor_key, duration } = info
  const formats = streamCandidates(info, raw)
  // Only an explicitly silent source may be offered without a companion.
  // A missing tool or an unusable audio rendition must never produce silent video.
  const silent =
    formats.length > 0 &&
    formats.every(
      (f) => f && typeof f === 'object' && 'acodec' in f && f.acodec === 'none'
    )
  const scope = createHash('sha256').update(
    JSON.stringify([pageUrl, extractor_key, id])
  )
  // Reject duplicate identities before pairing, including an ambiguous audio
  // track that would otherwise be selected on behalf of every video row.
  const unique = new Map<string, PageStream | null>()
  // The top-level object may be a copy of the default rendition. Never
  // propagate that rendition's query to other tracks.
  const sharedQuery = formats.some(
    (item) =>
      item &&
      typeof item === 'object' &&
      'extra_param_to_segment_url' in item &&
      item.extra_param_to_segment_url
  )
    ? undefined
    : info.extra_param_to_segment_url
  for (const item of formats.slice(-MAX_EXTRACTED_STREAMS)) {
    const stream = parsePageStream(item, formats.length === 1, sharedQuery)
    if (!stream || (!mux && stream.delivery !== 'direct')) continue
    const identity = JSON.stringify(streamIdentity(stream))
    unique.set(identity, unique.has(identity) ? null : stream)
  }
  const streams = [...unique.values()].filter(
    (stream): stream is PageStream => !!stream
  )
  const audio = streams
    .filter((s) => s.vcodec === 'none' && s.acodec !== 'none')
    .sort(
      (a, b) =>
        b.language_preference - a.language_preference ||
        (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0) ||
        a.format_id.localeCompare(b.format_id)
    )
  const rows: PageFormatPlan[] = []
  for (const stream of streams) {
    const audioOnly = stream.vcodec === 'none'
    const videoOnly = stream.acodec === 'none'
    if (
      (audioOnly && videoOnly) ||
      stream.vcodec === 'images' ||
      (videoOnly && silent && !stream.vcodec)
    )
      continue
    let other: PageStream | undefined
    if (videoOnly && !silent) {
      if (!mux) continue
      // Do not combine request contexts. DASH tracks may share the MPD,
      // but never choose the same actual bytes for both legs.
      const candidates = audio.filter(
        (a) =>
          sameHeaders(stream.http_headers, a.http_headers) &&
          (a.url !== stream.url ||
            (a.dashPlan &&
              stream.dashPlan &&
              a.dashPlan.segments.some(
                (part, i) => part.url !== stream.dashPlan?.segments[i]?.url
              )))
      )
      const sameManifest = stream.manifest_url
        ? candidates.filter((a) => a.manifest_url === stream.manifest_url)
        : []
      const pool = sameManifest.length ? sameManifest : candidates
      const preferred = pool.filter(
        (a) => a.language_preference === pool[0].language_preference
      )
      const compatible = (a: PageStream) =>
        stream.ext === 'webm'
          ? a.ext === 'webm'
          : a.ext === 'm4a' || a.ext === 'mp4'
      other =
        preferred.find(
          (a) => a.delivery === stream.delivery && compatible(a)
        ) ??
        preferred.find(compatible) ??
        preferred[0]
      if (!other) continue
    }
    const tracks = other ? [stream, other] : [stream]
    const segmented = tracks.some((track) => track.delivery !== 'direct')
    const container = segmented
      ? audioOnly
        ? stream.ext === 'webm' || stream.ext === 'opus'
          ? 'webm'
          : 'm4a'
        : containerForFormats(stream.ext, other?.ext)
      : undefined
    const key = scope
      .copy()
      .update(JSON.stringify(tracks.map(streamIdentity)))
      .digest('hex')
    const sound = other ?? stream
    rows.push({
      streams: tracks,
      container,
      format: {
        key,
        ...(other || segmented ? { requiresFfmpeg: true as const } : {}),
        kind: audioOnly ? 'audio' : 'video',
        ext:
          container ??
          (other ? containerForFormats(stream.ext, other.ext) : stream.ext),
        ...(audioOnly
          ? {}
          : {
              height: stream.height,
              fps: stream.fps,
              videoCodec: stream.vcodec,
            }),
        audioCodec: sound.acodec === 'none' ? undefined : sound.acodec,
        ...(videoOnly && !other ? { videoOnly: true as const } : {}),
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
