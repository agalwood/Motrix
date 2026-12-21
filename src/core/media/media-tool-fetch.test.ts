// @vitest-environment node
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createTcpServer } from 'node:net'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { proxySettingsSchema } from '@shared/schemas/proxy-settings'
import { TEST_TLS_CERT, TEST_TLS_KEY } from '@test-utils/plugin-test-tls'
import { createProxyTestNetwork } from '@test-utils/proxy-test-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withMediaToolFetch } from './media-tool-fetch'

const network = createProxyTestNetwork()
const originalCAs = getCACertificates()
const releaseRequest = { redirect: 'manual', credentials: 'omit' } as const

afterEach(async () => {
  await network.close()
  setDefaultCACertificates(originalCAs)
  vi.unstubAllEnvs()
})

describe('media tool installation proxy', () => {
  it.each([
    ['http', 'agent'],
    ['https', 'agent'],
    ['socks5', 'agent'],
    ['http', ''],
    ['https', ''],
  ] as const)(
    'downloads an HTTPS asset through an authenticated %s proxy with user %j',
    async (protocol, user) => {
      setDefaultCACertificates([...originalCAs, TEST_TLS_CERT])
      const origin = await network.listen(
        createHttpsServer(
          { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
          (req, res) => {
            expect(req.headers['proxy-authorization']).toBeUndefined()
            res.end('verified asset')
          }
        )
      )
      const proxy =
        protocol === 'socks5'
          ? await network.authenticatedSocksProxy()
          : await network.proxy(protocol === 'https')
      const settings = proxySettingsSchema.parse({
        enabled: true,
        protocol,
        host: '127.0.0.1',
        port: proxy.port,
        user,
        password: 'p%40@ss word',
        scopes: { updateApp: true },
      })
      await expect(
        withMediaToolFetch(settings, async (fetcher) => {
          const response = await fetcher(
            `https://localhost:${origin}/asset`,
            releaseRequest
          )
          return response.text()
        })
      ).resolves.toBe('verified asset')
      expect(proxy.credentials).toEqual(
        protocol === 'socks5'
          ? [[user, 'p%40@ss word']]
          : [`Basic ${Buffer.from(`${user}:p%40@ss word`).toString('base64')}`]
      )
    }
  )

  it('routes each redirect hop by its hostname and keeps the origin status', async () => {
    const origin = await network.listen(
      createServer((_req, res) => res.writeHead(403).end())
    )
    const destination = `http://127.0.0.1:${origin}/asset`
    const fixture = await network.proxy(false, destination)
    fixture.settings.scopes.updateApp = true
    fixture.settings.bypass = ['127.0.0.0/8']
    await withMediaToolFetch(fixture.settings, async (fetcher) => {
      const redirected = await fetcher(
        'http://release.invalid/redirect',
        releaseRequest
      )
      expect(redirected.status).toBe(302)
      const next = redirected.headers.get('location')
      expect(next).toBe(destination)
      await redirected.body?.cancel()
      // A settings save applies to the next installation, including its redirects.
      fixture.settings.bypass = []
      const direct = await fetcher(
        new URL(next ?? '', 'http://release.invalid'),
        releaseRequest
      )
      expect(direct.status).toBe(403)
      await direct.body?.cancel()
    })
    const subsequent = await withMediaToolFetch(
      fixture.settings,
      async (fetcher) => (await fetcher(destination, releaseRequest)).text()
    )
    expect(subsequent).toBe('proxied')
    expect(fixture.requests).toEqual([
      'http://release.invalid/redirect',
      destination,
    ])
  })

  it.each(['disabled', 'download-only', 'wildcard bypass'])(
    'uses a direct connection for %s even with an environment proxy',
    async (mode) => {
      const fixture = await network.proxy()
      fixture.settings.enabled = mode !== 'disabled'
      fixture.settings.scopes.updateApp = mode !== 'download-only'
      fixture.settings.scopes.download = true
      fixture.settings.bypass = mode === 'wildcard bypass' ? ['*'] : []
      vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${fixture.port}`)
      vi.stubEnv('NODE_USE_ENV_PROXY', '1')
      const origin = await network.listen(
        createServer((_req, res) => res.end('direct'))
      )
      const content = await withMediaToolFetch(
        fixture.settings,
        async (fetcher) =>
          (await fetcher(`http://127.0.0.1:${origin}`, releaseRequest)).text()
      )
      expect(content).toBe('direct')
      expect(fixture.requests).toEqual([])
    }
  )

  it('fails the download on proxy authentication failure without contacting the origin', async () => {
    const handleOrigin = vi.fn((_req, res) => res.end('direct'))
    const origin = await network.listen(createServer(handleOrigin))
    const port = await network.listen(
      createServer((_req, res) => res.writeHead(407).end())
    )
    const settings = proxySettingsSchema.parse({
      enabled: true,
      host: '127.0.0.1',
      port,
      scopes: { updateApp: true },
    })
    await expect(
      withMediaToolFetch(settings, (fetcher) =>
        fetcher(`http://127.0.0.1:${origin}`, releaseRequest)
      )
    ).rejects.toMatchObject({
      cause: { message: expect.stringContaining('407') },
    })
    expect(handleOrigin).not.toHaveBeenCalled()
  })

  it('closes a pending SOCKS handshake when the installation is cancelled', async () => {
    const port = await network.listen(createTcpServer(() => {}))
    const settings = proxySettingsSchema.parse({
      enabled: true,
      protocol: 'socks5',
      host: '127.0.0.1',
      port,
      scopes: { updateApp: true },
    })
    const abort = new AbortController()
    const pending = expect(
      withMediaToolFetch(settings, async (fetcher) =>
        fetcher('https://release.invalid/asset', {
          ...releaseRequest,
          signal: abort.signal,
        })
      )
    ).rejects.toThrow()
    await vi.waitFor(() => expect(network.sockets.size).toBeGreaterThan(0))
    abort.abort()
    await pending
    await vi.waitFor(() => expect(network.sockets.size).toBe(0))
  })
})
