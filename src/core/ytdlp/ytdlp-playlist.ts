import { admitHttpSource } from '@core/task/source-admission'

const PLAYLIST_TIMEOUT_MS = 15_000
// A playlist is a small text file. Anything bigger is not a playlist.
const PLAYLIST_MAX_BYTES = 8 * 1024 * 1024

/** Fetch the text of an HLS playlist that yt-dlp found. Throws on any problem. */
export async function fetchPlaylistText(
  url: string,
  headers: Record<string, string>
): Promise<string> {
  const admitted = admitHttpSource(url)
  // Let fetch choose the encoding it can decode.
  const sent: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'accept-encoding') sent[name] = value
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PLAYLIST_TIMEOUT_MS)
  try {
    const response = await fetch(admitted, {
      headers: sent,
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`Playlist request failed: HTTP ${response.status}`)
    }
    const length = Number(response.headers.get('content-length') ?? '0')
    if (length > PLAYLIST_MAX_BYTES) throw new Error('Playlist is too large.')
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength > PLAYLIST_MAX_BYTES) {
      throw new Error('Playlist is too large.')
    }
    return new TextDecoder('utf-8').decode(bytes)
  } finally {
    clearTimeout(timer)
  }
}
