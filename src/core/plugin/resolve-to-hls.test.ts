import { ErrorCodes } from '@motrix/mdxp'
import type { PluginManifest } from '@shared/types/plugin'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makePluginMediaPreview, makeResolveToHls } from './resolve-to-hls'

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@core/logger', () => ({ getLogger: () => ({ warn }) }))

function fixture(overrides: Partial<PluginManifest> = {}) {
  const manifest: PluginManifest = {
    manifestVersion: 1,
    id: 'example.hls',
    name: 'HLS',
    description: 'Test',
    version: '1.0.0',
    engines: { motrix: '>=2.4.8' },
    main: 'index.js',
    categories: ['site-resolver'],
    activationEvents: [],
    permissions: ['http'],
    hostPermissions: ['https://example.test/*'],
    contributes: {
      commands: [{ id: 'example.hls.resolve', title: 'Resolve', public: true }],
    },
    ...overrides,
  }
  const entry = { manifest, enabled: true, origin: 'community' as const }
  const invokeCommand = vi.fn().mockResolvedValue({
    kind: 'hls',
    playlist: '#EXTM3U\n#EXT-X-ENDLIST',
    baseUrl: 'https://example.test/playlist',
    requestPolicy: { hostPermissions: ['<all_urls>'] },
  })
  const host = { activate: vi.fn().mockResolvedValue(undefined), invokeCommand }
  const resolve = makeResolveToHls({ entries: () => [entry] }, host)
  return { resolve, host, entry }
}

describe('plugin HLS resolver', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    'The source website returned HTTP 403.',
    'The captured session could not be opened. Match the Motrix User-Agent to the browser and capture a new resource.',
    'Streamfree resolution timed out.',
  ])('logs the original resolver failure: %s', async (reason) => {
    const { resolve, host } = fixture()
    host.invokeCommand.mockRejectedValue(new Error(reason))
    await expect(
      resolve('https://example.test/list.m3u8', undefined, {
        sourceKind: 'hls',
      })
    ).rejects.toMatchObject({
      code: ErrorCodes.CapabilityNotSupported,
      message:
        'HLS source resolution failed. Check the host log for the resolver error.',
      data: { retryable: true },
    })
    expect(warn).toHaveBeenCalledWith(
      { pluginId: 'example.hls', reason },
      'HLS resolver failed'
    )
  })

  it('keeps credentials, signed URLs and exception metadata out of diagnostics', async () => {
    const { resolve, host } = fixture()
    const error = Object.assign(
      new Error(
        'HTTP 403 https://user:pass@example.test/private-path?cnonce=url-nonce#fragment\n' +
          'Cookie: sid=cookie-value; other=other-cookie\n' +
          'Authorization: Basic basic-value\n' +
          'Bearer bearer-value snonce=nonce-value hash=hash-value session="session value"\n' +
          '{"cnonce":"json-nonce"}'
      ),
      { payload: 'payload-value', stack: 'stack-value' }
    )
    host.invokeCommand.mockRejectedValue(error)
    await expect(
      resolve(
        'https://example.test/list.m3u8?secret=request-value',
        'sid=input-cookie',
        {
          sourceKind: 'hls',
        }
      )
    ).rejects.toMatchObject({ code: ErrorCodes.CapabilityNotSupported })
    const diagnostic = JSON.stringify(warn.mock.calls)
    expect(diagnostic).toContain('HTTP 403')
    for (const secret of [
      'user:pass',
      'private-path',
      'url-nonce',
      'fragment',
      'cookie-value',
      'other-cookie',
      'basic-value',
      'bearer-value',
      'nonce-value',
      'hash-value',
      'session value',
      'json-nonce',
      'payload-value',
      'stack-value',
      'request-value',
      'input-cookie',
    ])
      expect(diagnostic).not.toContain(secret)
  })

  it('logs activation failures and still declines direct resolution', async () => {
    const { resolve, host } = fixture()
    host.activate.mockRejectedValue(
      new Error('plugin.runtime.admission_closed')
    )
    await expect(resolve('https://example.test/episode')).resolves.toBeNull()
    expect(host.invokeCommand).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(
      { pluginId: 'example.hls', reason: 'plugin.runtime.admission_closed' },
      'HLS resolver failed'
    )
  })

  it.each(['plain resolver error', { message: 'untrusted object payload' }])(
    'handles non-Error failures without serializing arbitrary objects',
    async (error) => {
      const { resolve, host } = fixture()
      host.invokeCommand.mockRejectedValue(error)
      await expect(resolve('https://example.test/episode')).resolves.toBeNull()
      expect(warn.mock.calls[0]?.[0].reason).toBe(
        typeof error === 'string' ? error : 'Resolver threw a non-Error value'
      )
    }
  )

  it('bounds the diagnostic message length', async () => {
    const { resolve, host } = fixture()
    host.invokeCommand.mockRejectedValue(new Error('x'.repeat(20_000)))
    await resolve('https://example.test/episode')
    expect(warn.mock.calls[0]?.[0].reason.length).toBeLessThanOrEqual(2048)
  })

  it('reads the configured User-Agent for each command and preserves cookies', async () => {
    const { host, entry } = fixture({
      contributes: {
        commands: [
          {
            id: 'example.hls.resolve',
            title: 'Resolve',
            public: true,
            argsSchema: {
              type: 'object',
              properties: {
                url: { type: 'string' },
                userAgent: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        ],
      },
    })
    let userAgent = 'Browser/1'
    const resolve = makeResolveToHls(
      { entries: () => [entry] },
      host,
      () => userAgent
    )
    await resolve('https://example.test/manifest.m3u8', 'session=value')
    expect(host.invokeCommand).toHaveBeenLastCalledWith(
      'example.hls',
      'example.hls.resolve',
      {
        url: 'https://example.test/manifest.m3u8',
        cookies: 'session=value',
        userAgent: 'Browser/1',
      },
      { timeoutMs: 35_000 }
    )
    userAgent = 'Browser/2'
    await resolve('https://example.test/manifest.m3u8')
    expect(host.invokeCommand.mock.calls.at(-1)?.[2]).toEqual({
      url: 'https://example.test/manifest.m3u8',
      userAgent: 'Browser/2',
    })
  })

  it('does not add User-Agent to a strict legacy url-only command', async () => {
    const { host, entry } = fixture({
      contributes: {
        commands: [
          {
            id: 'example.hls.resolve',
            title: 'Resolve',
            public: true,
            argsSchema: {
              type: 'object',
              properties: { url: { type: 'string' } },
              required: ['url'],
              additionalProperties: false,
            },
          },
        ],
      },
    })
    const getUserAgent = vi.fn(() => 'Browser/1')
    const resolve = makeResolveToHls(
      { entries: () => [entry] },
      host,
      getUserAgent
    )
    await expect(
      resolve('https://example.test/episode')
    ).resolves.toMatchObject({ kind: 'hls' })
    expect(host.invokeCommand).toHaveBeenLastCalledWith(
      'example.hls',
      'example.hls.resolve',
      { url: 'https://example.test/episode' },
      { timeoutMs: 35_000 }
    )
    expect(getUserAgent).not.toHaveBeenCalled()
  })

  it('rejects failed captured HLS resolution without leaking the URL, while direct failures still decline', async () => {
    const { resolve, host } = fixture()
    host.invokeCommand.mockRejectedValue(
      new Error('https://example.test/manifest.m3u8?secret=private')
    )
    await expect(
      resolve('https://example.test/manifest.m3u8', undefined, {
        sourceKind: 'hls',
      })
    ).rejects.toMatchObject({
      code: ErrorCodes.CapabilityNotSupported,
      data: { retryable: true },
    })
    await expect(resolve('https://example.test/episode')).resolves.toBeNull()
  })

  it('derives policy from the manifest rather than guest output and omits absent cookies', async () => {
    const { resolve, host } = fixture()
    const result = await resolve('https://example.test/episode')
    expect(result).toMatchObject({
      kind: 'hls',
      container: 'mp4',
      requestPolicy: { hostPermissions: ['https://example.test/*'] },
    })
    expect(host.invokeCommand).toHaveBeenCalledWith(
      'example.hls',
      'example.hls.resolve',
      { url: 'https://example.test/episode' },
      { timeoutMs: 35_000 }
    )
  })

  it.each([
    { permissions: [] },
    { hostPermissions: [] },
    { categories: ['post-action'] },
    {
      contributes: {
        commands: [
          { id: 'example.hls.resolve', title: 'Resolve', public: false },
        ],
      },
    },
  ])('does not invoke an ineligible plugin: %j', async (overrides) => {
    const { resolve, host } = fixture(overrides)
    expect(await resolve('https://example.test/episode')).toBeNull()
    expect(host.invokeCommand).not.toHaveBeenCalled()
  })

  it('skips disabled plugins and keeps null or mux results available to the existing route', async () => {
    const { resolve, host, entry } = fixture()
    entry.enabled = false
    expect(await resolve('https://example.test/episode')).toBeNull()
    expect(host.invokeCommand).not.toHaveBeenCalled()
    entry.enabled = true
    host.invokeCommand
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ kind: 'mux' })
    expect(await resolve('https://example.test/episode')).toBeNull()
    expect(await resolve('https://example.test/episode')).toBeNull()
  })

  it.each([
    { baseUrl: 'https://outside.test/list' },
    { baseUrl: 'file:///playlist.m3u8' },
    { expiresAt: 1 },
    { headers: { Referer: 'safe\r\nInjected: value' } },
    { playlist: '' },
  ])(
    'rejects recognized invalid input instead of downloading the source page: %j',
    async (patch) => {
      const { resolve, host } = fixture()
      host.invokeCommand.mockResolvedValue({
        kind: 'hls',
        playlist: '#EXTM3U\n#EXT-X-ENDLIST',
        baseUrl: 'https://example.test/list',
        ...patch,
      })
      await expect(resolve('https://example.test/episode')).rejects.toThrow()
    }
  )

  it('rejects an HLS result if the plugin is disabled during resolution', async () => {
    const { resolve, host, entry } = fixture()
    host.invokeCommand.mockImplementationOnce(async () => {
      entry.enabled = false
      return {
        kind: 'hls',
        playlist: '#EXTM3U\n#EXT-X-ENDLIST',
        baseUrl: 'https://example.test/list',
      }
    })
    await expect(resolve('https://example.test/episode')).rejects.toThrow(
      'policy changed'
    )
  })

  it('tries plugins deterministically and forwards only supplied cookies', async () => {
    const { host, entry } = fixture()
    const builtin = {
      ...entry,
      origin: 'builtin' as const,
      manifest: {
        ...entry.manifest,
        id: 'example.builtin',
        contributes: {
          commands: [
            { id: 'example.builtin.resolve', title: 'Resolve', public: true },
          ],
        },
      },
    }
    const resolve = makeResolveToHls({ entries: () => [entry, builtin] }, host)
    host.invokeCommand.mockResolvedValueOnce(null)
    await resolve('https://example.test/episode', 'session=test')
    expect(host.invokeCommand.mock.calls.map((call) => call[0])).toEqual([
      'example.builtin',
      'example.hls',
    ])
    expect(host.invokeCommand.mock.calls[0]?.[2]).toEqual({
      url: 'https://example.test/episode',
      cookies: 'session=test',
    })
  })
})

describe('plugin New Task preview', () => {
  beforeEach(() => vi.clearAllMocks())

  const catalog = {
    title: 'Episode 202',
    thumbnailUrl: 'https://example.test/cover.jpg',
    heights: [1080, 2160],
    defaultHeight: 1080,
    subtitles: [],
  }
  function previewFixture() {
    const f = fixture({
      contributes: {
        commands: ['preview', 'resolve'].map((name) => ({
          id: `example.hls.${name}`,
          title: name,
          public: true,
          argsSchema: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              userAgent: { type: 'string' },
              height: { type: 'number' },
              sourceId: { type: 'string' },
            },
          },
        })),
      },
    })
    f.host.invokeCommand.mockResolvedValue(catalog)
    const preview = makePluginMediaPreview(
      { entries: () => [f.entry] },
      f.host,
      () => 'Browser/1'
    )
    return { ...f, preview }
  }

  it('discovers eligible plugins without executing them and inspects with the declared User-Agent', async () => {
    const { preview, host } = previewFixture()
    expect(preview.supports('https://example.test/episode')).toBe(true)
    expect(preview.supports('https://outside.test/episode')).toBe(false)
    expect(
      preview.supports('https://example.test/episode', 'http://proxy.test')
    ).toBe(false)
    expect(host.activate).not.toHaveBeenCalled()
    const cover = vi.fn()
    await expect(
      preview.inspect(
        'https://example.test/episode',
        undefined,
        new AbortController().signal,
        cover
      )
    ).resolves.toEqual({
      title: catalog.title,
      heights: catalog.heights,
      defaultHeight: 1080,
      subtitles: [],
    })
    expect(host.invokeCommand).toHaveBeenCalledExactlyOnceWith(
      'example.hls',
      'example.hls.preview',
      {
        url: 'https://example.test/episode',
        userAgent: 'Browser/1',
      }
    )
    expect(cover).toHaveBeenCalledWith(catalog.thumbnailUrl)
  })

  it('does not expose a disabled or private preview command', () => {
    const { entry, preview } = previewFixture()
    entry.enabled = false
    expect(preview.supports('https://example.test/episode')).toBe(false)
    entry.enabled = true
    entry.manifest.contributes.commands![0].public = false
    expect(preview.supports('https://example.test/episode')).toBe(false)
  })

  it.each([
    { thumbnailUrl: 'https://outside.test/cover.jpg' },
    { thumbnailUrl: 'file:///private/image.png' },
    { defaultHeight: 720 },
    { heights: [0] },
    { title: '' },
  ])('rejects an invalid or out-of-policy preview: %j', async (patch) => {
    const { preview, host } = previewFixture()
    host.invokeCommand.mockResolvedValue({ ...catalog, ...patch })
    const cover = vi.fn()
    await expect(
      preview.inspect(
        'https://example.test/episode',
        undefined,
        new AbortController().signal,
        cover
      )
    ).rejects.toThrow('unavailable')
    expect(cover).not.toHaveBeenCalled()
  })

  it('does not publish stale metadata after cancellation or a plugin policy change', async () => {
    const { preview, host, entry } = previewFixture()
    const controller = new AbortController()
    const cover = vi.fn()
    host.invokeCommand.mockImplementationOnce(async () => {
      controller.abort()
      return catalog
    })
    await expect(
      preview.inspect(
        'https://example.test/episode',
        undefined,
        controller.signal,
        cover
      )
    ).rejects.toThrow()
    host.invokeCommand.mockImplementationOnce(async () => {
      entry.enabled = false
      return catalog
    })
    await expect(
      preview.inspect(
        'https://example.test/episode',
        undefined,
        new AbortController().signal,
        cover
      )
    ).rejects.toThrow('unavailable')
    expect(cover).not.toHaveBeenCalled()
  })

  it('passes selected height only to a resolver that declares it', async () => {
    const { host, resolve } = previewFixture()
    host.invokeCommand.mockResolvedValue({
      kind: 'hls',
      playlist: '#EXTM3U\n#EXT-X-ENDLIST',
      baseUrl: 'https://example.test/list',
    })
    await resolve('https://example.test/episode', undefined, {
      sourceKind: 'hls',
      height: 2160,
    })
    expect(host.invokeCommand).toHaveBeenLastCalledWith(
      'example.hls',
      'example.hls.resolve',
      {
        url: 'https://example.test/episode',
        height: 2160,
      },
      { timeoutMs: 35_000 }
    )
    const legacy = fixture()
    await expect(
      legacy.resolve('https://example.test/episode', undefined, {
        height: 2160,
      })
    ).resolves.toBeNull()
    expect(legacy.host.invokeCommand).not.toHaveBeenCalled()
  })

  it('preserves source identities sharing a height and sends only the chosen source ID', async () => {
    const { preview, host, resolve } = previewFixture()
    const sources = [
      { id: 'first', label: 'First source', height: 1080 },
      { id: 'second', label: 'Second source', height: 1080 },
    ]
    host.invokeCommand.mockResolvedValue({
      ...catalog,
      sources,
      defaultSourceId: 'first',
    })
    const result = await preview.inspect(
      'https://example.test/episode',
      undefined,
      new AbortController().signal
    )
    expect(result.sources).toEqual(sources)
    expect(result.defaultSourceId).toBe('first')
    host.invokeCommand.mockResolvedValue({
      kind: 'hls',
      playlist: '#EXTM3U\n#EXT-X-ENDLIST',
      baseUrl: 'https://example.test/list',
    })
    await resolve('https://example.test/episode', undefined, {
      sourceKind: 'hls',
      sourceId: 'second',
    })
    expect(host.invokeCommand).toHaveBeenLastCalledWith(
      'example.hls',
      'example.hls.resolve',
      { url: 'https://example.test/episode', sourceId: 'second' },
      { timeoutMs: 35_000 }
    )
    const legacy = fixture()
    await expect(
      legacy.resolve('https://example.test/episode', undefined, {
        sourceId: 'second',
      })
    ).resolves.toBeNull()
    expect(legacy.host.invokeCommand).not.toHaveBeenCalled()
  })

  it.each([
    {
      sources: [
        { id: 'same', label: 'One' },
        { id: 'same', label: 'Two' },
      ],
    },
    { sources: [{ id: 'one', label: 'One' }], defaultSourceId: 'missing' },
    { sources: [{ id: '../bad', label: 'Bad' }] },
  ])('rejects malformed source catalogs: %j', async (patch) => {
    const { preview, host } = previewFixture()
    host.invokeCommand.mockResolvedValue({ ...catalog, ...patch })
    await expect(
      preview.inspect(
        'https://example.test/episode',
        undefined,
        new AbortController().signal
      )
    ).rejects.toThrow('unavailable')
  })
})
