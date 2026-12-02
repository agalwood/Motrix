import type { MediaResolver } from '@core/media/ytdlp/media-resolver'
import type { PluginHost } from '@core/plugin/host/plugin-host'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import { makeResolvePluginMedia } from '@core/plugin/resolve-to-hls'
import {
  classifyMediaUrl,
  isHlsManifestUrl,
  isMediaSiteUrl,
  isYouTubeUrl,
} from '@shared/lib/media-url'

// Plugin được thử một lần theo thứ tự chung trước khi chuyển sang yt-dlp.
export function makeResolveMedia(
  pluginRegistry: PluginRegistry,
  pluginHost: PluginHost,
  fallback?: MediaResolver,
  origin: 'desktop' | 'extension' = 'desktop',
  getUserAgent?: () => string | undefined
): MediaResolver {
  const resolvePlugin = makeResolvePluginMedia(
    pluginRegistry,
    pluginHost,
    getUserAgent
  )
  return async (url: string, cookieHeader?: string, options?) => {
    const kind = classifyMediaUrl(url)
    const automaticHls =
      isHlsManifestUrl(url) &&
      !options?.taskProxy &&
      !options?.forcePageExtraction &&
      !options?.exactHeight &&
      !options?.qualityHint &&
      !options?.sourceId
    // Manifest dán trực tiếp cũng cần plugin giải mã; file thường giữ đường direct.
    if (
      kind === 'direct-file' &&
      options?.sourceKind !== 'hls' &&
      !automaticHls
    )
      return null
    if (
      options?.taskProxy ||
      (options?.forcePageExtraction &&
        !options.sourceId &&
        !options.exactHeight)
    )
      return origin === 'desktop' || kind === 'video-page'
        ? fallback
          ? fallback(url, cookieHeader, options)
          : null
        : null
    if (options?.qualityHint) {
      return fallback && isMediaSiteUrl(url)
        ? fallback(url, cookieHeader, options)
        : null
    }
    const resolverOptions = automaticHls
      ? { ...options, sourceKind: 'hls' as const }
      : options
    const pluginResult = await resolvePlugin(url, cookieHeader, resolverOptions)
    if (pluginResult) return pluginResult
    // Lựa chọn nguồn tường minh không được đổi sang một nguồn yt-dlp khác.
    if (options?.sourceId)
      return {
        kind: 'unavailable',
        message: 'settings.integration.media.pipelineUnavailable',
      }
    if (
      resolverOptions?.sourceKind === 'hls' ||
      (kind === 'unknown' && !options?.forcePageExtraction)
    )
      return null
    // A generic browser link submission carries no request for YouTube
    // extraction. Preserve installed site plugins and leave an unhandled link
    // to its normal direct path. Desktop paste and explicit formats are separate.
    if (origin === 'extension' && isYouTubeUrl(url) && !options?.pageIntent)
      return null
    return fallback ? fallback(url, cookieHeader, options) : null
  }
}
