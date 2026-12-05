import { describe, expect, it, vi } from 'vitest'
import { makeResolveMedia } from './index'

// Build a fake registry entry shaped like PluginRegistry.entries() rows:
// { manifest, origin, enabled }. A site-resolver contributes to the mux seam
// only when it declares a PUBLIC command whose id is `${manifest.id}.resolve`
// (the resolve-command marker); pass `resolveCommand: false` to omit it.
function plugin(spec: {
  id: string
  hostPermissions?: string[]
  categories?: string[]
  enabled?: boolean
  origin?: 'builtin' | 'community'
  resolveCommand?: boolean
}) {
  const commands =
    spec.resolveCommand === false
      ? []
      : [
          {
            id: `${spec.id}.resolve`,
            title: 'resolve',
            public: true,
            argsSchema: {},
            resultSchema: {},
          },
        ]
  return {
    manifest: {
      id: spec.id,
      categories: spec.categories ?? ['site-resolver'],
      hostPermissions: spec.hostPermissions ?? [],
      contributes: { commands },
    },
    origin: spec.origin ?? 'community',
    enabled: spec.enabled ?? true,
  }
}

function fakeRegistry(...plugins: ReturnType<typeof plugin>[]) {
  return { entries: () => plugins } as any
}

const BILI = 'https://www.bilibili.com/video/BV1xx411c7mD'
const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'

describe('makeResolveMedia — generalized multi-resolver routing', () => {
  it('reserves automatic YouTube fallback for desktop paste, while preserving explicit extension quality', async () => {
    const registry = fakeRegistry(
      plugin({ id: 'community.yt', hostPermissions: ['*://*.youtube.com/*'] })
    )
    const pluginHost = {
      activate: vi.fn(),
      invokeCommand: vi.fn().mockResolvedValue(null),
    }
    const fallback = vi.fn().mockResolvedValue(null)
    const browser = makeResolveMedia(
      registry,
      pluginHost as never,
      fallback,
      'extension'
    )
    const desktop = makeResolveMedia(registry, pluginHost as never, fallback)
    await browser(YT)
    expect(pluginHost.invokeCommand).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
    await browser(YT, undefined, { qualityHint: { height: 720 } })
    expect(fallback).toHaveBeenLastCalledWith(YT, undefined, {
      qualityHint: { height: 720 },
    })
    await browser(YT, undefined, { pageIntent: true })
    expect(fallback).toHaveBeenLastCalledWith(YT, undefined, {
      pageIntent: true,
    })
    await desktop(YT)
    expect(fallback).toHaveBeenLastCalledWith(YT, undefined, undefined)
  })

  it('keeps plain files and unclaimed unknown pages out of pre-resolution', async () => {
    const host = { activate: vi.fn(), invokeCommand: vi.fn() }
    const registry = fakeRegistry(
      plugin({
        id: 'community.site',
        hostPermissions: ['https://media.example.com/*'],
      })
    )
    const fallback = vi.fn().mockResolvedValue(null)
    const desktop = makeResolveMedia(registry, host as never, fallback)
    const browser = makeResolveMedia(
      registry,
      host as never,
      fallback,
      'extension'
    )
    const page = 'https://www.example.com/page'
    await desktop('https://www.example.com/clip.mp4', undefined, {
      forcePageExtraction: true,
    })
    await desktop(page)
    await browser(page, undefined, { forcePageExtraction: true })
    await browser(page, undefined, { qualityHint: { height: 720 } })
    expect(host.activate).not.toHaveBeenCalled()
    expect(fallback).not.toHaveBeenCalled()
    await desktop(page, undefined, { forcePageExtraction: true })
    expect(fallback).toHaveBeenCalledWith(page, undefined, {
      forcePageExtraction: true,
    })
  })

  it.each([{ height: 720 }, { audioOnly: true }])(
    'keeps explicit quality %s on the extractor that listed it',
    async (qualityHint) => {
      const pluginHost = { activate: vi.fn(), invokeCommand: vi.fn() }
      const fallback = vi.fn().mockResolvedValue(null)
      const resolve = makeResolveMedia(
        fakeRegistry(
          plugin({
            id: 'community.site',
            hostPermissions: ['*://*.bilibili.com/*'],
          })
        ),
        pluginHost as never,
        fallback
      )
      await expect(
        resolve(BILI, undefined, { qualityHint })
      ).resolves.toBeNull()
      expect(fallback).toHaveBeenCalledWith(BILI, undefined, { qualityHint })
      expect(pluginHost.activate).not.toHaveBeenCalled()
      expect(pluginHost.invokeCommand).not.toHaveBeenCalled()
    }
  )

  it('declines explicit quality without its extractor instead of using a legacy plugin', async () => {
    const pluginHost = { activate: vi.fn(), invokeCommand: vi.fn() }
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.site',
          hostPermissions: ['*://*.bilibili.com/*'],
        })
      ),
      pluginHost as never
    )
    await expect(
      resolve(BILI, undefined, { qualityHint: { audioOnly: true } })
    ).resolves.toBeNull()
    expect(pluginHost.activate).not.toHaveBeenCalled()
  })

  it('routes to an enabled site-resolver that declares <id>.resolve and whose hostPermissions admit the url', async () => {
    const invokeCommand = vi.fn().mockResolvedValue({
      kind: 'mux',
      video: { url: 'https://cdn/v.m4s', headers: { Referer: 'https://x' } },
      audio: { url: 'https://cdn/a.m4s' },
      container: 'mp4',
      title: 'T',
    })
    const pluginHost = {
      activate: vi.fn().mockResolvedValue(undefined),
      invokeCommand,
    } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.bilibili-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
        })
      ),
      pluginHost
    )
    expect(await resolve(BILI)).toEqual({
      kind: 'mux',
      videoUrl: 'https://cdn/v.m4s',
      audioUrl: 'https://cdn/a.m4s',
      container: 'mp4',
      headers: { Referer: 'https://x' },
      title: 'T',
    })
    expect(pluginHost.activate).toHaveBeenCalledWith(
      'community.bilibili-resolver'
    )
    expect(invokeCommand).toHaveBeenCalledWith(
      'community.bilibili-resolver',
      'community.bilibili-resolver.resolve',
      { url: BILI },
      { timeoutMs: 35_000 }
    )
  })

  // Regression lock (carried from A1): motrix.scraper-hook — a builtin at the
  // time, since retired from the shipped set — was a 'site-resolver' with
  // hostPermissions ['*://*/*'] and NO resolve command. Routing keyed off the
  // resolve-command marker (not the site-resolver category) must NEVER invoke
  // such a plugin, so a broad co-installed site-resolver cannot collapse the
  // seam to match-everything. The id stays as the historical fixture.
  it('never routes to a broad site-resolver that has no <id>.resolve command', async () => {
    const invokeCommand = vi.fn()
    const pluginHost = { activate: vi.fn(), invokeCommand } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'motrix.scraper-hook',
          hostPermissions: ['*://*/*'],
          origin: 'builtin',
          resolveCommand: false,
        })
      ),
      pluginHost
    )
    expect(await resolve('https://example.com/file.zip')).toBeNull()
    expect(await resolve(BILI)).toBeNull()
    expect(invokeCommand).not.toHaveBeenCalled()
  })

  it('ignores a plugin that declares <id>.resolve but is not categorized site-resolver', async () => {
    const invokeCommand = vi.fn()
    const pluginHost = { activate: vi.fn(), invokeCommand } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.thing',
          categories: ['post-action'],
          hostPermissions: ['*://*.bilibili.com/*'],
        })
      ),
      pluginHost
    )
    expect(await resolve(BILI)).toBeNull()
    expect(invokeCommand).not.toHaveBeenCalled()
  })

  it('skips a disabled resolver even if its hostPermissions match', async () => {
    const invokeCommand = vi.fn()
    const pluginHost = { activate: vi.fn(), invokeCommand } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.bilibili-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
          enabled: false,
        })
      ),
      pluginHost
    )
    expect(await resolve(BILI)).toBeNull()
    expect(invokeCommand).not.toHaveBeenCalled()
  })

  it('returns null when no enabled resolver hostPermissions admit the url', async () => {
    const invokeCommand = vi.fn()
    const pluginHost = { activate: vi.fn(), invokeCommand } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.bilibili-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
        })
      ),
      pluginHost
    )
    expect(await resolve(YT)).toBeNull()
    expect(invokeCommand).not.toHaveBeenCalled()
  })

  it('empty official resolvable set: with only a stripped resolver (no hostPermissions), nothing is routed', async () => {
    const invokeCommand = vi.fn()
    const pluginHost = { activate: vi.fn(), invokeCommand } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'motrix.url-resolver',
          hostPermissions: [],
          origin: 'builtin',
        })
      ),
      pluginHost
    )
    expect(await resolve(BILI)).toBeNull()
    expect(await resolve(YT)).toBeNull()
    expect(invokeCommand).not.toHaveBeenCalled()
  })

  it('tries builtin-origin resolvers before community and falls through a null result to the next', async () => {
    const invokeCommand = vi.fn(async (id: string) =>
      id === 'community.b-resolver'
        ? {
            kind: 'mux',
            video: { url: 'https://c/v' },
            audio: { url: 'https://c/a' },
            container: 'mp4',
          }
        : null
    )
    const pluginHost = {
      activate: vi.fn().mockResolvedValue(undefined),
      invokeCommand,
    } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.b-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
          origin: 'community',
        }),
        plugin({
          id: 'motrix.a-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
          origin: 'builtin',
        })
      ),
      pluginHost
    )
    expect(await resolve(BILI)).toEqual({
      kind: 'mux',
      videoUrl: 'https://c/v',
      audioUrl: 'https://c/a',
      container: 'mp4',
    })
    // builtin tried first (returned null), then community produced the mux
    expect(invokeCommand.mock.calls.map((c) => c[0])).toEqual([
      'motrix.a-resolver',
      'community.b-resolver',
    ])
  })

  it('falls through to the next resolver when one throws', async () => {
    const invokeCommand = vi.fn(async (id: string) => {
      if (id === 'motrix.a-resolver') throw new Error('boom')
      return {
        kind: 'mux',
        video: { url: 'https://c/v' },
        audio: { url: 'https://c/a' },
        container: 'mkv',
      }
    })
    const pluginHost = {
      activate: vi.fn().mockResolvedValue(undefined),
      invokeCommand,
    } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.b-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
          origin: 'community',
        }),
        plugin({
          id: 'motrix.a-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
          origin: 'builtin',
        })
      ),
      pluginHost
    )
    expect(await resolve(BILI)).toEqual({
      kind: 'mux',
      videoUrl: 'https://c/v',
      audioUrl: 'https://c/a',
      container: 'mkv',
    })
  })

  it('passes cookies to the resolve command when a cookie header is provided', async () => {
    const invokeCommand = vi.fn().mockResolvedValue({
      kind: 'mux',
      video: { url: 'https://c/v' },
      audio: { url: 'https://c/a' },
      container: 'mp4',
    })
    const pluginHost = {
      activate: vi.fn().mockResolvedValue(undefined),
      invokeCommand,
    } as any
    const resolve = makeResolveMedia(
      fakeRegistry(
        plugin({
          id: 'community.bilibili-resolver',
          hostPermissions: ['*://*.bilibili.com/*'],
        })
      ),
      pluginHost
    )
    await resolve(BILI, 'SESSDATA=x')
    expect(invokeCommand).toHaveBeenCalledWith(
      'community.bilibili-resolver',
      'community.bilibili-resolver.resolve',
      { url: BILI, cookies: 'SESSDATA=x' },
      { timeoutMs: 35_000 }
    )
  })
})
