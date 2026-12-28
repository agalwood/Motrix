import { EventEmitter } from 'node:events'
import { MuxPipeline } from '@core/bridge-receiver/pipelines/mux-pipeline'
import { MediaFormatsResultSchema } from '@motrix/mdxp'
import {
  compactMediaFormats,
  selectedMediaFormat,
} from '@shared/lib/media-choice'
import { mediaCatalogSchema } from '@shared/schemas/media-selection'
import { describe, expect, it, vi } from 'vitest'
import * as manifests from '../manifest-fetcher'
import { MediaDraftPreviews } from '../media-draft-previews'
import { makeResolveMedia } from '../page-resolver'
import { inspectPage } from './page-options'
import {
  buildYtdlpFormatsArgs,
  createYtdlpFormatLister,
  parseFormatEntries,
} from './ytdlp-formats'
import type { SpawnLike } from './ytdlp-locator'
import { createYtdlpMediaResolver, resolveWithYtdlp } from './ytdlp-resolver'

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
        mux,
      },
      new AbortController().signal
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

  const resolveExact = (formats: unknown[], key: string, mux = true) =>
    resolveWithYtdlp(url, {
      binaryPath: 'yt-dlp',
      selection: { key, mux },
      spawnImpl: spawnResult({ ...info, formats }).spawn,
    })

  async function inspectOutput(raw: unknown) {
    return mediaCatalogSchema.parse(
      await inspectPage(
        url,
        {
          binary: 'yt-dlp',
          spawn: spawnResult(raw).spawn,
          mux: true,
        },
        new AbortController().signal
      )
    )
  }
  function selectOutput(raw: unknown, key: string) {
    return resolveWithYtdlp(url, {
      binaryPath: 'yt-dlp',
      selection: { key, mux: true },
      spawnImpl: spawnResult(raw).spawn,
    })
  }

  it('offers expressly silent sources but never strips audio when muxing is unavailable', async () => {
    const [only] = await inspect([visual], false)
    expect(only).toMatchObject({ kind: 'video', videoOnly: true, ext: 'mp4' })
    expect(only.audioCodec).toBeUndefined()
    await expect(
      resolveExact([visual], only.key, false)
    ).resolves.toMatchObject({
      status: 'resolved',
      resolution: { kind: 'direct', url: visual.url },
    })
    expect((await inspect([visual, sound], false)).map((f) => f.kind)).toEqual([
      'audio',
    ])
    await expect(
      resolveExact([visual, sound], only.key, false)
    ).resolves.toMatchObject({ status: 'unsupported' })
    await expect(
      resolveExact([visual], (await inspect([visual, sound]))[0].key)
    ).resolves.toMatchObject({ status: 'unsupported' })
  })

  it('isolates bad format metadata and never turns POST or cookie requests into GETs', async () => {
    const [row, ...others] = await inspect([
      null,
      { url: 'https://example.org/x', ext: 'exe' },
      { ...full, request_data: 'payload' },
      { ...full, cookies: 'secret' },
      {
        ...full,
        format_id: 42,
        vcodec: 'H.264 (Main)',
        acodec: 'AAC',
        filesize: null,
      },
    ])
    expect(others).toHaveLength(0)
    expect(row).toMatchObject({ kind: 'video', ext: 'mp4', audioCodec: 'AAC' })
    expect(row.videoCodec).toBeUndefined()
  })

  it('recognizes single streams and nested selected formats when yt-dlp omits the catalog', async () => {
    for (const raw of [
      { ...full, ext: 'MP4', protocol: null, format_id: 0, http_headers: null },
      { url: full.url, ext: 'mp4' },
      { url: full.url },
      { formats: [], requested_formats: [full] },
      { formats: null, requested_downloads: [full] },
      { requested_downloads: [{ requested_formats: [full] }] },
      {
        formats: [full],
        requested_formats: [full],
        requested_downloads: [full],
      },
    ]) {
      const { formats } = await inspectOutput(raw)
      expect(formats).toMatchObject([{ kind: 'video', ext: 'mp4' }])
      await expect(
        selectOutput(raw, formats?.[0].key ?? '')
      ).resolves.toMatchObject({
        status: 'resolved',
        resolution: { kind: 'direct', url: full.url },
      })
    }
    const picked = { requested_formats: [visual, sound] }
    const { formats } = await inspectOutput(picked)
    await expect(
      selectOutput(picked, formats?.[0].key ?? '')
    ).resolves.toMatchObject({
      status: 'resolved',
      resolution: { kind: 'mux', videoUrl: visual.url, audioUrl: sound.url },
    })
  })

  it('binds a selected entry to its own streams, title and duration', async () => {
    const first = {
      ...info,
      id: 'first',
      title: 'First',
      formats: [full, visual],
      duration: 18,
    }
    const second = {
      id: 'second',
      title: 'Second',
      duration: 30,
      formats: [{ ...full, url: 'https://cdn.example/second.mp4' }, sound],
    }
    const playlist = {
      _type: 'playlist',
      title: 'Two clips',
      entries: [first, null, second],
      duration: 48,
    }
    const { formats = [] } = await inspectOutput(playlist)
    expect(formats.map((f) => [f.entry?.index, f.kind])).toEqual([
      [1, 'video'],
      [3, 'video'],
      [3, 'audio'],
    ])
    expect(new Set(formats.map((row) => row.key)).size).toBe(3)
    expect(JSON.stringify(formats)).not.toMatch(/https:|Referer/)
    const key = formats[1].key
    await expect(selectOutput(playlist, key)).resolves.toMatchObject({
      status: 'resolved',
      resolution: {
        kind: 'direct',
        url: 'https://cdn.example/second.mp4',
        title: 'Second',
        durationSec: 30,
      },
    })
    await expect(
      selectOutput({ ...playlist, entries: [second, null, first] }, key)
    ).resolves.toMatchObject({ status: 'unsupported' })
  })

  it('keeps single files with unknown codecs without promising missing tracks', async () => {
    const clip = { ...full, vcodec: null, acodec: undefined, height: undefined }
    const song = { ...sound, vcodec: undefined, acodec: null }
    const rows = await inspect([clip, song, visual], false)
    expect(rows.map((f) => f.kind)).toEqual(['video', 'audio'])
    expect(rows[0].videoCodec).toBeUndefined()
    expect(rows[0].audioCodec).toBeUndefined()
    await expect(
      resolveExact([clip], rows[0].key, false)
    ).resolves.toMatchObject({
      status: 'resolved',
      resolution: { kind: 'direct', url: clip.url, filename: 'Fixture.mp4' },
    })
    expect(await inspect([{ ...full, vcodec: undefined }])).toHaveLength(1)
    expect(await inspect([{ ...full, acodec: undefined }])).toHaveLength(1)
  })

  it('requests the full catalog without a direct-only selector on the media page', async () => {
    const child = spawnResult({ ...info, formats: [full] })
    await inspectPage(
      url,
      {
        binary: 'yt-dlp',
        spawn: child.spawn,
        mux: true,
      },
      new AbortController().signal
    )
    const args = vi.mocked(child.spawn).mock.calls[0][1]
    expect(args).not.toContain('--format')
    expect(args).toContain('--ignore-config')
    expect(args).toContain('--no-cookies')
    expect(args).toContain('--ignore-no-formats-error')
  })

  it('never substitutes audio for video when the mux pipeline is missing', async () => {
    const result = await inspectPage(
      url,
      {
        binary: 'yt-dlp',
        spawn: spawnResult({ ...info, formats: [visual, sound] }).spawn,
        mux: false,
      },
      new AbortController().signal
    )
    expect(result.defaultAvailable).toBe(false)
    expect(result.defaultFormatKey).toBeUndefined()
    expect(result.formats).toMatchObject([{ kind: 'audio' }])
    const track = await inspectPage(
      url,
      {
        binary: 'yt-dlp',
        spawn: spawnResult({ ...info, formats: [sound] }).spawn,
        mux: false,
      },
      new AbortController().signal
    )
    expect(track.defaultFormatKey).toEqual(track.formats?.[0].key)
  })

  it('projects the very same plans for the compact picker without losing the chosen rendition', async () => {
    const first = {
      ...full,
      format_id: 'hls-720',
      protocol: 'm3u8_native',
      url: 'https://cdn.example/f.m3u8',
    }
    const result = await inspectOutput({
      ...info,
      format_id: first.format_id,
      formats: [full, first, visual, sound],
    })
    expect(result.heights).toEqual([1080, 720])
    expect(result.formats).toHaveLength(4)
    const simple = compactMediaFormats(result)
    expect(simple).toMatchObject([
      { height: 1080 },
      { height: 720, requiresFfmpeg: true },
      { kind: 'audio' },
    ])
    expect(result.defaultFormatKey).toBe(simple[1].key)
    expect(
      selectedMediaFormat(result, { height: 720, subtitles: [] })?.key
    ).toBe(simple[1].key)
    expect(
      selectedMediaFormat(result, { height: null, subtitles: [] })?.key
    ).toBe(simple[1].key)
  })

  it('keeps manual choices available above the cap and when a selector cannot be matched', async () => {
    const raw = {
      ...info,
      formats: [full, visual, sound],
      requested_formats: [visual, sound],
    }
    const probe = (maxHeight?: number, customFormat?: string) =>
      inspectPage(
        url,
        {
          binary: 'yt-dlp',
          spawn: spawnResult(raw).spawn,
          mux: true,
          maxHeight,
          customFormat,
        },
        new AbortController().signal
      )
    const capped = await probe(720, 'other')
    expect(capped).toMatchObject({
      heights: [1080, 720],
      defaultAvailable: true,
      defaultHeight: 720,
    })
    expect((await probe(480)).defaultAvailable).toBe(false)
    expect((await probe(undefined, 'video-137+sound-140')).defaultHeight).toBe(
      1080
    )
    const other = await inspectPage(
      url,
      {
        binary: 'yt-dlp',
        spawn: spawnResult({
          ...raw,
          requested_formats: [],
          format_id: undefined,
        }).spawn,
        mux: true,
        customFormat: 'not-found',
      },
      new AbortController().signal
    )
    expect(other.defaultAvailable).toBe(false)
    expect(other.formats).toEqual(capped.formats)
  })

  it('keeps segmented streams out of the raw HTTP and non-FFmpeg paths', async () => {
    const hls = {
      ...full,
      protocol: 'm3u8_native',
      url: 'https://cdn.example/leaf.m3u8',
    }
    const [choice] = await inspect([hls])
    expect(choice).toMatchObject({
      kind: 'video',
      requiresFfmpeg: true,
      ext: 'mp4',
    })
    expect(await inspect([hls, full], false)).toHaveLength(1)
    await expect(inspect([hls], false)).rejects.toMatchObject({
      failure: 'ffmpeg',
    })
    await expect(resolveExact([full], choice.key)).resolves.toMatchObject({
      status: 'unsupported',
    })
    await expect(resolveExact([hls], choice.key, false)).resolves.toMatchObject(
      { status: 'unsupported' }
    )
  })

  it('uses the selected HLS rendition and resolves parts against the final playlist URL', async () => {
    const master = {
      ...full,
      protocol: 'm3u8_native',
      url: 'https://cdn.example/master.m3u8',
      http_headers: {
        Referer: 'https://site.example/',
        'X-Private': 'omitted',
      },
    }
    const [row] = await inspect([master])
    const read = vi.spyOn(manifests, 'fetchManifestDocument')
    try {
      read
        .mockResolvedValueOnce({
          url: 'https://edge.example/v/master.m3u8',
          text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400,RESOLUTION=1280x720\n720.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=800,RESOLUTION=1920x1080\n1080.m3u8',
        })
        .mockResolvedValueOnce({
          url: 'https://final.example/rendition/index.m3u8',
          text: '#EXTM3U\n#EXTINF:4,\npart0.ts\n#EXTINF:2,\npart1.ts\n#EXT-X-ENDLIST',
        })
      const outcome = await resolveExact([master], row.key)
      expect(outcome).toMatchObject({
        status: 'resolved',
        resolution: {
          kind: 'segments',
          transport: 'hls',
          container: 'mp4',
          video: {
            container: 'mpegts',
            segments: [
              { index: 0, url: 'https://final.example/rendition/part0.ts' },
              { index: 1, url: 'https://final.example/rendition/part1.ts' },
            ],
          },
        },
      })
      expect(read.mock.calls[1][0]).toBe('https://edge.example/v/720.m3u8')
      expect(read.mock.calls[0][1]?.headers).toEqual({
        Referer: 'https://site.example/',
      })
      expect(JSON.stringify(outcome)).not.toContain('omitted')
    } finally {
      read.mockRestore()
    }
  })

  it.each([
    ['live', '#EXTM3U\n#EXTINF:2,\nclip.ts'],
    [
      'missing selected height',
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400,RESOLUTION=1920x1080\n1080.m3u8',
    ],
    [
      'unsafe fragment',
      '#EXTM3U\n#EXTINF:2,\nfile:///not-media\n#EXT-X-ENDLIST',
    ],
    [
      'protected',
      '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXTINF:2,\npart.ts\n#EXT-X-ENDLIST',
    ],
  ])(
    'rejects %s HLS at submission without downloading the manifest as a video',
    async (_, text) => {
      const stream = { ...full, url: 'https://cdn.example/video.m3u8' }
      const [choice] = await inspect([stream])
      const read = vi
        .spyOn(manifests, 'fetchManifestDocument')
        .mockResolvedValue({ text, url: stream.url })
      try {
        expect((await resolveExact([stream], choice.key)).status).not.toBe(
          'resolved'
        )
        expect(read).toHaveBeenCalledTimes(1)
      } finally {
        read.mockRestore()
      }
    }
  )

  it('honors inline HLS data, discontinuity selection and fresh segment query parameters', async () => {
    const inline = {
      ...full,
      protocol: 'm3u8_native',
      url: 'https://edge.example/index.m3u8',
      format_index: 1,
      extra_param_to_segment_url: 'k=old',
      hls_media_playlist_data:
        '#EXTM3U\n#EXTINF:2,\nskip.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:3,\npart.m4s?original=one%20two&k=replace\n#EXT-X-ENDLIST',
    }
    const [row] = await inspect([inline])
    expect(JSON.stringify(row)).not.toMatch(/skip|original|old|edge.example/)
    const read = vi
      .spyOn(manifests, 'fetchManifestDocument')
      .mockRejectedValue(new Error('Unexpected network call'))
    try {
      await expect(
        resolveExact(
          [{ ...inline, extra_param_to_segment_url: 'k=new&tag=1&tag=2' }],
          row.key
        )
      ).resolves.toMatchObject({
        status: 'resolved',
        resolution: {
          kind: 'segments',
          video: {
            init: { url: 'https://edge.example/init.mp4?k=new&tag=1&tag=2' },
            segments: [
              {
                index: 0,
                url: 'https://edge.example/part.m4s?original=one%20two&k=new&tag=1&tag=2',
              },
            ],
          },
        },
      })
      await expect(
        resolveExact([{ ...inline, format_index: 0 }], row.key)
      ).resolves.toMatchObject({ status: 'unsupported' })
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })

  it('keeps audio with the matching master and applies DASH parameters to every part', async () => {
    const shared = {
      protocol: 'http_dash_segments',
      url: 'https://cdn.example/video.mpd',
      manifest_url: 'https://cdn.example/video.mpd',
      fragment_base_url: 'https://cdn.example/parts/',
    }
    const video = { ...visual, ...shared, fragments: [{ path: 'v.mp4' }] }
    const audio = { ...sound, ...shared, fragments: [{ path: 'a.m4a' }] }
    const unrelated = {
      ...audio,
      format_id: 'other',
      manifest_url: 'https://cdn.example/other.mpd',
      url: 'https://cdn.example/other.mpd',
      abr: 320,
      fragments: [{ path: 'other.m4a' }],
    }
    const raw = {
      formats: [video, unrelated, audio],
      extra_param_to_segment_url: 'key=renewed',
    }
    const { formats = [] } = await inspectOutput(raw)
    await expect(selectOutput(raw, formats[0].key)).resolves.toMatchObject({
      status: 'resolved',
      resolution: {
        video: {
          segments: [{ url: 'https://cdn.example/parts/v.mp4?key=renewed' }],
        },
        audio: {
          segments: [{ url: 'https://cdn.example/parts/a.m4a?key=renewed' }],
        },
      },
    })
    expect(await inspect([{ ...audio, fragment_base_url: null }])).toEqual([])
  })

  it('does not copy the selected format’s query into another representation', async () => {
    const first = {
      ...full,
      format_id: 'a',
      protocol: 'http_dash_segments',
      fragments: [{ url: 'https://cdn.example/one.mp4' }],
      extra_param_to_segment_url: 'sig=only-a',
    }
    const next = {
      ...full,
      format_id: 'b',
      height: 1080,
      protocol: 'http_dash_segments',
      fragments: [{ url: 'https://cdn.example/two.mp4' }],
    }
    const raw = { ...first, formats: [first, next] }
    const { formats = [] } = await inspectOutput(raw)
    expect(formats).toHaveLength(2)
    await expect(selectOutput(raw, formats[0].key)).resolves.toMatchObject({
      status: 'resolved',
      resolution: {
        video: { segments: [{ url: 'https://cdn.example/two.mp4' }] },
      },
    })
  })

  it('preserves DASH representation fragments with the same MPD URL through dispatch', async () => {
    const dash = {
      protocol: 'http_dash_segments',
      url: 'https://cdn.example/manifest.mpd',
      fragment_base_url: 'https://cdn.example/dash/',
    }
    const v = {
      ...visual,
      ...dash,
      fragments: [{ path: 'init.mp4' }, { path: 'part.m4s?token=old' }],
    }
    const a = {
      ...sound,
      ...dash,
      fragments: [{ url: 'https://cdn.example/a.m4s' }],
    }
    const rows = await inspect([v, a])
    expect(rows).toMatchObject([
      { kind: 'video', ext: 'mp4', requiresFfmpeg: true },
      { kind: 'audio', ext: 'm4a', requiresFfmpeg: true },
    ])
    expect(JSON.stringify(rows)).not.toMatch(/token|https:|Referer/)
    const fresh = {
      ...v,
      fragments: [{ path: 'init.mp4' }, { path: 'part.m4s?token=new' }],
    }
    const result = await resolveExact([a, fresh], rows[0].key)
    if (result.status !== 'resolved' || result.resolution.kind !== 'segments')
      throw new Error('Missing DASH resolution')
    const { resolution } = result
    const submit = vi.fn().mockResolvedValue({ taskId: 'job' })
    await new MuxPipeline({ coordinator: { submit } }).dispatch({
      ...resolution,
      taskId: 'job',
      saveDir: '/files',
      finalName: 'Movie',
      sourceMeta: null,
      sanitizedHeaders: resolution.headers ?? {},
      taskProxy: 'http://proxy.example/',
    })
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'dash',
        taskId: 'job',
        taskProxy: 'http://proxy.example/',
        finalName: 'Movie.mp4',
        video: expect.objectContaining({
          segments: [
            { index: 0, url: 'https://cdn.example/dash/init.mp4' },
            { index: 1, url: 'https://cdn.example/dash/part.m4s?token=new' },
          ],
        }),
        audio: expect.objectContaining({
          segments: [{ index: 0, url: 'https://cdn.example/a.m4s' }],
        }),
      })
    )
    await expect(resolveExact([a], rows[1].key)).resolves.toMatchObject({
      status: 'resolved',
      resolution: { kind: 'segments', container: 'm4a', audio: undefined },
    })
  })

  it.each([
    [{ is_live: true }, 'live'],
    [{ live_status: 'is_live' }, 'live'],
    [{ live_status: 'is_upcoming', formats: [] }, 'unavailable'],
    [{ _has_drm: true, formats: [] }, 'drm'],
    [{ availability: 'needs_auth', formats: [] }, 'restricted'],
    [
      { formats: [{ ...full, http_headers: { Cookie: 'fixture' } }] },
      'restricted',
    ],
    [{ formats: [{ ...full, has_drm: true }] }, 'drm'],
  ] as const)(
    'classifies blocked media without listing it ($1)',
    async (raw, failure) => {
      await expect(
        inspectPage(
          url,
          {
            binary: 'yt-dlp',
            spawn: spawnResult({ ...info, ...raw }).spawn,
            mux: true,
          },
          new AbortController().signal
        )
      ).rejects.toMatchObject({ failure })
    }
  )

  it('excludes missing audio, unsafe inputs, incomplete fragments, DRM and ambiguous identifiers', async () => {
    expect(
      await inspect([
        visual,
        { ...full, protocol: 'rtmp' },
        { ...full, protocol: 'http_dash_segments' },
        {
          ...full,
          protocol: 'http_dash_segments',
          fragments: [{ url: 'file:///private' }],
        },
        {
          ...full,
          protocol: 'http_dash_segments',
          fragments: [{ path: 'blob', range: '1-3' }],
        },
        { ...full, fragments: [{}] },
        { ...full, has_drm: true },
        { ...full, ext: 'exe' },
        { ...full, http_headers: { Authorization: 'private' } },
        { ...full, http_headers: { Referer: 'bad\nheader' } },
        { ...full, url: 'https://user:pw@cdn.example/clip.mp4' },
        { ...full, url: 'file:///clip.mp4' },
        { ...full, url: 'https://example.org/video.mpd' },
        { ...full, format_id: undefined },
        full,
        { ...full, url: 'https://cdn.example/other.mp4' },
      ])
    ).toEqual([])
  })
})

describe('detailed inspection errors', () => {
  it.each([
    [
      'HTTP Error 429: Too Many Requests\nNo supported JavaScript runtime could be found\nSign in to confirm you’re not a bot',
      'rateLimited',
    ],
    [
      'No supported JavaScript runtime could be found. Only deno is enabled by default.',
      'jsRuntime',
    ],
    ['Sign in to confirm you’re not a bot', 'restricted'],
    ['Unable to download webpage: connection refused', 'network'],
    ['The read operation timed out', 'timeout'],
  ])(
    'classifies empty results even when yt-dlp exits successfully: %s',
    async (warning, failure) => {
      const child = spawnResult(
        {
          formats: [
            {
              format_id: 'sb0',
              ext: 'mhtml',
              protocol: 'mhtml',
              url: 'https://cdn.example/thumb',
            },
          ],
        },
        0,
        `WARNING: [youtube] ${warning}\nWARNING: No video formats found!\nWARNING: Requested format is not available\nhttps://cdn.example/secret?token=PRIVATE`
      )
      const previews = new MediaDraftPreviews({
        inspect: (url, proxy, signal, onCover) =>
          inspectPage(
            url,
            { binary: 'yt-dlp', spawn: child.spawn, mux: true, proxy },
            signal,
            onCover
          ),
      })
      try {
        await expect(
          previews.handle(
            {
              id: crypto.randomUUID(),
              action: 'inspect',
              url: 'https://youtu.be/sample',
              explicit: true,
              includeFormats: true,
            },
            'owner',
            true
          )
        ).resolves.toEqual({ failure })
        expect(vi.mocked(child.spawn).mock.calls[0][1]).not.toContain(
          '--no-warnings'
        )
      } finally {
        await previews.stop()
      }
    }
  )

  it('keeps valid media when an unrelated player request issued a warning', async () => {
    const child = spawnResult(
      { formats: [{ ...progressive, format_id: '18' }] },
      0,
      'HTTP Error 429: Too Many Requests'
    )
    const result = await inspectPage(
      'https://youtu.be/clip',
      { binary: 'yt-dlp', spawn: child.spawn, mux: false },
      new AbortController().signal
    )
    expect(result.formats).toHaveLength(1)
  })
  it('does not trust diagnostics in URLs or let an unavailable default hide manual formats', async () => {
    const child = spawnResult(
      { formats: [] },
      0,
      'WARNING: https://example.test/429?drm=1&rate-limited=true\nRequested format is not available'
    )
    const result = await inspectPage(
      'https://youtu.be/clip',
      { binary: 'yt-dlp', spawn: child.spawn, mux: true, customFormat: '22' },
      new AbortController().signal
    )
    expect(result.formats).toEqual([])
    expect(vi.mocked(child.spawn).mock.calls[0][1]).not.toContain(
      '--no-warnings'
    )
  })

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
      mux: true,
    }
    const previews = new MediaDraftPreviews({
      inspect: (url, _proxy, signal, onCover) =>
        inspectPage(url, tool, signal, onCover),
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
