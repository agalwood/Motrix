import { describe, expect, it, vi } from 'vitest'
import { makeResolveMedia } from './page-resolver'

const page = 'https://example.test/episode'
const hls = {
  kind: 'hls',
  playlist: '#EXTM3U\n#EXT-X-ENDLIST',
  baseUrl: 'https://example.test/video.m3u8',
}
const mux = {
  kind: 'mux',
  video: { url: 'https://example.test/video.mp4' },
  audio: { url: 'https://example.test/audio.m4a' },
}

function fixture(results: unknown[], properties: Record<string, unknown> = {}) {
  const entries = results.map((_, index) => ({
    enabled: true,
    origin: index === 0 ? 'builtin' : 'community',
    manifest: {
      id: `example.resolver${index}`,
      categories: ['site-resolver'],
      permissions: ['http'],
      hostPermissions: ['https://example.test/*'],
      contributes: {
        commands: [
          {
            id: `example.resolver${index}.resolve`,
            public: true,
            argsSchema: {
              type: 'object',
              properties: { url: { type: 'string' }, ...properties },
            },
          },
        ],
      },
    },
  }))
  const host = {
    activate: vi.fn(),
    invokeCommand: vi.fn(
      async (
        id: string,
        _command: string,
        _args: unknown,
        _options?: unknown
      ) => results[Number(id.at(-1))]
    ),
  }
  const fallback = vi.fn(async () => null)
  const resolve = makeResolveMedia(
    { entries: () => [...entries].reverse() } as never,
    host as never,
    fallback
  )
  return { resolve, host, fallback }
}

describe('shared plugin media resolution', () => {
  it.each([
    [mux, hls, 'mux'],
    [hls, mux, 'hls'],
  ])(
    'returns the first builtin result without a second resolver pass',
    async (first, second, kind) => {
      const { resolve, host, fallback } = fixture([first, second])
      await expect(resolve(page)).resolves.toMatchObject({ kind })
      expect(host.invokeCommand).toHaveBeenCalledExactlyOnceWith(
        'example.resolver0',
        'example.resolver0.resolve',
        { url: page },
        { timeoutMs: 35_000 }
      )
      expect(fallback).not.toHaveBeenCalled()
    }
  )

  it('tries a declining plugin once before the next plugin on an unknown site without preview', async () => {
    const { resolve, host } = fixture([null, hls])
    await expect(resolve(page)).resolves.toMatchObject({ kind: 'hls' })
    expect(host.invokeCommand.mock.calls.map(([id]) => id)).toEqual([
      'example.resolver0',
      'example.resolver1',
    ])
  })

  it('declines malformed mux output before trying the next resolver', async () => {
    const { resolve, host } = fixture([
      { kind: 'mux', video: null, audio: {} },
      hls,
    ])
    await expect(resolve(page)).resolves.toMatchObject({ kind: 'hls' })
    expect(host.invokeCommand).toHaveBeenCalledTimes(2)
  })

  it('forwards a named source using only the resolve command contract', async () => {
    const { resolve, host } = fixture([hls], { sourceId: { type: 'string' } })
    await expect(
      resolve(page, undefined, { sourceId: 'dubbed' })
    ).resolves.toMatchObject({ kind: 'hls' })
    expect(host.invokeCommand.mock.calls[0]?.[2]).toEqual({
      url: page,
      sourceId: 'dubbed',
    })
  })

  it('forwards a supported height without requiring a preview command', async () => {
    const { resolve, host, fallback } = fixture([hls], {
      height: { type: 'number' },
    })
    await expect(
      resolve(page, undefined, { exactHeight: 1080, forcePageExtraction: true })
    ).resolves.toMatchObject({ kind: 'hls' })
    expect(host.invokeCommand.mock.calls[0]?.[2]).toEqual({
      url: page,
      height: 1080,
    })
    expect(fallback).not.toHaveBeenCalled()
  })

  it('rejects an unavailable explicit source instead of changing the source', async () => {
    const { resolve, host, fallback } = fixture([hls])
    await expect(
      resolve(page, undefined, { sourceId: 'dubbed' })
    ).resolves.toMatchObject({ kind: 'unavailable' })
    expect(host.invokeCommand).not.toHaveBeenCalled()
    expect(fallback).not.toHaveBeenCalled()
  })

  it.each([
    { forcePageExtraction: true },
    { taskProxy: 'http://proxy.test/' },
    { qualityHint: { height: 720 } },
  ])('preserves explicit yt-dlp routing %j', async (options) => {
    const { resolve, host, fallback } = fixture([hls])
    const url = 'https://www.youtube.com/watch?v=fixture'
    await resolve(url, undefined, options)
    expect(host.invokeCommand).not.toHaveBeenCalled()
    expect(fallback).toHaveBeenCalledExactlyOnceWith(url, undefined, options)
  })

  it('resolves a captured manifest without using yt-dlp', async () => {
    const { resolve, host, fallback } = fixture([hls])
    await expect(
      resolve('https://example.test/video.m3u8', undefined, {
        sourceKind: 'hls',
      })
    ).resolves.toMatchObject({ kind: 'hls' })
    expect(host.invokeCommand).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })

  it.each([
    'https://example.test/video.m3u8?session=fixture',
    'https://example.test/video.M3U8',
    'https://example.test/video%2Em3u8',
  ])(
    'resolves a pasted HLS manifest once through its plugin: %s',
    async (url) => {
      const { resolve, host, fallback } = fixture([hls])
      await expect(resolve(url)).resolves.toMatchObject({ kind: 'hls' })
      expect(host.invokeCommand).toHaveBeenCalledOnce()
      expect(fallback).not.toHaveBeenCalled()
    }
  )

  it.each([
    'https://example.test/video.mp4',
    'https://example.test/archive.zip?next=video.m3u8',
  ])(
    'keeps ordinary direct files outside plugin resolution: %s',
    async (url) => {
      const { resolve, host, fallback } = fixture([hls])
      await expect(resolve(url)).resolves.toBeNull()
      expect(host.invokeCommand).not.toHaveBeenCalled()
      expect(fallback).not.toHaveBeenCalled()
    }
  )

  it('keeps an unclaimed pasted HLS manifest outside yt-dlp', async () => {
    const { resolve, host, fallback } = fixture([null])
    await expect(resolve('https://example.test/video.m3u8')).resolves.toBeNull()
    expect(host.invokeCommand).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })
})
