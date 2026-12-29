import { isVideoFilePath } from '@shared/constants/file-types'
import { extractExtension } from './path-ext'

/** Hosts eligible for an explicit format lookup from the browser extension. */
const MEDIA_SITE_SUFFIXES: readonly string[] = [
  'youtube.com',
  'youtube-nocookie.com',
  'youtu.be',
  'vimeo.com',
  'dailymotion.com',
  'dai.ly',
  'facebook.com',
  'fb.watch',
  'instagram.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
  't.co',
  'reddit.com',
  'redd.it',
  'twitch.tv',
  'soundcloud.com',
  'on.soundcloud.com',
  'bilibili.com',
  'b23.tv',
  'nicovideo.jp',
  'vk.com',
  'vkvideo.ru',
  'ok.ru',
  'rutube.ru',
  'pinterest.com',
  'pin.it',
  'streamable.com',
  'bandcamp.com',
  'mixcloud.com',
  'ted.com',
  'archive.org',
  'imgur.com',
  '9gag.com',
  'likee.video',
  'snapchat.com',
  'linkedin.com',
  'loom.com',
  'wistia.com',
  'viddler.com',
  'rumble.com',
  'odysee.com',
  'bitchute.com',
  'peertube.fr',
  'media.ccc.de',
]

const DOWNLOAD_EXTENSIONS = new Set([
  '.7z',
  '.aac',
  '.aab',
  '.apk',
  '.appimage',
  '.avif',
  '.bin',
  '.bmp',
  '.bz2',
  '.csv',
  '.deb',
  '.dmg',
  '.doc',
  '.docx',
  '.epub',
  '.exe',
  '.flac',
  '.gif',
  '.gz',
  '.ico',
  '.img',
  '.iso',
  '.jar',
  '.jpeg',
  '.jpg',
  '.json',
  '.m3u8',
  '.m4a',
  '.mobi',
  '.mp3',
  '.mpd',
  '.mpeg',
  '.mpg',
  '.msi',
  '.msix',
  '.ogg',
  '.opus',
  '.pdf',
  '.pkg',
  '.png',
  '.ppt',
  '.pptx',
  '.rar',
  '.rpm',
  '.srt',
  '.svg',
  '.tar',
  '.tgz',
  '.torrent',
  '.txt',
  '.vtt',
  '.wav',
  '.webp',
  '.xls',
  '.xlsx',
  '.xz',
  '.zip',
  '.zst',
])

function httpUrl(value: string): URL | null {
  const url = URL.parse(value)
  return url &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username &&
    !url.password
    ? url
    : null
}

/** Site-wide browser distribution policy, independent of automatic playback-route detection. */
export function isYouTubeUrl(value: string): boolean {
  const url = httpUrl(value)
  if (!url) return false
  const host = url.hostname.replace(/\.$/, '')
  return ['youtube.com', 'youtube-nocookie.com', 'youtu.be'].some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  )
}

export function isMediaSiteUrl(value: string): boolean {
  const url = httpUrl(value)
  if (!url) return false
  const host = url.hostname.replace(/\.$/, '')
  return MEDIA_SITE_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  )
}

export type MediaUrlKind = 'video-page' | 'direct-file' | 'unknown'

/** Only positive playback routes are automatic. A media site's other pages can be ordinary HTML. */
export function classifyMediaUrl(value: string): MediaUrlKind {
  const url = httpUrl(value)
  return url ? classifyHttpUrl(url) : 'unknown'
}

function classifyHttpUrl(url: URL): MediaUrlKind {
  const host = url.hostname.replace(/\.$/, '').replace(/^www\./, '')
  let pathname = url.pathname
  try {
    // Percent-encoded filenames carry the same extension as their literal spelling.
    pathname = decodeURIComponent(pathname)
  } catch {
    return 'unknown'
  }
  if (
    isVideoFilePath(pathname) ||
    DOWNLOAD_EXTENSIONS.has(extractExtension(pathname)) ||
    (host === 'github.com' &&
      /^\/[^/]+\/[^/]+\/releases\/(?:download\/[^/]+|latest\/download)\/[^/]+$/.test(
        pathname
      )) ||
    ((host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) &&
      pathname === '/videoplayback')
  )
    return 'direct-file'

  if (
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com'
  ) {
    const videoId = url.searchParams.get('v') ?? ''
    return (pathname === '/watch' && /^[\w-]+$/.test(videoId)) ||
      /^\/(?:shorts|live|embed|v)\/[\w-]+\/?$/.test(pathname)
      ? 'video-page'
      : 'unknown'
  }
  if (host === 'player.bilibili.com' && pathname === '/player.html') {
    return /^(?:BV\w+)$/.test(url.searchParams.get('bvid') ?? '') ||
      /^\d+$/.test(url.searchParams.get('aid') ?? '')
      ? 'video-page'
      : 'unknown'
  }
  if (
    host === 'facebook.com' &&
    /^\/watch\/?$/.test(pathname) &&
    /^\d+$/.test(url.searchParams.get('v') ?? '')
  )
    return 'video-page'
  return Object.hasOwn(PLAYBACK_PATHS, host) &&
    PLAYBACK_PATHS[host]?.test(pathname)
    ? 'video-page'
    : 'unknown'
}

/** New Task applies local playback rules only when requested. A per-link
 * override lasts for the current draft and takes precedence over detection. */
export function mediaLinkIntent(
  value: string,
  autoDetect: boolean,
  override?: boolean
) {
  const url = httpUrl(value)
  if (!url) return null
  const kind = classifyHttpUrl(url)
  if (kind === 'direct-file') return null
  if (override !== undefined) return override ? 'manual' : 'off'
  return autoDetect && kind === 'video-page' ? 'auto' : 'off'
}

const BILIBILI_PLAYBACK =
  /^\/(?:video\/(?:BV\w+|av\d+)|bangumi\/play\/(?:ep|ss)\d+)\/?$/
const POST_PATH =
  /^\/(?:[a-z0-9_]{1,15}|i\/web)\/status\/\d+(?:\/video\/\d+)?\/?$/i
const PLAYBACK_PATHS: Readonly<Partial<Record<string, RegExp>>> = {
  'youtu.be': /^\/[\w-]+\/?$/,
  'youtube-nocookie.com': /^\/embed\/[\w-]+\/?$/,
  'b23.tv':
    /^\/(?!(?:search|profile|settings|download|privacy|register)\/?$)(?:BV\w+|av\d+|ep\d+|[a-z0-9]{6,12})\/?$/i,
  'x.com': POST_PATH,
  'twitter.com': POST_PATH,
  'mobile.twitter.com': POST_PATH,
  'bilibili.com': BILIBILI_PLAYBACK,
  'm.bilibili.com': BILIBILI_PLAYBACK,
  'vimeo.com':
    /^\/(?:\d+(?:\/[a-f\d]+)?|channels\/[\w-]+\/\d+|groups\/[\w-]+\/videos\/\d+|showcase\/\d+\/video\/\d+)\/?$/i,
  'player.vimeo.com': /^\/video\/\d+\/?$/,
  'dailymotion.com': /^\/(?:embed\/)?video\/[\w-]+\/?$/,
  'dai.ly': /^\/[a-z\d]+\/?$/i,
  'twitch.tv': /^\/(?:videos\/\d+|\w+\/clip\/[\w-]+)\/?$/,
  'clips.twitch.tv': /^\/[\w-]+\/?$/,
  'tiktok.com': /^\/@[^/]+\/video\/\d+\/?$/,
  'instagram.com': /^\/reel\/[\w-]+\/?$/,
  'facebook.com': /^\/(?:reel\/\d+|[^/]+\/videos\/\d+)\/?$/,
  'nicovideo.jp': /^\/watch\/(?:sm|so|nm)?\d+\/?$/,
  'rutube.ru': /^\/video\/[a-f\d]{32}\/?$/i,
  'loom.com': /^\/(?:share|embed)\/[a-f\d]{32}\/?$/i,
  'ted.com': /^\/talks\/[\w-]+\/?$/,
}
