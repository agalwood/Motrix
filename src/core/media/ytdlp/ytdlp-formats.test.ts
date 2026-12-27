import { EventEmitter } from 'node:events'
import { MediaFormatsResultSchema } from '@motrix/mdxp'
import { mediaCatalogSchema } from '@shared/schemas/media-selection'
import { describe, expect, it, vi } from 'vitest'
import { MediaDraftPreviews } from '../media-draft-previews'
import { makeResolveMedia } from '../page-resolver'
import { inspectPage } from './page-options'
import {
  buildYtdlpFormatsArgs,
  createYtdlpFormatLister,
  parseFormatEntries,
} from './ytdlp-formats'
import type { SpawnLike } from './ytdlp-locator'
import { createYtdlpMediaResolver } from './ytdlp-resolver'

const progressive = {
  url: 'https://cdn.example/video.mp4',
  height: 720,
  ext: 'mp4',
  vcodec: 'h264',
  acodec: 'aac',
  protocol: 'https',
  filesize: 1000,
}
const videoOnly = { ...progressive, height: 1080, acodec: 'none' }
const audio = {
  url: 'https://cdn.example/audio.m4a',
  vcodec: 'none',
  acodec: 'aac',
  protocol: 'https',
}
const info = {
  title: 'Fixture',
  duration: 12,
  formats: [progressive, videoOnly, audio],
}
const req = {
  url: 'https://media.example/watch?token=synthetic',
  audioExtractAvailable: true,
}

function spawnResult(value: unknown, code = 0, stderr = '') {
  const inputs: string[] = []
  const spawn = vi.fn(() => {
    const child = new EventEmitter()
    const stdout = new EventEmitter()
    const err = new EventEmitter()
    return Object.assign(child, {
      stdout,
      stderr: err,
      stdin: {
        on: vi.fn(),
        end: (input: string) => {
          inputs.push(input)
          queueMicrotask(() => {
            stdout.emit('data', JSON.stringify(value))
            err.emit('data', stderr)
            child.emit('close', code)
          })
        },
      },
      kill: vi.fn(() => child.emit('close', null)),
    })
  })
  return { spawn: spawn as unknown as SpawnLike, spy: spawn, inputs }
}

function makeLister(
  overrides: Partial<Parameters<typeof createYtdlpFormatLister>[0]> = {}
) {
  return createYtdlpFormatLister({
    resolveBinaryPath: async () => '/fixture/yt-dlp',
    readOptions: () => ({ enabled: true }),
    isMediaSite: () => true,
    ...overrides,
  })
}

describe('public format extraction', () => {
  it('lists complete Twitter MP4 variants when the extractor omits codec names', () => {
    const mp4 = {
      format_id: 'http-832',
      protocol: 'https',
      url: 'https://video.twimg.com/ext_tw_video/123/pu/vid/640x360/film.mp4',
      ext: 'mp4',
      height: 360,
    }
    const formats = [
      mp4,
      { ...mp4, height: 480, has_drm: true },
      { ...mp4, height: 720, acodec: 'none' },
      { ...mp4, height: 1080, protocol: 'm3u8_native' },
    ]
    expect(
      parseFormatEntries({ extractor_key: 'Twitter', formats }, false)
    ).toEqual([
      { key: '360p', kind: 'video', label: '360p', height: 360, ext: 'mp4' },
    ])
    expect(parseFormatEntries({ formats }, false)).toEqual([])
  })

  it('checks and executes the same canonical URL authority', async () => {
    const child = spawnResult(info)
    const isMediaSite = vi.fn(
      (url: string) => new URL(url).hostname === 'youtube.com'
    )
    const lister = makeLister({ spawnImpl: child.spawn, isMediaSite })
    await lister({ ...req, url: 'HTTPS://YouTube.COM:443/watch?v=fixture' })
    expect(isMediaSite).toHaveBeenCalledWith(
      'https://youtube.com/watch?v=fixture'
    )
    expect(child.inputs).toEqual(['https://youtube.com/watch?v=fixture\n'])
  })

  it('declines direct files and unknown sites even when an older client stored try-every-link', async () => {
    const child = spawnResult(info)
    const oldOptions = { enabled: true, allUrls: true }
    const lister = makeLister({
      spawnImpl: child.spawn,
      isMediaSite: (url) => new URL(url).hostname === 'youtube.com',
      readOptions: () => oldOptions,
    })
    for (const url of [
      'https://youtube.com/media/a.mp4',
      'https://other.example/page',
    ]) {
      expect(await lister({ ...req, url })).toMatchObject({
        available: false,
        reason: 'not-allowed',
      })
    }
    expect(child.inputs).toEqual([])
  })

  it('disables ambient configuration and credentials and keeps URLs out of argv', async () => {
    const child = spawnResult(info)
    const result = await makeLister({ spawnImpl: child.spawn })(req)
    expect(MediaFormatsResultSchema.safeParse(result).success).toBe(true)
    expect(result.entries.map((entry) => entry.key)).toEqual([
      '1080p',
      '720p',
      'mp3',
    ])
    const args = buildYtdlpFormatsArgs(req.url)
    for (const option of [
      '--ignore-config',
      '--no-config-locations',
      '--no-cookies',
      '--no-cookies-from-browser',
      '--no-cache-dir',
      '--no-plugin-dirs',
      '--no-remote-components',
      '--skip-download',
      '--batch-file',
    ])
      expect(args).toContain(option)
    expect(args[args.indexOf('--proxy') + 1]).toBe('')
    expect(args.join(' ')).not.toContain('synthetic')
    expect(args).not.toContain('--format')
    expect(child.inputs).toEqual([`${req.url}\n`])
  })

  it('rejects credential cookies and authenticated proxies before binary lookup', async () => {
    const resolveBinaryPath = vi.fn(async () => '/fixture/yt-dlp')
    const child = spawnResult(info)
    const lister = makeLister({ resolveBinaryPath, spawnImpl: child.spawn })
    expect(
      await lister({
        ...req,
        cookies: [
          {
            name: 'SID',
            value: 'secret',
            domain: 'media.example',
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'lax',
          },
        ],
      })
    ).toEqual({
      available: false,
      reason: 'credentials-unsupported',
      entries: [],
    })
    const proxied = makeLister({
      resolveBinaryPath,
      spawnImpl: child.spawn,
      readOptions: () => ({
        enabled: true,
        proxy: 'http://user:secret@proxy.example:8080',
      }),
    })
    expect(await proxied(req)).toMatchObject({
      available: false,
      reason: 'proxy-credentials-unsupported',
    })
    expect(resolveBinaryPath).not.toHaveBeenCalled()
    expect(child.spy).not.toHaveBeenCalled()
  })

  it('does not cache or coalesce calls and rechecks disabled/site policy', async () => {
    const child = spawnResult(info)
    let enabled = true
    let allowed = true
    const lister = makeLister({
      spawnImpl: child.spawn,
      readOptions: () => ({ enabled }),
      isMediaSite: () => allowed,
    })
    await Promise.all([lister(req), lister(req)])
    expect(child.spy).toHaveBeenCalledTimes(2)
    enabled = false
    expect(await lister(req)).toMatchObject({ reason: 'disabled' })
    enabled = true
    allowed = false
    expect(await lister(req)).toMatchObject({ reason: 'not-allowed' })
    expect(child.spy).toHaveBeenCalledTimes(2)
  })

  it('rechecks policy and cancellation after asynchronous lookup', async () => {
    const child = spawnResult(info)
    let enabled = true
    const lister = makeLister({
      spawnImpl: child.spawn,
      readOptions: () => ({ enabled }),
      resolveBinaryPath: async () => {
        enabled = false
        return '/fixture/yt-dlp'
      },
    })
    expect(await lister(req)).toMatchObject({ reason: 'disabled' })
    const controller = new AbortController()
    const cancelled = makeLister({
      spawnImpl: child.spawn,
      resolveBinaryPath: async () => {
        controller.abort('SECRET')
        return '/fixture/yt-dlp'
      },
    })
    await expect(cancelled(req, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Media extraction cancelled',
    })
    expect(child.spy).not.toHaveBeenCalled()
  })

  it('requires a real audio source and pipeline; empty media stays unavailable', async () => {
    const child = spawnResult({ formats: [videoOnly] })
    const result = await makeLister({ spawnImpl: child.spawn })(req)
    expect(result).toEqual({
      available: false,
      reason: 'unsupported',
      entries: [],
    })
    const full = spawnResult(info)
    const noMux = await makeLister({ spawnImpl: full.spawn })({
      ...req,
      audioExtractAvailable: false,
      muxAvailable: false,
    })
    expect(noMux.entries.map((entry) => entry.key)).toEqual(['720p'])
    expect(
      parseFormatEntries({
        formats: [{ ...progressive, protocol: 'm3u8_native' }],
      })
    ).toEqual([])
  })

  it('normalizes hostile metadata and never reports video-only bytes as total size', async () => {
    const raw = {
      title: '界'.repeat(501),
      duration: -1,
      formats: [
        videoOnly,
        audio,
        { ...progressive, fps: 1001, ext: '../secret', filesize: 1e30 },
        { ...progressive, height: 99 },
        { ...progressive, height: 4321 },
        null,
      ],
    }
    const child = spawnResult(raw)
    const result = await makeLister({ spawnImpl: child.spawn })(req)
    expect(result.available).toBe(true)
    if (!result.available) return
    expect(result.title).toHaveLength(500)
    expect(result.durationSec).toBeUndefined()
    expect(result.entries.map((entry) => entry.key)).toEqual([
      '1080p',
      '720p',
      'mp3',
    ])
    expect(result.entries[0]?.sizeBytes).toBeUndefined()
    expect(result.entries[1]).toEqual({
      key: '720p',
      kind: 'video',
      label: '720p',
      height: 720,
    })
    expect(MediaFormatsResultSchema.safeParse(result).success).toBe(true)
  })

  it('reports only bounded safe reasons from extractor failures', async () => {
    const child = spawnResult(
      {},
      1,
      'ERROR: Unsupported URL: https://secret.example/?token=SECRET'
    )
    expect(await makeLister({ spawnImpl: child.spawn })(req)).toEqual({
      available: false,
      reason: 'unsupported',
      entries: [],
    })
    expect(
      await makeLister({ resolveBinaryPath: async () => null })(req)
    ).toMatchObject({ reason: 'binary-missing' })
  })
})

describe('exact page format selection', () => {
  const url = 'https://youtu.be/example'
  const full = { ...progressive, format_id: '18' }
  const visual = {
    ...videoOnly,
    format_id: 'video-137',
    url: 'https://cdn.example/137?signature=expired',
    http_headers: { Referer: 'https://origin.example/private' },
    fps: 60,
  }
  const sound = {
    ...audio,
    format_id: 'sound-140',
    http_headers: visual.http_headers,
    ext: 'm4a',
    abr: 128,
    filesize: 300,
    language: 'en',
  }
  const webm = {
    ...visual,
    format_id: 'video-248',
    ext: 'webm',
    vcodec: 'vp9',
    url: 'https://cdn.example/248',
  }
  const opus = {
    ...sound,
    format_id: 'sound-251',
    ext: 'webm',
    acodec: 'opus',
    url: 'https://cdn.example/251',
    abr: 160,
    filesize: undefined,
    filesize_approx: 600,
  }

  async function inspect(formats: unknown[], mux = true) {
    const catalog = await inspectPage(
      url,
      {
        binary: 'yt-dlp',
        spawn: spawnResult({ ...info, formats }).spawn,
        format: 'best',
        mux,
        sortByHeight: false,
      },
      new AbortController().signal,
      undefined,
      true
    )
    return mediaCatalogSchema.parse(catalog).formats ?? []
  }

  it('shows distinct same-height choices with their real mux container, codecs and combined sizes', async () => {
    const rows = await inspect([full, visual, webm, sound, opus])
    expect(rows).toMatchObject([
      {
        kind: 'video',
        height: 1080,
        ext: 'mp4',
        fps: 60,
        videoCodec: 'h264',
        audioCodec: 'aac',
        size: 1300,
        approximate: true,
      },
      {
        kind: 'video',
        height: 1080,
        ext: 'mkv',
        videoCodec: 'vp9',
        audioCodec: 'opus',
        size: 1600,
        approximate: true,
      },
      {
        kind: 'video',
        height: 720,
        ext: 'mp4',
        size: 1000,
        approximate: false,
      },
      { kind: 'audio', audioCodec: 'opus', bitrate: 160, approximate: true },
      { kind: 'audio', ext: 'm4a', bitrate: 128, language: 'en', size: 300 },
    ])
    expect(new Set(rows.map((row) => row.key)).size).toBe(5)
    expect(JSON.stringify(rows)).not.toMatch(
      /https:|expired|Referer|video-137|sound-140/
    )
    expect(await inspect([visual, full, sound], false)).toEqual([
      rows[2],
      rows[4],
    ])
  })

  it('re-extracts transient URLs, bypasses site plugins and binds the exact audio/video pair', async () => {
    const [video, track] = await inspect([visual, sound])
    const fresh = {
      ...visual,
      url: 'https://cdn.example/137?signature=fresh',
      filesize: 1234,
    }
    const child = spawnResult({
      ...info,
      formats: [sound, full, webm, fresh],
      url: full.url,
    })
    const resolve = createYtdlpMediaResolver({
      resolveBinaryPath: async () => 'yt-dlp',
      isMuxAvailable: () => true,
      readOptions: () => ({
        enabled: true,
        format: '18',
        proxy: 'http://global.example:80',
      }),
      spawnImpl: child.spawn,
    })
    const entries = vi.fn(() => [])
    const withPlugins = makeResolveMedia(
      { entries } as never,
      {} as never,
      async (...args) => {
        const result = await resolve(...args)
        return result?.kind === 'unavailable'
          ? { kind: 'unavailable', message: result.reason }
          : result
      }
    )
    const options = {
      formatKey: video.key,
      taskProxy: 'http://task.example:8080',
    }
    await expect(withPlugins(url, undefined, options)).resolves.toMatchObject({
      kind: 'mux',
      videoUrl: fresh.url,
      audioUrl: sound.url,
      container: 'mp4',
      title: 'Fixture [1080p 60fps h264 en]',
      headers: fresh.http_headers,
    })
    expect(entries).not.toHaveBeenCalled()
    const args = vi.mocked(child.spawn).mock.calls[0][1]
    expect(args).toContain(options.taskProxy)
    expect(args).not.toContain('--format')
    expect(args).not.toContain(video.key)
    await expect(
      withPlugins(url, undefined, { formatKey: track.key })
    ).resolves.toMatchObject({
      kind: 'direct',
      url: sound.url,
      filename: 'Fixture [aac 128kbps en].m4a',
      title: 'Fixture',
    })
    await expect(
      withPlugins('https://youtu.be/other', undefined, options)
    ).resolves.toMatchObject({ kind: 'unavailable' })
  })

  it('never downgrades a missing or changed exact format to the default choice', async () => {
    const [video] = await inspect([visual, sound])
    const child = spawnResult({
      ...info,
      url: full.url,
      formats: [full, { ...visual, vcodec: 'h265' }, sound],
    })
    const options = { formatKey: video.key }
    const enabled = vi.fn(() => true)
    const resolve = createYtdlpMediaResolver({
      resolveBinaryPath: async () => 'yt-dlp',
      isMuxAvailable: () => true,
      readOptions: () => ({ enabled: enabled() }),
      spawnImpl: child.spawn,
    })
    await expect(resolve(url, undefined, options)).resolves.toMatchObject({
      kind: 'unavailable',
      reason: 'format-unavailable',
    })
    await expect(
      resolve(url, undefined, { formatKey: 'best' })
    ).resolves.toMatchObject({ kind: 'unavailable' })
    enabled.mockReturnValue(false)
    await expect(resolve(url, undefined, options)).resolves.toMatchObject({
      kind: 'unavailable',
      reason: 'disabled',
    })
    expect(child.spy).toHaveBeenCalledTimes(1)
  })

  it('does not build mux pairs from ambiguous audio or mismatched request contexts', async () => {
    expect(
      await inspect([
        visual,
        sound,
        { ...sound, url: 'https://other.example/audio.m4a' },
      ])
    ).toEqual([])
    const rows = await inspect([
      visual,
      { ...sound, http_headers: { 'X-Token': 'private' } },
    ])
    expect(rows.map((row) => row.kind)).toEqual(['audio'])
    expect(JSON.stringify(rows)).not.toContain('private')
  })

  it('refuses a selection when the proxy changed while resolving its binary', async () => {
    const [video] = await inspect([full])
    let proxy = 'http://localhost:8080'
    const child = spawnResult({ ...info, formats: [full] })
    const resolve = createYtdlpMediaResolver({
      resolveBinaryPath: async () => {
        proxy = 'http://localhost:8081'
        return 'yt-dlp'
      },
      readOptions: () => ({ enabled: true, proxy }),
      spawnImpl: child.spawn,
    })
    await expect(
      resolve(url, undefined, { formatKey: video.key })
    ).resolves.toMatchObject({
      kind: 'unavailable',
      reason: 'settings-changed',
    })
    expect(child.spy).not.toHaveBeenCalled()
  })

  it('excludes missing audio, unsafe inputs, segmented formats, DRM and ambiguous identifiers', async () => {
    expect(
      await inspect([
        visual,
        { ...full, protocol: 'm3u8_native' },
        { ...full, protocol: 'http_dash_segments' },
        { ...full, fragments: [{}] },
        { ...full, has_drm: true },
        { ...full, ext: 'exe' },
        { ...full, http_headers: { Authorization: 'private' } },
        { ...full, http_headers: { Referer: 'bad\nheader' } },
        { ...full, url: 'https://user:pw@cdn.example/clip.mp4' },
        { ...full, url: 'file:///clip.mp4' },
        { ...full, url: 'https://example.org/video.m3u8' },
        { ...full, vcodec: undefined },
        { ...full, acodec: undefined },
        { ...full, format_id: undefined },
        full,
        { ...full, url: 'https://cdn.example/other.mp4' },
      ])
    ).toEqual([])
  })
})

describe('detailed inspection errors', () => {
  it.each([
    ['yt-dlp: error: no such option: --no-remote-components', 'incompatible'],
    ['Unsupported URL', 'unsupportedPage'],
    ['Private video. Sign in to confirm', 'restricted'],
    ['This video is DRM protected', 'drm'],
    ['Unable to download webpage: timed out', 'timeout'],
    ['Connection refused', 'network'],
    ['HTTP Error 407', 'proxy'],
    ['Unexpected extractor error', 'failed'],
  ])('translates %s into a safe code', async (stderr, failure) => {
    const source = 'https://youtu.be/fixture'
    const tool = {
      binary: 'yt-dlp',
      spawn: spawnResult(
        {},
        1,
        `ERROR: ${stderr} https://cdn.example/?token=secret`
      ).spawn,
      format: 'best',
      mux: true,
      sortByHeight: false,
    }
    const previews = new MediaDraftPreviews({
      inspect: (url, _proxy, signal, onCover, includeFormats) =>
        inspectPage(url, tool, signal, onCover, includeFormats),
    })
    const input = {
      id: crypto.randomUUID(),
      action: 'inspect',
      explicit: true,
      url: source,
      includeFormats: true,
    }
    try {
      expect(await previews.handle(input, 'owner', true)).toEqual({ failure })
      await expect(
        previews.handle({ ...input, includeFormats: false }, 'owner', true)
      ).rejects.toThrow('Media inspection failed')
    } finally {
      await previews.stop()
    }
  })
})
