import { admitHttpSource } from '@core/task/source-admission'
import type { SegmentPlan } from '../segment-plan'
import { type PageStream, parsePageStream } from './page-stream'

/**
 * Use the YouTube extractor's DASH-style range URLs. Each URL describes one
 * standalone response. A raw Range header would make aria2 interpret the
 * representation length as the length of each individual file.
 */
function track(stream: PageStream) {
  const size = stream.filesize
  const limit = stream.downloader_options?.http_chunk_size
  if (
    stream.delivery !== 'direct' ||
    !limit ||
    !size ||
    !Number.isSafeInteger(size)
  )
    return
  const url = new URL(stream.url)
  const params = url.searchParams
  if (
    url.protocol !== 'https:' ||
    url.port ||
    !url.hostname.endsWith('.googlevideo.com') ||
    url.pathname !== '/videoplayback' ||
    url.hash ||
    params.has('range') ||
    params.get('source') !== 'youtube' ||
    params.get('clen') !== String(size) ||
    !params.get('itag') ||
    ['sparams', 'lsparams'].some((key) =>
      params.getAll(key).some((list) => list.split(',').includes('range'))
    )
  )
    return
  // Keep resource use predictable even for nonsensical extractor metadata.
  const chunk = Math.min(8 * 1024 * 1024, limit)
  const count = Math.ceil(size / chunk)
  if (count > 20_000 || count * (stream.url.length + 48) > 16 * 1024 * 1024)
    return
  const identity = JSON.stringify([
    stream.format_id,
    stream.ext,
    stream.vcodec,
    stream.acodec,
    stream.language,
    stream.height,
    stream.fps,
    size,
    chunk,
    ...['itag', 'xtags', 'lmt', 'dur', 'mime'].map((key) => params.get(key)),
  ])
  return { identity, size, chunk, count }
}

export interface YouTubeInfo {
  id?: string
  formats?: unknown[]
}

export function youtubeChunks(
  stream: PageStream,
  sourceId: string | undefined,
  refreshInfo: (signal: AbortSignal) => Promise<YouTubeInfo | undefined>
): SegmentPlan | undefined {
  const info = track(stream)
  if (!info || !sourceId) return
  const { size, chunk, count, identity } = info
  const headers = Object.fromEntries(
    Object.entries(stream.http_headers ?? {}).filter(([key]) =>
      /^(user-agent|accept|accept-language|referer|origin|sec-fetch-mode)$/i.test(
        key
      )
    )
  )
  return {
    container: 'single',
    isComplete: true,
    segments: Array.from({ length: count }, (_, index) => {
      const start = index * chunk
      const length = Math.min(chunk, size - start)
      // Preserve the signed URL, including the original escaping and order.
      const url = admitHttpSource(
        `${stream.url}&range=${start}-${start + length - 1}`
      )
      return { index, url, expectedBytes: length }
    }),
    httpChunks: {
      headers,
      async refresh(signal) {
        const next = await refreshInfo(signal)
        if (!next || next.id !== sourceId || !Array.isArray(next.formats))
          return
        // Never splice a different cut, language or DRC variant into the file.
        const matches = next.formats.filter(
          (f) =>
            f &&
            typeof f === 'object' &&
            'format_id' in f &&
            String(f.format_id) === stream.format_id
        )
        if (matches.length !== 1) return
        const fresh = parsePageStream(matches[0], false)
        if (!fresh || track(fresh)?.identity !== identity) return
        return youtubeChunks(fresh, sourceId, refreshInfo)
      },
    },
  }
}
