// @vitest-environment node
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createSocksServer } from 'node:net'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { proxySettingsSchema } from '@shared/schemas/proxy-settings'
import type { ProxySettings } from '@shared/types/settings'
import { TEST_TLS_CERT, TEST_TLS_KEY } from '@test-utils/plugin-test-tls'
import { createProxyTestNetwork } from '@test-utils/proxy-test-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginHttpClient } from './plugin-http-client'

const { listen, proxy, authenticatedSocksProxy, sockets, close } =
  createProxyTestNetwork()
const clients: PluginHttpClient[] = []
const originalCAs = getCACertificates()

function client(settings: ProxySettings) {
  const instance = new PluginHttpClient(() => settings)
  clients.push(instance)
  return instance
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(clients.splice(0).map((value) => value.close()))
  await close()
  setDefaultCACertificates(originalCAs)
  vi.unstubAllEnvs()
})

describe('plugin HTTP routing', () => {
  it('uses only the plugins scope, authenticates, and follows CDN redirects through the proxy', async () => {
    const fixture = await proxy()
    fixture.settings.user = 'test user'
    fixture.settings.password = 'p@ss:word'
    const result = await client(fixture.settings).fetch(
      'http://plugins.invalid/redirect'
    )
    expect(await result.text()).toBe('proxied')
    expect(fixture.requests).toEqual([
      'http://plugins.invalid/redirect',
      'http://cdn.invalid/package',
    ])
    expect(fixture.credentials).toEqual(
      Array(2).fill(
        `Basic ${Buffer.from('test user:p@ss:word').toString('base64')}`
      )
    )
  })

  it.each([false, true])(
    'tunnels HTTPS and preserves conditional headers (secure proxy: %s)',
    async (secure) => {
      setDefaultCACertificates([...originalCAs, TEST_TLS_CERT])
      const origin = await listen(
        createHttpsServer(
          { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
          (req, res) => {
            expect(req.headers['proxy-authorization']).toBeUndefined()
            res
              .writeHead(req.headers['if-none-match'] ? 304 : 200, {
                etag: 'registry-v2',
              })
              .end('registry')
          }
        )
      )
      const fixture = await proxy(secure)
      const http = client(fixture.settings)
      const url = `https://127.0.0.1:${origin}/registry`
      const response = await http.fetch(url)
      expect(await response.text()).toBe('registry')
      expect(response.headers.get('etag')).toBe('registry-v2')
      const cached = await http.fetch(url, {
        headers: { 'if-none-match': 'registry-v2' },
      })
      expect(cached.status).toBe(304)
      expect(fixture.requests).toEqual([
        `127.0.0.1:${origin}`,
        `127.0.0.1:${origin}`,
      ])
    }
  )

  it.each(['download', 'updateApp', 'updateTrackers'] as const)(
    'does not use the proxy when only %s is enabled, even with environment proxies',
    async (scope) => {
      const origin = await listen(
        createServer((_req, res) => res.end('direct'))
      )
      const fixture = await proxy()
      fixture.settings.scopes.plugins = false
      fixture.settings.scopes[scope] = true
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${fixture.port}`)
      vi.stubEnv('NODE_USE_ENV_PROXY', '1')
      const response = await client(fixture.settings).fetch(
        `http://127.0.0.1:${origin}/`
      )
      expect(await response.text()).toBe('direct')
      expect(fixture.requests).toEqual([])
    }
  )

  it('re-evaluates bypass for redirects and never sends proxy credentials to the origin', async () => {
    const origin = await listen(
      createServer((req, res) => {
        expect(req.headers['proxy-authorization']).toBeUndefined()
        res.writeHead(302, { location: 'http://cdn.invalid/package' }).end()
      })
    )
    const fixture = await proxy()
    fixture.settings.bypass = ['127.0.0.1']
    const response = await client(fixture.settings).fetch(
      `http://127.0.0.1:${origin}/`
    )
    expect(await response.text()).toBe('proxied')
    expect(fixture.requests).toEqual(['http://cdn.invalid/package'])
  })

  it('uses updated settings for the next request without affecting an active response', async () => {
    let end!: () => void
    const origin = await listen(
      createServer((_req, res) => {
        res.write('first')
        end = () => res.end('-finished')
      })
    )
    const fixture = await proxy()
    const http = client(fixture.settings)
    fixture.settings.enabled = false
    const active = await http.fetch(`http://127.0.0.1:${origin}/`)
    fixture.settings.enabled = true
    expect(
      await (await http.fetch('http://plugins.invalid/package')).text()
    ).toBe('proxied')
    end()
    expect(await active.text()).toBe('first-finished')
  })

  it('uses an owned authenticated SOCKS5 connection when only plugins are enabled', async () => {
    const origin = await listen(
      createServer((_req, res) => res.end('socks-download'))
    )
    const { port, credentials } = await authenticatedSocksProxy()
    const http = client(
      proxySettingsSchema.parse({
        enabled: true,
        protocol: 'socks5',
        host: '127.0.0.1',
        port,
        user: 'socks-user',
        password: 'p@ss word',
        scopes: { plugins: true },
      })
    )
    expect(await (await http.fetch(`http://127.0.0.1:${origin}/`)).text()).toBe(
      'socks-download'
    )
    expect(credentials).toEqual([['socks-user', 'p@ss word']])
  })

  it('cancels a stalled SOCKS5 handshake and closes the connection', async () => {
    const port = await listen(createSocksServer(() => undefined))
    const http = client(
      proxySettingsSchema.parse({
        enabled: true,
        protocol: 'socks5',
        host: '127.0.0.1',
        port,
        scopes: { plugins: true },
      })
    )
    const abort = new AbortController()
    const pending = expect(
      http.fetch('http://plugins.invalid/', { signal: abort.signal })
    ).rejects.toMatchObject({ failure: { reason: 'cancelled' } })
    await vi.waitFor(() => expect(sockets.size).toBeGreaterThan(0))
    abort.abort()
    await pending
    await http.close()
    await vi.waitFor(() => expect(sockets.size).toBe(0))
  })

  it('reports rejected SOCKS5 authentication', async () => {
    const port = await listen(
      createSocksServer((socket) => {
        socket.once('data', () => socket.write(Buffer.from([5, 255])))
      })
    )
    const http = client(
      proxySettingsSchema.parse({
        enabled: true,
        protocol: 'socks5',
        host: '127.0.0.1',
        port,
        scopes: { plugins: true },
      })
    )
    await expect(http.fetch('http://plugins.invalid/')).rejects.toMatchObject({
      failure: { reason: 'proxyAuth', route: 'proxy' },
    })
  })

  it('reports an unavailable proxy without falling back or leaking credentials', async () => {
    const fixture = await proxy()
    await close()
    fixture.settings.user = 'private-user'
    fixture.settings.password = 'private-password'
    await expect(
      client(fixture.settings).fetch(
        'http://plugins.invalid/package?token=secret'
      )
    ).rejects.toMatchObject({
      failure: {
        route: 'proxy',
        reason: 'proxyConnect',
        targetHost: 'plugins.invalid',
        proxyEndpoint: `127.0.0.1:${fixture.port}`,
      },
    })
    try {
      await client(fixture.settings).fetch(
        'http://plugins.invalid/?token=secret'
      )
    } catch (error) {
      expect(JSON.stringify(error)).not.toMatch(
        /private-user|private-password|token=secret/
      )
    }
  })

  it('reports authentication and HTTP status failures', async () => {
    const port = await listen(
      createServer((_req, res) => res.writeHead(407).end())
    )
    const settings = proxySettingsSchema.parse({
      enabled: true,
      host: '127.0.0.1',
      port,
      scopes: { plugins: true },
    })
    await expect(
      client(settings).fetch('http://plugins.invalid/')
    ).rejects.toMatchObject({ failure: { reason: 'proxyAuth' } })
    const origin = await listen(
      createServer((_req, res) => res.writeHead(503).end())
    )
    settings.enabled = false
    await expect(
      client(settings).fetch(`http://127.0.0.1:${origin}/`)
    ).rejects.toMatchObject({ failure: { reason: 'http', status: 503 } })
  })

  it('does not follow a security-policy redirect', async () => {
    const fixture = await proxy()
    await expect(
      client(fixture.settings).fetch('http://plugins.invalid/redirect', {
        redirect: 'error',
      })
    ).rejects.toMatchObject({ failure: { reason: 'network' } })
    expect(fixture.requests).toHaveLength(1)
  })

  it('aborts stalled headers and body reads and drains them on shutdown', async () => {
    const origin = await listen(
      createServer((req, res) => {
        if (req.url === '/body') res.write('partial')
      })
    )
    const http = client(proxySettingsSchema.parse({}))
    const response = await http.fetch(`http://127.0.0.1:${origin}/body`)
    const body = expect(response.text()).rejects.toMatchObject({
      failure: { reason: 'cancelled' },
    })
    const header = expect(
      http.fetch(`http://127.0.0.1:${origin}/headers`)
    ).rejects.toMatchObject({ failure: { reason: 'cancelled' } })
    await http.close()
    await Promise.all([body, header])
  })

  it('retains the deadline until a slow response body ends', async () => {
    const origin = await listen(
      createServer((_req, res) => res.write('partial'))
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const response = await client(proxySettingsSchema.parse({})).fetch(
      `http://127.0.0.1:${origin}/`
    )
    const pending = expect(response.text()).rejects.toMatchObject({
      failure: { reason: 'timeout' },
    })
    await vi.advanceTimersByTimeAsync(60_000)
    await pending
  })
})
