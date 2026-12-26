import type { MediaResolver } from '@core/media/ytdlp/media-resolver'
import { urlMatchesHostPermissions } from '@core/plugin/hooks/eligibility'
import type { PluginHost } from '@core/plugin/host/plugin-host'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import {
  classifyMediaUrl,
  isMediaSiteUrl,
  isYouTubeUrl,
} from '@shared/lib/media-url'
import type { PluginManifest } from '@shared/types/plugin'

/**
 * A plugin contributes to the mux pre-resolve seam when it is an enabled
 * `site-resolver` that declares a PUBLIC command whose id is
 * `${manifest.id}.resolve` — the resolve-command marker.
 *
 * Keying off this marker (not the `site-resolver` category alone) is the
 * load-bearing distinction learned in A1: a plugin can be a `site-resolver`
 * whose hostPermissions match all URLs and still have NO resolve command —
 * motrix.scraper-hook (since retired from the built-in set) was exactly that,
 * working through the `beforeCreate` hook rather than the mux command seam.
 * Deriving seam membership from the category alone would let such a plugin
 * collapse routing to match-everything and send every download through a
 * resolver VM.
 */
function contributesResolveCommand(manifest: PluginManifest): boolean {
  const commands = manifest.contributes?.commands ?? []
  const marker = `${manifest.id}.resolve`
  return commands.some((c) => c.public === true && c.id === marker)
}

/**
 * Build the `resolveMedia` factory for BridgeReceiver. Enumerates enabled
 * site-resolver plugins that contribute a `${id}.resolve` command and whose
 * manifest hostPermissions admit the URL, then tries them in a deterministic
 * order (builtin origin before community, then by id) until one returns a mux
 * pair. No plugin id is hardcoded — the official host ships zero site knowledge;
 * a community resolver contributes its own hostPermissions once installed.
 * Any resolver error or a non-mux result falls through to the next candidate;
 * an empty candidate set returns null → the direct download proceeds.
 *
 * `fallback` runs once every plugin has declined. It is the yt-dlp resolver,
 * so an installed site-specific resolver always wins over the generic
 * extractor and a URL no resolver claims is only then handed to yt-dlp.
 */
export function makeResolveMedia(
  pluginRegistry: PluginRegistry,
  pluginHost: PluginHost,
  fallback?: MediaResolver,
  origin: 'desktop' | 'extension' = 'desktop'
): MediaResolver {
  return async (url: string, cookieHeader?: string, options?) => {
    const kind = classifyMediaUrl(url)
    if (kind === 'direct-file') return null
    // The public quality picker lists yt-dlp formats. Legacy plugin commands
    // have no quality-selection contract and may otherwise turn MP3 into a
    // video download or ignore the requested height. Automatic downloads keep
    // their existing plugin ordering and credential handoff.
    if (options?.formatKey || options?.taskProxy || options?.exactHeight)
      return fallback ? fallback(url, cookieHeader, options) : null
    if (options?.qualityHint) {
      return fallback && isMediaSiteUrl(url)
        ? fallback(url, cookieHeader, options)
        : null
    }
    if (kind === 'unknown') {
      return origin === 'desktop' && options?.forcePageExtraction && fallback
        ? fallback(url, cookieHeader, options)
        : null
    }
    const candidates = pluginRegistry
      .entries()
      .filter(
        (e) =>
          e.enabled &&
          (e.manifest.categories ?? []).includes('site-resolver') &&
          contributesResolveCommand(e.manifest) &&
          urlMatchesHostPermissions(e.manifest.hostPermissions, url)
      )
      .sort((a, b) => {
        // Deterministic: builtin origin first, then id lexicographic.
        if (a.origin !== b.origin) return a.origin === 'builtin' ? -1 : 1
        return a.manifest.id < b.manifest.id
          ? -1
          : a.manifest.id > b.manifest.id
            ? 1
            : 0
      })

    for (const e of candidates) {
      const id = e.manifest.id
      // Activate + invoke; any failure is non-fatal and falls through to the
      // next candidate. Pass cookies only when present (e.g. bilibili HD) — a
      // resolver whose argsSchema omits `cookies` (additionalProperties:false)
      // must not receive an undefined key, so use a conditional spread.
      try {
        await pluginHost.activate(id)
        const invokeArgs = cookieHeader
          ? { url, cookies: cookieHeader }
          : { url }
        const res = await pluginHost.invokeCommand(
          id,
          `${id}.resolve`,
          invokeArgs
        )
        if (
          res !== null &&
          typeof res === 'object' &&
          (res as Record<string, unknown>).kind === 'mux'
        ) {
          const r = res as {
            video: { url: string; headers?: Record<string, string> }
            audio: { url: string }
            container?: 'mp4' | 'mkv'
            title?: string
          }
          return {
            kind: 'mux',
            videoUrl: r.video.url,
            audioUrl: r.audio.url,
            container: r.container ?? 'mp4',
            ...(r.video.headers ? { headers: r.video.headers } : {}),
            ...(r.title ? { title: r.title } : {}),
          }
        }
        // non-mux / null → try the next candidate
      } catch {
        // resolver failed → try the next candidate
      }
    }
    // A generic browser link submission carries no request for YouTube
    // extraction. Preserve installed site plugins and leave an unhandled link
    // to its normal direct path. Desktop paste and explicit formats are separate.
    if (origin === 'extension' && isYouTubeUrl(url) && !options?.pageIntent)
      return null
    return fallback ? fallback(url, cookieHeader, options) : null
  }
}
