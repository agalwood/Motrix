import { spawn as nativeSpawn } from 'node:child_process'
import type { MediaResolver } from '@core/media/ytdlp/media-resolver'
import { throwIfYtdlpAborted } from '@core/media/ytdlp/ytdlp-execution'
import {
  createYtdlpFormatLister,
  type YtdlpFormatLister,
} from '@core/media/ytdlp/ytdlp-formats'
import {
  locateYtdlp,
  probeYtdlp,
  type YtdlpLocation,
} from '@core/media/ytdlp/ytdlp-locator'
import {
  createYtdlpMediaResolver,
  type YtdlpResolverDeps,
} from '@core/media/ytdlp/ytdlp-resolver'
import { normalizeProxyUrl } from '@core/proxy/aria2-proxy-routing'
import { proxyToUrl } from '@core/proxy/serializers'
import { isMediaSiteUrl } from '@shared/lib/media-url'
import type { MediaCatalog } from '@shared/schemas/media-selection'
import type { MediaSettings, ProxySettings } from '@shared/types/settings'
import type { PublishSubtitle } from '../subtitle-files'
import {
  inspectPage,
  MediaInspectionError,
  writePageSubtitles,
} from './page-options'
import type { SpawnLike } from './ytdlp-locator'
import { buildQualityFormat } from './ytdlp-resolver'

/**
 * Host wiring shared by the desktop and Server yt-dlp adapters.
 *
 * Owns the three shell-specific concerns the core resolver deliberately does
 * not: reading persisted Settings live, locating the binary (with a cache so
 * a media URL never pays a fresh probe), and turning the download-scoped
 * proxy setting into a yt-dlp `--proxy` URL.
 */

const NEGATIVE_CACHE_MS = 60_000

/**
 * Proxy URL for the download scope, or null when the proxy does not apply.
 * Only the `download` scope matters here: this URL is handed to yt-dlp to
 * fetch stream metadata, not to the app's update or plugin traffic.
 */
export function proxyUrlForDownload(proxy: ProxySettings): string | null {
  if (!proxy.enabled || !proxy.scopes.download) return null
  if (!proxy.host.trim()) return null
  const result = proxyToUrl({ ...proxy, host: proxy.host.trim() })
  // The shared serializer omits authentication when user is empty. Preserve a
  // password-only configuration so the extractor refuses it instead of direct
  // or unauthenticated access through the selected proxy.
  if (!proxy.user && proxy.password) {
    const url = new URL(result)
    url.password = proxy.password
    return url.href
  }
  return result
}

function publicExtractorProxyOptions(proxy: ProxySettings): {
  proxy?: string
  proxyUnsupportedReason?: 'proxy-bypass-unsupported'
} {
  if (proxy.enabled && proxy.scopes.download && proxy.bypass.length > 0) {
    // yt-dlp networking backends disagree on bypass matching. Do not silently
    // discard the user's routing rule or weaken it to an approximate match.
    return { proxyUnsupportedReason: 'proxy-bypass-unsupported' }
  }
  const url = proxyUrlForDownload(proxy)
  return url ? { proxy: url } : {}
}

export interface YtdlpShellDeps {
  installation?: {
    eligiblePath(signal?: AbortSignal): Promise<string | null>
    isReservedPath(path: string): boolean
    spawn: SpawnLike
  }
  describeFailure: (reason: string) => string
  getMediaSettings: () => MediaSettings
  getProxySettings: () => ProxySettings
  /** Whether a mux task can be dispatched (FFmpeg + media pipeline live). */
  isMuxAvailable: () => boolean | Promise<boolean>
  env?: Record<string, string | undefined>
  locate?: typeof locateYtdlp
}

export interface ShellYtdlpResolver {
  inspect(
    url: string,
    proxy: string | undefined,
    signal: AbortSignal,
    onCover?: (url: string, proxy?: string) => void,
    includeFormats?: boolean
  ): Promise<MediaCatalog>
  subtitles(
    url: string,
    proxy: string | undefined,
    file: string,
    tracks: MediaCatalog['subtitles'],
    signal: AbortSignal,
    publish: PublishSubtitle
  ): Promise<void>
  resolve: MediaResolver
  /** List the qualities a URL offers — the grab overlay's picker backend. */
  listFormats: YtdlpFormatLister
  /** Drop the cached binary location; used after Settings change. */
  invalidate: () => void
  /** Current probe result, for the Settings "detected" indicator. */
  location: () => Promise<YtdlpLocation>
}

export function createShellYtdlpResolver(
  deps: YtdlpShellDeps
): ShellYtdlpResolver {
  const env = deps.env ?? process.env
  let cache: {
    managedPath: string | null
    configuredPath: string
    location: YtdlpLocation
    probedAt: number
  } | null = null

  const locate = deps.locate ?? locateYtdlp

  const probe = async (
    configuredPath: string,
    signal?: AbortSignal
  ): Promise<YtdlpLocation> => {
    throwIfYtdlpAborted(signal)
    const managedPath = (await deps.installation?.eligiblePath(signal)) ?? null
    const now = Date.now()
    if (
      cache &&
      cache.configuredPath === configuredPath &&
      cache.managedPath === managedPath &&
      (cache.location.available || now - cache.probedAt < NEGATIVE_CACHE_MS)
    ) {
      return cache.location
    }
    const lookup = {
      configuredPath,
      env,
      ...(signal ? { signal } : {}),
      ...(managedPath ? { managedPath } : {}),
      ...(deps.installation
        ? { isReservedPath: deps.installation.isReservedPath }
        : {}),
    }
    const location = deps.installation
      ? await locate(lookup, (file, probeSignal) =>
          probeYtdlp(file, deps.installation?.spawn, undefined, probeSignal)
        )
      : await locate(lookup)
    throwIfYtdlpAborted(signal)
    cache = { configuredPath, managedPath, location, probedAt: now }
    return location
  }

  const resolveBinaryPath = async (
    signal?: AbortSignal
  ): Promise<string | null> => {
    const configuredPath = deps.getMediaSettings().ytdlpBinaryPath
    const location = await probe(configuredPath, signal)
    if (deps.getMediaSettings().ytdlpBinaryPath !== configuredPath) return null
    return location.binaryPath
  }

  const resolverDeps = {
    ...(deps.installation ? { spawnImpl: deps.installation.spawn } : {}),
    resolveBinaryPath,
    readOptions: () => {
      const media = deps.getMediaSettings()
      const proxy = publicExtractorProxyOptions(deps.getProxySettings())
      return {
        enabled: media.ytdlpEnabled,
        configuredBinaryPath: media.ytdlpBinaryPath,
        maxHeight: media.ytdlpMaxHeight,
        ...(media.ytdlpFormat.trim()
          ? { format: media.ytdlpFormat.trim() }
          : {}),
        ...proxy,
      }
    },
    isMuxAvailable: deps.isMuxAvailable,
  } satisfies YtdlpResolverDeps

  // Same policy gates and probe as the resolver — a URL the submit path
  // would decline is also a URL this lister declines (and vice versa), so
  // the picker never promises a quality the submit would refuse.
  const formatLister = createYtdlpFormatLister({
    ...(deps.installation ? { spawnImpl: deps.installation.spawn } : {}),
    resolveBinaryPath,
    readOptions: () => {
      const media = deps.getMediaSettings()
      const proxy = publicExtractorProxyOptions(deps.getProxySettings())
      return {
        enabled: media.ytdlpEnabled,
        ...proxy,
      }
    },
    isMediaSite: isMediaSiteUrl,
  })

  const pageTool = async (
    taskProxy: string | undefined,
    signal: AbortSignal
  ) => {
    const opts = resolverDeps.readOptions()
    if (!opts.enabled) throw new MediaInspectionError('disabled')
    if (opts.proxyUnsupportedReason) throw new MediaInspectionError('proxy')
    const endpoint = taskProxy?.trim()
      ? normalizeProxyUrl(taskProxy.trim())
      : null
    if (
      taskProxy?.trim() &&
      (endpoint?.protocol !== 'http:' || endpoint.username || endpoint.password)
    )
      throw new MediaInspectionError('proxy')
    const proxy = endpoint?.href ?? opts.proxy
    if (proxy && (new URL(proxy).username || new URL(proxy).password))
      throw new MediaInspectionError('proxy')
    const binary = await resolveBinaryPath(signal)
    if (!binary) throw new MediaInspectionError('missing')
    const mux = await deps.isMuxAvailable()
    const current = resolverDeps.readOptions()
    if (
      !current.enabled ||
      current.configuredBinaryPath !== opts.configuredBinaryPath ||
      current.proxyUnsupportedReason ||
      (!endpoint && current.proxy !== opts.proxy)
    )
      throw new Error('settings-changed')
    const format = opts.maxHeight
      ? buildQualityFormat({ height: opts.maxHeight }, mux)
      : opts.format || buildQualityFormat({}, mux)
    return {
      binary,
      proxy,
      format,
      mux,
      sortByHeight: !!opts.maxHeight,
      spawn: deps.installation?.spawn ?? (nativeSpawn as unknown as SpawnLike),
    }
  }
  const resolve = createYtdlpMediaResolver(resolverDeps)
  return {
    inspect: async (url, proxy, signal, onCover, includeFormats) =>
      inspectPage(
        url,
        await pageTool(proxy, signal),
        signal,
        onCover,
        includeFormats
      ),
    subtitles: async (url, proxy, file, tracks, signal, publish) =>
      writePageSubtitles(
        url,
        file,
        tracks,
        await pageTool(proxy, signal),
        signal,
        publish
      ),
    resolve: async (...args) => {
      const result = await resolve(...args)
      if (result?.kind !== 'unavailable') return result
      return {
        kind: 'unavailable',
        message: deps.describeFailure(result.reason),
      }
    },
    listFormats: async (req, signal) => {
      throwIfYtdlpAborted(signal)
      if (
        req.cookies?.length ||
        !deps.getMediaSettings().ytdlpEnabled ||
        publicExtractorProxyOptions(deps.getProxySettings())
          .proxyUnsupportedReason
      )
        return formatLister(req, signal)
      const pipelineAvailable = await deps.isMuxAvailable()
      throwIfYtdlpAborted(signal)
      return formatLister(
        {
          ...req,
          audioExtractAvailable: req.audioExtractAvailable && pipelineAvailable,
          muxAvailable:
            (req.muxAvailable ?? req.audioExtractAvailable) &&
            pipelineAvailable,
        },
        signal
      )
    },
    invalidate: () => {
      cache = null
    },
    location: () => probe(deps.getMediaSettings().ytdlpBinaryPath),
  }
}
