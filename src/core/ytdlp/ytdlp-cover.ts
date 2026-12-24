import { fetchCover } from '@core/media/media-draft-previews'
import type { YtdlpInfo } from './ytdlp-choices'
import { detectPlatformLabel } from './ytdlp-details'

// Sites with tall or square pictures. Nothing is fetched for them.
const BLOCKED_SITES = new Set([
  'Instagram',
  'TikTok',
  'Threads',
  'Pinterest',
  'Douyin',
  'Xiaohongshu',
])

// Longest wait for the picture. The search table never waits longer.
const COVER_WAIT_MS = 3000

// A wide picture: 16:9 is 1.78, 4:3 is 1.33.
const MIN_RATIO = 1.3
const MAX_RATIO = 2.5
// With 16:9 pictures around, a 4:3 one (black bars) is skipped.
const WIDESCREEN_RATIO = 1.7
// Wide enough to look sharp on a scaled screen, still a small file.
const GOOD_WIDTH = 480

interface Thumb {
  url: string
  width: number
  height: number
}

function isSized(value: unknown): value is Thumb {
  if (!value || typeof value !== 'object') return false
  const t = value as Record<string, unknown>
  return (
    typeof t.url === 'string' &&
    typeof t.width === 'number' &&
    typeof t.height === 'number' &&
    t.height > 0
  )
}

function isWide(t: Thumb): boolean {
  const ratio = t.width / t.height
  return ratio >= MIN_RATIO && ratio <= MAX_RATIO
}

// Up to 3 links, best first: the smallest picture that is sharp enough, the
// next larger one, then the widest one that is smaller. A bigger picture may
// be over the size limit, so the next one is the fallback.
// yt-dlp sent sizes: wide pictures only, and nothing if none is wide.
// yt-dlp sent no sizes: its default thumbnail (the window checks its shape).
function chooseLinks(info: YtdlpInfo): string[] {
  const list: unknown[] = Array.isArray(info.thumbnails) ? info.thumbnails : []
  const sized = list.filter(isSized)
  if (sized.length > 0) {
    const wide = sized.filter(isWide)
    const widescreen = wide.filter(
      (t) => t.width / t.height >= WIDESCREEN_RATIO
    )
    const pool = (widescreen.length > 0 ? widescreen : wide).sort(
      (a, b) => a.width - b.width
    )
    const big = pool.filter((t) => t.width >= GOOD_WIDTH)
    const small = pool.filter((t) => t.width < GOOD_WIDTH).reverse()
    return [big[0], big[1], small[0]]
      .filter((t): t is Thumb => Boolean(t))
      .map((t) => t.url)
  }
  return typeof info.thumbnail === 'string' ? [info.thumbnail] : []
}

/**
 * A picture as a data: link, or undefined. It never throws.
 * The link comes from the website, so upstream's fetchCover does the safe part:
 * https only, public servers only, no redirects, no cookies, 256 KB at most,
 * and the bytes must be a real jpeg, png or webp.
 */
export async function pickCover(
  info: YtdlpInfo,
  pageUrl: string,
  proxy: string
): Promise<string | undefined> {
  try {
    if (BLOCKED_SITES.has(detectPlatformLabel(pageUrl))) return undefined
    // One wait for all tries together.
    const signal = AbortSignal.timeout(COVER_WAIT_MS)
    for (const link of chooseLinks(info)) {
      if (signal.aborted) break
      try {
        const source = new URL(link)
        const picture = await fetchCover(
          source,
          proxy.trim() || undefined,
          signal
        )
        if (picture) return picture
      } catch {
        // Try the next picture.
      }
    }
    return undefined
  } catch {
    return undefined
  }
}
