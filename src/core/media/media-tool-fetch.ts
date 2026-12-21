import { decideAria2ProxyRoute } from '@core/proxy/aria2-proxy-routing'
import { ProxyDispatchers } from '@core/proxy/proxy-dispatchers'
import { proxyToUrl } from '@core/proxy/serializers'
import type { ProxySettings } from '@shared/types/settings'
import { fetch as undiciFetch } from 'undici'

/** All hops of one install share the saved application-update proxy and its credentials. */
export async function withMediaToolFetch<T>(
  settings: ProxySettings,
  operation: (fetcher: typeof fetch) => Promise<T>
): Promise<T> {
  const useProxy = settings.enabled && settings.scopes.updateApp
  const bypass = settings.bypass.map((entry) =>
    entry.trim().toLowerCase().replace(/^\*\./, '.')
  )
  const bypassAll = bypass.includes('*')
  const noProxy = bypass.join(',')
  const endpoint = useProxy ? new URL(proxyToUrl(settings)) : null
  if (endpoint && settings.password && !settings.user) {
    endpoint.password = encodeURIComponent(settings.password)
  }
  const dispatchers = new ProxyDispatchers()
  try {
    return await operation(async (input, init) => {
      if (
        !(typeof input === 'string' || input instanceof URL) ||
        init?.redirect !== 'manual' ||
        init.credentials !== 'omit' ||
        (init.method && init.method !== 'GET') ||
        init.body ||
        init.headers
      ) {
        throw new TypeError('Unsupported media tool release request')
      }
      const target = new URL(input)
      const route =
        endpoint && !bypassAll
          ? decideAria2ProxyRoute(target, noProxy)
          : 'direct'
      if (route === 'unsupported')
        throw new TypeError('Unsupported media tool proxy route')
      const dispatcher =
        route === 'proxy' && endpoint
          ? dispatchers.forProxy(endpoint, target)
          : dispatchers.direct
      const response = await undiciFetch(target, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: init.signal,
        dispatcher,
      })
      // The release downloader validates each redirect and reads a size-bounded body.
      return new Response(response.body as ReadableStream<Uint8Array> | null, {
        status: response.status,
        headers: Object.fromEntries(response.headers),
      })
    })
  } finally {
    await dispatchers.destroy()
  }
}
