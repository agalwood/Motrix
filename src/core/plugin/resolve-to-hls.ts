import { BridgeReceiverError } from '@core/bridge-receiver/errors'
import { getLogger } from '@core/logger'
import {
  admitMediaRequest,
  type MediaRequestPolicy,
} from '@core/media/media-request-policy'
import type { MediaResolver } from '@core/media/ytdlp/media-resolver'
import { ErrorCodes, makeMdxpError } from '@motrix/mdxp'
import {
  type MediaCatalog,
  pluginMediaPreviewResultSchema,
} from '@shared/schemas/media-selection'
import {
  type PluginHlsResult,
  pluginHlsResultSchema,
} from '@shared/schemas/plugin-hls-result'
import { urlMatchesHostPermissions } from './hooks/eligibility'
import type { PluginHost } from './host/plugin-host'
import type { PluginRegistry } from './plugin-registry'

const log = getLogger('plugin:hls-resolver')

function resolverFailureReason(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Resolver threw a non-Error value'
  // Message của plugin không được mang URL, header hay session vào log.
  return message
    .replace(/\b(?:https?|wss?|ftp):\/\/[^\s<>"`]+/gi, '[redacted-url]')
    .replace(
      /\b(?:cookie|set-cookie|authorization|proxy-authorization)\s*:[^\r\n]*/gi,
      '[redacted-header]'
    )
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(
      /\b(?:[\w-]*(?:token|secret|password|nonce|signature)|cookies?|session(?:id)?|hash|uid|ct)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gi,
      '[redacted-session]'
    )
    .slice(0, 2048)
}

export type ResolvedHls = PluginHlsResult & {
  requestPolicy: MediaRequestPolicy
}
export type ResolveToHls = (
  url: string,
  cookieHeader?: string,
  options?: { sourceKind?: 'hls'; height?: number; sourceId?: string }
) => Promise<ResolvedHls | null>

export function makeResolvePluginMedia(
  registry: Pick<PluginRegistry, 'entries'>,
  host: Pick<PluginHost, 'activate' | 'invokeCommand'>,
  getUserAgent?: () => string | undefined
): MediaResolver {
  return async (url, cookieHeader, options) => {
    const candidates = registry
      .entries()
      .filter(
        (entry) =>
          entry.enabled &&
          entry.manifest.categories?.includes('site-resolver') &&
          entry.manifest.contributes.commands?.some(
            (command) =>
              command.public === true &&
              command.id === `${entry.manifest.id}.resolve`
          ) &&
          urlMatchesHostPermissions(entry.manifest.hostPermissions, url)
      )
      .sort((a, b) => {
        if (a.origin !== b.origin) return a.origin === 'builtin' ? -1 : 1
        return a.manifest.id < b.manifest.id
          ? -1
          : a.manifest.id > b.manifest.id
            ? 1
            : 0
      })
    let failed = false
    for (const entry of candidates) {
      let value: unknown
      try {
        const schema = entry.manifest.contributes.commands?.find(
          (command) => command.id === `${entry.manifest.id}.resolve`
        )?.argsSchema
        const acceptsUserAgent =
          schema !== null &&
          typeof schema === 'object' &&
          'properties' in schema &&
          schema.properties !== null &&
          typeof schema.properties === 'object' &&
          Object.hasOwn(schema.properties, 'userAgent')
        const userAgent = acceptsUserAgent ? getUserAgent?.() : undefined
        if (
          options?.exactHeight !== undefined &&
          !(
            schema &&
            typeof schema === 'object' &&
            'properties' in schema &&
            schema.properties &&
            typeof schema.properties === 'object' &&
            Object.hasOwn(schema.properties, 'height')
          )
        )
          continue
        if (
          options?.sourceId !== undefined &&
          !(
            schema &&
            typeof schema === 'object' &&
            'properties' in schema &&
            schema.properties &&
            typeof schema.properties === 'object' &&
            Object.hasOwn(schema.properties, 'sourceId')
          )
        )
          continue
        await host.activate(entry.manifest.id)
        value = await host.invokeCommand(
          entry.manifest.id,
          `${entry.manifest.id}.resolve`,
          {
            url,
            ...(cookieHeader ? { cookies: cookieHeader } : {}),
            ...(userAgent ? { userAgent } : {}),
            ...(options?.exactHeight !== undefined
              ? { height: options.exactHeight }
              : {}),
            ...(options?.sourceId !== undefined
              ? { sourceId: options.sourceId }
              : {}),
          },
          { timeoutMs: 35_000 }
        )
      } catch (error) {
        log.warn(
          {
            pluginId: entry.manifest.id,
            reason: resolverFailureReason(error),
          },
          'HLS resolver failed'
        )
        failed = true
        continue
      }
      if (
        value &&
        typeof value === 'object' &&
        'kind' in value &&
        value.kind === 'mux'
      ) {
        if (
          options?.sourceKind === 'hls' ||
          !('video' in value) ||
          !('audio' in value)
        )
          continue
        const mux = value as {
          video: { url: string; headers?: Record<string, string> }
          audio: { url: string }
          container?: 'mp4' | 'mkv'
          title?: string
        }
        if (
          !mux.video ||
          typeof mux.video.url !== 'string' ||
          !mux.audio ||
          typeof mux.audio.url !== 'string'
        )
          continue
        return {
          kind: 'mux',
          videoUrl: mux.video.url,
          audioUrl: mux.audio.url,
          container: mux.container ?? 'mp4',
          ...(mux.video.headers ? { headers: mux.video.headers } : {}),
          ...(mux.title ? { title: mux.title } : {}),
        }
      }
      if (
        !value ||
        typeof value !== 'object' ||
        !('kind' in value) ||
        value.kind !== 'hls'
      )
        continue
      if (!entry.manifest.permissions?.includes('http'))
        throw new BridgeReceiverError(
          'invalid-payload',
          'HLS resolver requires HTTP permission'
        )
      const current = registry
        .entries()
        .find((candidate) => candidate.manifest.id === entry.manifest.id)
      if (!current?.enabled || current.manifest !== entry.manifest) {
        throw new BridgeReceiverError(
          'invalid-payload',
          'HLS resolver policy changed during resolution'
        )
      }
      const parsed = pluginHlsResultSchema.safeParse(value)
      if (!parsed.success)
        throw new BridgeReceiverError(
          'invalid-payload',
          'Invalid resolved HLS input'
        )
      const resolved = parsed.data
      const requestPolicy: MediaRequestPolicy = {
        hostPermissions: [...(entry.manifest.hostPermissions ?? [])],
        ...(resolved.expiresAt !== undefined
          ? { expiresAt: resolved.expiresAt }
          : {}),
      }
      admitMediaRequest(resolved.baseUrl, requestPolicy)
      if (resolved.audio)
        admitMediaRequest(resolved.audio.baseUrl, requestPolicy)
      return { ...resolved, requestPolicy }
    }
    if (failed && options?.sourceKind === 'hls') {
      throw makeMdxpError(
        ErrorCodes.CapabilityNotSupported,
        'HLS source resolution failed. Check the host log for the resolver error.',
        { retryable: true }
      )
    }
    return null
  }
}

// Helper tương thích; production dùng một resolver chung cho mux và HLS.
export function makeResolveToHls(
  registry: Pick<PluginRegistry, 'entries'>,
  host: Pick<PluginHost, 'activate' | 'invokeCommand'>,
  getUserAgent?: () => string | undefined
): ResolveToHls {
  const resolve = makeResolvePluginMedia(
    {
      entries: () =>
        registry
          .entries()
          .filter((entry) => entry.manifest.permissions.includes('http')),
    },
    host,
    getUserAgent
  )
  return async (url, cookies, options) => {
    const result = await resolve(
      url,
      cookies,
      options
        ? {
            sourceKind: options.sourceKind,
            sourceId: options.sourceId,
            exactHeight: options.height,
          }
        : undefined
    )
    return result?.kind === 'hls' ? result : null
  }
}

export interface PluginMediaPreview {
  supports(url: string, proxy?: string): boolean
  inspect(
    url: string,
    proxy: string | undefined,
    signal: AbortSignal,
    onCover?: (url: string, proxy?: string) => void
  ): Promise<MediaCatalog>
}

export function makePluginMediaPreview(
  registry: Pick<PluginRegistry, 'entries'>,
  host: Pick<PluginHost, 'activate' | 'invokeCommand'>,
  getUserAgent?: () => string | undefined
): PluginMediaPreview {
  const candidates = (url: string, proxy?: string) =>
    proxy?.trim()
      ? []
      : registry
          .entries()
          .filter(
            (entry) =>
              entry.enabled &&
              entry.manifest.categories?.includes('site-resolver') &&
              entry.manifest.permissions.includes('http') &&
              ['preview', 'resolve'].every((name) =>
                entry.manifest.contributes.commands?.some(
                  (command) =>
                    command.public === true &&
                    command.id === `${entry.manifest.id}.${name}`
                )
              ) &&
              urlMatchesHostPermissions(entry.manifest.hostPermissions, url)
          )
          .sort((a, b) => {
            if (a.origin !== b.origin) return a.origin === 'builtin' ? -1 : 1
            return a.manifest.id.localeCompare(b.manifest.id)
          })
  return {
    supports: (url, proxy) => candidates(url, proxy).length > 0,
    async inspect(url, proxy, signal, onCover) {
      signal.throwIfAborted()
      for (const entry of candidates(url, proxy)) {
        try {
          const schema = entry.manifest.contributes.commands?.find(
            (command) => command.id === `${entry.manifest.id}.preview`
          )?.argsSchema
          const acceptsUserAgent =
            schema &&
            typeof schema === 'object' &&
            'properties' in schema &&
            schema.properties &&
            typeof schema.properties === 'object' &&
            Object.hasOwn(schema.properties, 'userAgent')
          const userAgent = acceptsUserAgent ? getUserAgent?.() : undefined
          await host.activate(entry.manifest.id)
          signal.throwIfAborted()
          const value = await host.invokeCommand(
            entry.manifest.id,
            `${entry.manifest.id}.preview`,
            { url, ...(userAgent ? { userAgent } : {}) }
          )
          signal.throwIfAborted()
          if (value === null) continue
          const current = registry
            .entries()
            .find((candidate) => candidate.manifest.id === entry.manifest.id)
          if (!current?.enabled || current.manifest !== entry.manifest)
            throw new Error('Plugin preview policy changed')
          const { thumbnailUrl, ...catalog } =
            pluginMediaPreviewResultSchema.parse(value)
          if (thumbnailUrl) {
            admitMediaRequest(thumbnailUrl, {
              hostPermissions: entry.manifest.hostPermissions ?? [],
            })
            onCover?.(thumbnailUrl)
          }
          return catalog
        } catch (error) {
          signal.throwIfAborted()
          log.warn(
            {
              pluginId: entry.manifest.id,
              reason: resolverFailureReason(error),
            },
            'Plugin media preview failed'
          )
          throw new Error('Plugin media preview unavailable')
        }
      }
      throw new Error('Plugin media preview unavailable')
    },
  }
}
