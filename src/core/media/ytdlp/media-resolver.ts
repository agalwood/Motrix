import type { SegmentPlan } from '../segment-plan'

/**
 * Media resolver contracts.
 *
 * A media resolver turns a page URL (a watch page, a post, an article with an
 * embedded player) into something the download engine can actually transfer.
 * Successful resolutions use one of three download paths:
 *   - `segments` — the exact HLS rendition or DASH fragments, assembled by
 *                  the media coordinator before FFmpeg remuxing.
 *
 *   - `mux`   — the media is delivered as separate video and audio streams
 *               (the normal case for adaptive streaming sites such as
 *               YouTube). Motrix downloads both and muxes them with FFmpeg
 *               through MuxPipeline.
 *   - `direct`— a single self-contained stream. The URL is swapped for the
 *               resolved stream URL and the normal HTTP download path runs.
 *
 * A resolver returns null when it declines a URL. Once a media page has been
 * identified, an unavailable result stops submission and describes the failure.
 */

export interface MuxResolution {
  kind: 'mux'
  videoUrl: string
  audioUrl: string
  container: 'mp4' | 'mkv'
  headers?: Record<string, string>
  title?: string
  durationSec?: number
}

export interface DirectResolution {
  kind: 'direct'
  url: string
  /** Desired file name including extension. Callers sanitize before use. */
  filename?: string
  headers?: Record<string, string>
  title?: string
  durationSec?: number
}

export interface SegmentedResolution {
  kind: 'segments'
  transport: 'hls' | 'dash'
  video: SegmentPlan
  audio?: SegmentPlan
  headers?: Record<string, string>
  container: 'mp4' | 'mkv' | 'm4a' | 'webm'
  title: string
  durationSec?: number
}

export type MediaResolution =
  MuxResolution | DirectResolution | SegmentedResolution

/**
 * Quality requested by the submitter (parsed from `meta.qualityLabel` by the
 * bridge receiver). Only shapes parseQualityHint recognizes reach a resolver,
 * so a client never hands over raw yt-dlp selector syntax.
 */
export interface MediaQualityHint {
  /** Cap the video height — "1080p" means best ≤1080. */
  height?: number
  /** Resolve the best audio stream only; the caller extracts MP3 after the
   *  download, so the mux path is skipped entirely. */
  audioOnly?: boolean
}

export interface MediaResolveOptions {
  /** The desktop user explicitly requested extraction for this single page. */
  forcePageExtraction?: boolean
  exactHeight?: number
  /** Exact page format selected by the media downloads view. */
  formatKey?: string
  taskProxy?: string
  pageIntent?: boolean
  qualityHint?: MediaQualityHint
  signal?: AbortSignal
}

export type MediaResolver = (
  url: string,
  cookieHeader?: string,
  options?: MediaResolveOptions
) => Promise<MediaResolution | { kind: 'unavailable'; message: string } | null>

/**
 * Run resolvers in order and return the first positive result.
 *
 * Ordering is policy: plugin site-resolvers run before the yt-dlp fallback so
 * an installed, site-specific resolver always wins over the generic one.
 * A resolver that returns null yields to the next candidate.
 *
 * `options` (the quality hint) is forwarded to every candidate; a resolver
 * whose signature ignores the extra argument simply declines to specialize.
 */
export function composeMediaResolvers(
  ...resolvers: readonly (MediaResolver | undefined)[]
): MediaResolver {
  const active = resolvers.filter(
    (resolver): resolver is MediaResolver => typeof resolver === 'function'
  )
  return async (url, cookieHeader, options) => {
    for (const resolver of active) {
      const resolution = await resolver(url, cookieHeader, options)
      if (resolution) return resolution
    }
    return null
  }
}

/**
 * Adapt the plugin mux seam (which returns a bare mux pair or null) to the
 * media resolver contract.
 */
export function fromMuxPairResolver(
  resolve: (
    url: string,
    cookieHeader?: string
  ) => Promise<{
    videoUrl: string
    audioUrl: string
    container: 'mp4' | 'mkv'
    headers?: Record<string, string>
    title?: string
    durationSec?: number
  } | null>
): MediaResolver {
  return async (url, cookieHeader) => {
    const pair = await resolve(url, cookieHeader)
    if (!pair) return null
    return { kind: 'mux', ...pair }
  }
}
