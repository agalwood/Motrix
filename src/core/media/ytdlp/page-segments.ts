import { createHash } from 'node:crypto'
import { stripHopByHopHeaders } from '@core/bridge-receiver/header-replay'
import { ProxyDispatchers } from '@core/proxy/proxy-dispatchers'
import { fetch as undiciFetch } from 'undici'
import { parseHlsMaster, parseHlsMedia } from '../hls-parser'
import { fetchManifestDocument } from '../manifest-fetcher'
import type { SegmentPlan } from '../segment-plan'
import type { SegmentedResolution } from './media-resolver'
import type { PageFormatPlan } from './page-formats'
import type { PageStream } from './page-stream'

// Apply only when resolving the selected track. Signed parameters stay out
// of the catalog and can change between inspection and submission.
function withSegmentQuery(
  plan: SegmentPlan,
  extra?: string | null
): SegmentPlan {
  if (!extra) return plan
  const query = new URLSearchParams(extra)
  const additions = query.toString()
  if (additions.length * (plan.segments.length + 1) > 16 * 1024 * 1024)
    throw new Error('Segment parameters too large')
  const update = <T extends { url: string }>(part: T): T => {
    const url = new URL(part.url)
    // Preserve unrelated signed query bytes, including escaping and order.
    const keep = url.search
      .slice(1)
      .split('&')
      .filter((pair) => {
        if (!pair) return false
        const name = new URLSearchParams(pair).keys().next().value
        return !name || !query.has(name)
      })
    url.search = [...keep, additions].join('&')
    if (url.href.length > 16384) throw new Error('Segment URL too long')
    return { ...part, url: url.href }
  }
  return {
    ...plan,
    init: plan.init && update(plan.init),
    segments: plan.segments.map(update),
  }
}

function mediaPlaylist(
  doc: { url: string; text: string },
  stream: PageStream
): SegmentPlan {
  if (
    !doc.text.trimStart().startsWith('#EXTM3U') ||
    doc.text.includes('#EXT-X-STREAM-INF:')
  )
    throw new Error('Expected a media playlist')
  const plan = parseHlsMedia(
    doc.text,
    doc.url,
    stream.format_index ?? undefined
  )
  if (
    !plan.segments.length ||
    plan.segments.length > 20000 ||
    !plan.isComplete ||
    plan.init?.key ||
    plan.segments.some((s) => s.key)
  )
    throw new Error('Unsupported media playlist')
  plan.timeline = createHash('sha256')
    .update(
      doc.text
        .split(/\r?\n/)
        .filter((line) =>
          /^#(?:EXTINF:|EXT-X-(?:MEDIA-SEQUENCE|BYTERANGE|DISCONTINUITY|PROGRAM-DATE-TIME))/.test(
            line
          )
        )
        .join('\n')
    )
    .digest('hex')
  return withSegmentQuery(plan, stream.extra_param_to_segment_url)
}

// Only resolve the chosen rendition on submission. No manifest URLs, segment
// lists or extractor headers cross the renderer boundary.
export async function resolvePageSegments(
  plan: PageFormatPlan,
  container: SegmentedResolution['container'],
  title: string,
  durationSec?: number,
  proxy?: string,
  signal?: AbortSignal,
  prepareDirect?: (stream: PageStream) => SegmentPlan | undefined
): Promise<SegmentedResolution> {
  const [primary, secondary] = plan.streams
  // A manifest may point at a different origin for every segment. Only
  // replay public media negotiation headers, never site-specific credentials.
  const headers = Object.fromEntries(
    Object.entries(stripHopByHopHeaders(primary.http_headers ?? {})).filter(
      ([name]) =>
        /^(?:user-agent|referer|origin|accept|accept-language)$/i.test(name)
    )
  )
  const routes = new ProxyDispatchers()
  const endpoint = proxy ? new URL(proxy) : null
  const read = (url: string) =>
    fetchManifestDocument(url, {
      headers,
      signal,
      fetchImpl: async (input, init) => {
        const target = new URL(String(input))
        const response = await undiciFetch(target, {
          headers: init?.headers as Record<string, string>,
          redirect: 'manual',
          credentials: 'omit',
          signal: init?.signal,
          dispatcher: endpoint
            ? routes.forProxy(endpoint, target)
            : routes.direct,
        })
        return response as unknown as Response
      },
    })
  const playlist = (stream: PageStream) =>
    stream.hls_media_playlist_data
      ? { text: stream.hls_media_playlist_data, url: stream.url }
      : read(stream.url)
  async function track(stream: PageStream): Promise<SegmentPlan> {
    if (stream.delivery === 'dash')
      return withSegmentQuery(
        stream.dashPlan,
        stream.extra_param_to_segment_url
      )
    if (stream.delivery === 'hls')
      return mediaPlaylist(await playlist(stream), stream)
    return (
      prepareDirect?.(stream) ?? {
        container: 'single',
        segments: [{ index: 0, url: stream.url }],
        isComplete: true,
      }
    )
  }
  try {
    let video: SegmentPlan
    let audio: SegmentPlan | undefined
    if (primary.delivery === 'hls') {
      const doc = await playlist(primary)
      if (/^#EXT-X-STREAM-INF:/m.test(doc.text)) {
        // yt-dlp normally selects the media playlist. Never replace an exact
        // selection with the highest rendition of a different master.
        const master = parseHlsMaster(doc.text, doc.url, {
          height: primary.height,
        })
        video = mediaPlaylist(await read(master.variantUrl), primary)
        if (!secondary && master.audioUrl)
          audio = mediaPlaylist(await read(master.audioUrl), primary)
      } else video = mediaPlaylist(doc, primary)
    } else video = await track(primary)
    if (secondary) audio = await track(secondary)
    return {
      kind: 'segments',
      transport: plan.streams.some((s) => s.delivery === 'hls')
        ? 'hls'
        : 'dash',
      video,
      audio,
      headers,
      container,
      title,
      durationSec,
    }
  } finally {
    await routes.destroy()
  }
}
