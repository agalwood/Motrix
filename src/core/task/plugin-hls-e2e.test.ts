import { execFileSync, spawnSync } from 'node:child_process'
import { createCipheriv } from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { NOOP_TASK_ACTIVITY_RECORDER } from '@core/activity'
import { HlsDashPipeline } from '@core/bridge-receiver/pipelines/hls-dash-pipeline'
import { Aria2SegmentClient } from '@core/download/aria2-segment-client'
import {
  type SegmentAria2,
  SegmentDownloader,
} from '@core/download/segment-downloader'
import { FfmpegService } from '@core/ffmpeg/ffmpeg-service'
import { assembleSegments } from '@core/media/segment-assembler'
import { SegmentDecryptor } from '@core/media/segment-decryptor'
import { seqNumberIv } from '@core/media/segment-plan'
import { HttpCapabilityHost } from '@core/plugin/capabilities/http'
import {
  makeStubCapabilityHost,
  type SpawnedBridge,
  spawnTestBridge,
} from '@core/plugin/host/test-helpers'
import { makeResolveToHls } from '@core/plugin/resolve-to-hls'
import type { PluginManifest } from '@shared/types/plugin'
import { TaskKind, TaskStatus } from '@shared/types/task'
import {
  type Aria2Handle,
  bundledAria2Exists,
  canBindLoopbackTcp,
  connectAdapter,
  spawnAria2ForTest,
} from '@test-utils/aria2'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MediaMetaStoreImpl } from './media-meta-store'
import { MediaTaskCoordinator } from './media-task-coordinator'
import { TaskManager } from './task-manager'

function findBinary(name: string, configured?: string): string | null {
  if (configured) return existsSync(configured) ? configured : null
  const result = spawnSync(
    process.platform === 'win32' ? 'where.exe' : 'which',
    [name],
    { encoding: 'utf8', windowsHide: true }
  )
  const candidate =
    result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : ''
  return candidate && existsSync(candidate) ? candidate : null
}

const FFMPEG = findBinary('ffmpeg', process.env.MOTRIX_FFMPEG_TEST_BIN)
const FFPROBE = findBinary('ffprobe', process.env.MOTRIX_FFPROBE_TEST_BIN)
const KEY = Buffer.from('0123456789abcdef')
const PLUGIN_ID = 'test.wrapped-hls'
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(
  !bundledAria2Exists() || !canBindLoopbackTcp() || !FFMPEG || !FFPROBE
)('plugin HLS E2E (real QuickJS, aria2 and FFmpeg)', () => {
  let root: string
  let mediaDir: string
  let saveDir: string
  let baseUrl: string
  let server: Server | undefined
  let engine: Aria2Handle | undefined
  let connection: Awaited<ReturnType<typeof connectAdapter>> | undefined
  let plugin: SpawnedBridge | undefined
  let coordinator: MediaTaskCoordinator | undefined
  let releasePendingAdd: (() => void) | undefined
  let manifest: PluginManifest
  let playlist: string
  const evidencePath = path.resolve('output/ci/plugin-hls-e2e/latest.json')
  let evidence: Record<string, unknown>
  const requests: Array<{
    pathname: string
    session?: string
    authorization?: string
  }> = []

  beforeAll(async () => {
    const outputRoot = path.resolve('output/ci/plugin-hls-e2e')
    await fs.mkdir(outputRoot, { recursive: true })
    evidence = {
      schemaVersion: 1,
      status: 'running',
      startedAt: new Date().toISOString(),
    }
    await fs.writeFile(evidencePath, JSON.stringify(evidence, null, 2))
    root = await fs.mkdtemp(path.join(outputRoot, 'run-'))
    mediaDir = path.join(root, 'media')
    saveDir = path.join(root, 'downloads')
    await fs.mkdir(mediaDir)
    // Fixture có nhiều segment hơn concurrency, chứa cả video và audio thật.
    execFileSync(
      FFMPEG as string,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=8:size=320x240:rate=15',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=8',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '15',
        '-sc_threshold',
        '0',
        '-c:a',
        'aac',
        '-f',
        'hls',
        '-hls_time',
        '1',
        '-hls_list_size',
        '0',
        '-hls_segment_filename',
        path.join(mediaDir, 'part-%03d.ts'),
        path.join(mediaDir, 'plain.m3u8'),
      ],
      { windowsHide: true, timeout: 30_000 }
    )
    playlist = (
      await fs.readFile(path.join(mediaDir, 'plain.m3u8'), 'utf8')
    ).replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"')
    const names = playlist.split(/\r?\n/).filter((line) => line.endsWith('.ts'))
    expect(names.length).toBeGreaterThan(2)
    for (const [index, name] of names.entries()) {
      const cipher = createCipheriv('aes-128-cbc', KEY, seqNumberIv(index))
      const plain = await fs.readFile(path.join(mediaDir, name))
      await fs.writeFile(
        path.join(mediaDir, name),
        Buffer.concat([cipher.update(plain), cipher.final()])
      )
    }

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://fixture.invalid')
        .pathname
      requests.push({
        pathname,
        session: req.headers['x-media-session']?.toString(),
        authorization: req.headers.authorization,
      })
      if (pathname === '/episode') {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            wrapped: [...playlist].reverse().join(''),
            baseUrl: `${baseUrl}/media/inline.m3u8`,
          })
        )
        return
      }
      if (pathname === '/media/key.bin') {
        if (req.headers.authorization !== 'Bearer synthetic-key') {
          res.writeHead(403).end()
          return
        }
        res.end(KEY)
        return
      }
      if (pathname === '/media/redirect.ts') {
        res.writeHead(302, { location: `${baseUrl}/forbidden/target.ts` }).end()
        return
      }
      if (pathname === '/forbidden/target.ts') {
        res.end('Redirect target outside the granted path')
        return
      }
      if (
        !/^\/media\/part-\d+\.ts$/.test(pathname) ||
        req.headers['x-media-session'] !== 'synthetic-media'
      ) {
        res.writeHead(403).end()
        return
      }
      void fs
        .readFile(path.join(mediaDir, path.basename(pathname)))
        .then((data) => {
          // Tốc độ có giới hạn giúp Pause xảy ra khi request thực sự còn đang tải.
          const range = /^bytes=(\d+)-/.exec(req.headers.range ?? '')
          let offset = Number(range?.[1] ?? 0)
          if (offset > 0) {
            res.statusCode = 206
            res.setHeader(
              'content-range',
              `bytes ${offset}-${data.length - 1}/${data.length}`
            )
          }
          res.setHeader('content-length', data.length - offset)
          const timer = setInterval(() => {
            if (res.destroyed) return clearInterval(timer)
            res.write(data.subarray(offset, offset + 128))
            offset += 128
            if (offset >= data.length) {
              clearInterval(timer)
              res.end()
            }
          }, 15)
          res.once('close', () => clearInterval(timer))
        })
        .catch(() => res.destroy())
    })
    await new Promise<void>((resolve) =>
      server?.listen(0, '127.0.0.1', resolve)
    )
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const engineDir = path.join(root, 'engine')
    await fs.mkdir(engineDir)
    engine = await spawnAria2ForTest({ baseDir: engineDir })
    connection = await connectAdapter(engine)

    const pluginDir = path.join(root, 'plugin')
    await fs.mkdir(pluginDir)
    manifest = {
      manifestVersion: 1,
      id: PLUGIN_ID,
      name: 'Wrapped HLS fixture',
      version: '1.0.0',
      description: 'Synthetic inline HLS resolver',
      categories: ['site-resolver'],
      engines: { motrix: '>=2.0.0' },
      main: 'plugin.js',
      permissions: ['http'],
      hostPermissions: ['http://127.0.0.1/*'],
      activationEvents: [],
      contributes: {
        commands: [
          {
            id: `${PLUGIN_ID}.resolve`,
            title: 'Resolve',
            public: true,
            argsSchema: {},
            resultSchema: {},
          },
        ],
      },
    }
    await fs.writeFile(
      path.join(pluginDir, 'motrix-plugin.json'),
      JSON.stringify(manifest)
    )
    await fs.writeFile(
      path.join(pluginDir, 'plugin.js'),
      `
import { commands, http } from 'motrix:plugin-api'
commands.register('${PLUGIN_ID}.resolve', async ({ url }) => {
  const response = await http.request({ url, responseType: 'json' })
  return {
    kind: 'hls',
    playlist: response.body.wrapped.split('').reverse().join(''),
    baseUrl: response.body.baseUrl,
    headers: { 'X-Media-Session': 'synthetic-media' },
    keyHeaders: { Authorization: 'Bearer synthetic-key' },
    expiresAt: Date.now() + 60000,
    container: 'mp4',
  }
})
`
    )
    const capabilityHost = makeStubCapabilityHost()
    capabilityHost.http = new HttpCapabilityHost()
    plugin = await spawnTestBridge(pluginDir, {
      capabilityHost,
      timeoutMs: 15_000,
    })
    expect(plugin.errorCode, plugin.errorMessage).toBeUndefined()
    expect(plugin.registrations).toContainEqual({
      kind: 'command',
      key: `${PLUGIN_ID}.resolve`,
    })
  }, 60_000)

  afterAll(async () => {
    releasePendingAdd?.()
    await coordinator?.stopAndDrain()
    await plugin?.bridge.dispose()
    connection?.disconnect()
    await engine?.kill()
    server?.closeAllConnections()
    if (server?.listening)
      await new Promise<void>((resolve) => server?.close(() => resolve()))
    if (root) await fs.rm(root, { recursive: true, force: true })
  })

  it('unwraps inside QuickJS, pauses native transfers including a pending addUri, resumes and fully decodes', async () => {
    if (!connection || !plugin)
      throw new Error('Fixture setup did not complete')
    const { rpc, adapter } = connection
    const vm = plugin
    const resolve = makeResolveToHls(
      {
        entries: () => [{ manifest, enabled: true, origin: 'community' }],
      },
      {
        activate: async () => {},
        invokeCommand: (_id, command, args) => vm.callPlugin(command, args),
      }
    )
    const resolved = await resolve(`${baseUrl}/episode`)
    expect(resolved).not.toBeNull()
    if (!resolved) throw new Error('The plugin did not return HLS input')
    expect(resolved.playlist).toBe(playlist)
    expect(requests.map((request) => request.pathname)).toEqual(['/episode'])

    const client = new Aria2SegmentClient(rpc, adapter)
    let releaseFirstAdd!: () => void
    const firstAddGate = new Promise<void>((resolveGate) => {
      releaseFirstAdd = resolveGate
      releasePendingAdd = resolveGate
    })
    let firstAddPending = false
    let holdFirstAdd = true
    const segmentAria2: SegmentAria2 = {
      addUri: async (uris, options) => {
        const gid = await client.addUri(uris, options)
        if (holdFirstAdd) {
          holdFirstAdd = false
          firstAddPending = true
          await firstAddGate
        }
        return gid
      },
      forceRemove: (gid) => client.forceRemove(gid),
      removeDownloadResult: (gid) => client.removeDownloadResult(gid),
      tellStatus: (gid) => client.tellStatus(gid),
      onComplete: (handler) => client.onComplete(handler),
      onError: (handler) => client.onError(handler),
    }
    const taskManager = new TaskManager()
    const persisted: string[] = []
    coordinator = new MediaTaskCoordinator({
      mediaMetaStore: new MediaMetaStoreImpl(path.join(root, 'metadata')),
      taskManager,
      activityRecorder: NOOP_TASK_ACTIVITY_RECORDER,
      eventBus: { emit() {} },
      publishTaskUpdate: () => {},
      publishTaskUpdateNow: () => {},
      resolveFfmpegBinaryPath: async () => FFMPEG as string,
      makeDownloader: (tmpDir) =>
        new SegmentDownloader({ aria2: segmentAria2, tmpDir, concurrency: 2 }),
      decryptor: new SegmentDecryptor(),
      assemble: assembleSegments,
      makeFfmpeg: () => new FfmpegService(),
      persist: async (task) => {
        persisted.push(task.id)
      },
      mkdtemp: () => fs.mkdtemp(path.join(root, 'segments-')),
      pickName: async (_dir, desired) => desired,
    })
    const fetchManifest = vi
      .fn()
      .mockRejectedValue(new Error('Inline HLS must not refetch its wrapper'))
    const pipeline = new HlsDashPipeline({ coordinator, fetchManifest })
    const { taskId } = await pipeline.dispatchResolved({
      taskId: 'plugin-hls-proof',
      saveDir,
      finalName: 'synthetic.mp4',
      sourceMeta: null,
      resolved,
    })
    await vi.waitFor(
      async () => {
        expect(firstAddPending).toBe(true)
        expect(
          requests.some((request) => request.pathname.endsWith('.ts'))
        ).toBe(true)
        const active = await rpc.tellActive(['completedLength'])
        expect(active.some((state) => Number(state.completedLength) > 0)).toBe(
          true
        )
      },
      { timeout: 10_000 }
    )
    const pause = coordinator.pause(taskId, (gid) => adapter.pauseTask(gid))
    releaseFirstAdd()
    expect(await pause).toBe(true)
    const pausedGids = coordinator.getActiveSegmentGids(taskId)
    expect(pausedGids).toHaveLength(2)
    const pausedStates = await Promise.all(
      pausedGids.map((gid) => rpc.tellStatus(gid))
    )
    expect(pausedStates.every((state) => state.status === 'paused')).toBe(true)
    const requestCount = requests.length
    const byteCounts = pausedStates.map((state) => state.completedLength)
    await delay(400)
    expect(requests).toHaveLength(requestCount)
    expect(
      (await Promise.all(pausedGids.map((gid) => rpc.tellStatus(gid)))).map(
        (state) => state.completedLength
      )
    ).toEqual(byteCounts)
    expect(taskManager.getAll()).toHaveLength(1)
    expect(taskManager.getById(taskId)?.kind).toBe(TaskKind.Hls)
    expect(
      await coordinator.resume(taskId, (gid) => adapter.resumeTask(gid))
    ).toBe(true)
    await vi.waitFor(
      () => {
        const task = taskManager.getById(taskId)
        expect(task?.errorMessage ?? '').toBe('')
        expect(task?.status).toBe(TaskStatus.Completed)
      },
      { timeout: 45_000, interval: 100 }
    )

    expect(fetchManifest).not.toHaveBeenCalled()
    expect(
      requests.filter((request) => request.pathname === '/episode')
    ).toHaveLength(1)
    expect(
      requests.some((request) => request.pathname === '/media/inline.m3u8')
    ).toBe(false)
    expect(
      requests
        .filter((request) => request.pathname.endsWith('.ts'))
        .every((request) => request.session === 'synthetic-media')
    ).toBe(true)
    expect(
      requests.filter((request) => request.pathname === '/media/key.bin')
    ).toEqual([
      expect.objectContaining({ authorization: 'Bearer synthetic-key' }),
    ])
    expect(new Set(persisted)).toEqual(new Set([taskId]))
    expect(
      await fs.readFile(
        path.join(root, 'metadata', taskId, 'video.m3u8'),
        'utf8'
      )
    ).toBe(playlist)
    const output = path.join(saveDir, 'synthetic.mp4')
    expect(existsSync(output)).toBe(true)
    expect(existsSync(`${output}.motrix`)).toBe(false)
    const probe = execFileSync(
      FFPROBE as string,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type',
        '-of',
        'csv=p=0',
        output,
      ],
      { windowsHide: true }
    ).toString()
    expect(probe).toContain('video')
    expect(probe).toContain('audio')
    execFileSync(
      FFMPEG as string,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-xerror',
        '-i',
        output,
        '-f',
        'null',
        '-',
      ],
      { windowsHide: true, timeout: 15_000 }
    )
    const segmentRequests = requests.filter((request) =>
      request.pathname.endsWith('.ts')
    )
    evidence = {
      ...evidence,
      status: 'proof-passed',
      runtime: { quickJs: true, engine: 'aria2', ffmpeg: true },
      source: {
        kind: 'synthetic-aes128-vod',
        wrappedManifestRequests: requests.filter(
          (request) => request.pathname === '/episode'
        ).length,
        hostManifestFetches: fetchManifest.mock.calls.length,
        segmentRequests: segmentRequests.length,
        uniqueSegments: new Set(
          segmentRequests.map((request) => request.pathname)
        ).size,
        keyRequests: requests.filter(
          (request) => request.pathname === '/media/key.bin'
        ).length,
      },
      task: {
        parentCount: taskManager.getAll().length,
        kind: taskManager.getById(taskId)?.kind,
        status: taskManager.getById(taskId)?.status,
        playlistPersisted: true,
      },
      pause: {
        pendingAddUri: firstAddPending,
        activeSegments: pausedGids.length,
        engineStatuses: pausedStates.map((state) => state.status),
        newRequestsDuringPause: 0,
        byteCountsStable: true,
      },
      output: {
        streamTypes: probe
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
        fullDecode: true,
        bytes: (await fs.stat(output)).size,
      },
    }
    await fs.writeFile(evidencePath, JSON.stringify(evidence, null, 2))
  }, 60_000)

  it('rejects resume after expiry without starting another engine request', async () => {
    if (!connection || !plugin)
      throw new Error('Fixture setup did not complete')
    await coordinator?.stopAndDrain()
    const { rpc, adapter } = connection
    const vm = plugin
    const resolve = makeResolveToHls(
      {
        entries: () => [{ manifest, enabled: true, origin: 'community' }],
      },
      {
        activate: async () => {},
        invokeCommand: (_id, command, args) => vm.callPlugin(command, args),
      }
    )
    const resolved = await resolve(`${baseUrl}/episode`)
    if (!resolved) throw new Error('The plugin did not return HLS input')
    const expiresAt = Date.now() + 2_000
    resolved.expiresAt = expiresAt
    resolved.requestPolicy.expiresAt = expiresAt
    const client = new Aria2SegmentClient(rpc, adapter)
    const taskManager = new TaskManager()
    coordinator = new MediaTaskCoordinator({
      mediaMetaStore: new MediaMetaStoreImpl(
        path.join(root, 'expiry-metadata')
      ),
      taskManager,
      activityRecorder: NOOP_TASK_ACTIVITY_RECORDER,
      eventBus: { emit() {} },
      publishTaskUpdate: () => {},
      publishTaskUpdateNow: () => {},
      resolveFfmpegBinaryPath: async () => FFMPEG as string,
      makeDownloader: (tmpDir) =>
        new SegmentDownloader({ aria2: client, tmpDir, concurrency: 1 }),
      decryptor: new SegmentDecryptor(),
      assemble: assembleSegments,
      makeFfmpeg: () => new FfmpegService(),
      persist: async () => {},
      mkdtemp: () => fs.mkdtemp(path.join(root, 'expired-segments-')),
      pickName: async (_dir, desired) => desired,
    })
    const pipeline = new HlsDashPipeline({
      coordinator,
      fetchManifest: async () => {
        throw new Error('Inline HLS must not refetch its wrapper')
      },
    })
    const requestsBeforeDispatch = requests.length
    const { taskId } = await pipeline.dispatchResolved({
      taskId: 'plugin-hls-expiry',
      saveDir,
      finalName: 'expired.mp4',
      sourceMeta: null,
      resolved,
    })
    const activeCoordinator = coordinator
    await vi.waitFor(
      () => {
        expect(activeCoordinator.getActiveSegmentGids(taskId)).toHaveLength(1)
        expect(
          requests
            .slice(requestsBeforeDispatch)
            .some((request) => request.pathname.endsWith('.ts'))
        ).toBe(true)
      },
      { timeout: 1_000 }
    )
    expect(
      await coordinator.pause(taskId, (gid) => adapter.pauseTask(gid))
    ).toBe(true)
    const requestsBeforeResume = requests.length
    await delay(Math.max(0, expiresAt - Date.now() + 20))
    const resumeGid = vi.fn((gid: string) => adapter.resumeTask(gid))
    await expect(coordinator.resume(taskId, resumeGid)).rejects.toMatchObject({
      code: 'auth-expired',
    })
    expect(resumeGid).not.toHaveBeenCalled()
    await vi.waitFor(
      () => {
        expect(taskManager.getById(taskId)?.status).toBe(TaskStatus.Error)
      },
      { timeout: 3_000 }
    )
    expect(requests).toHaveLength(requestsBeforeResume)
    expect(existsSync(path.join(saveDir, 'expired.mp4'))).toBe(false)
    evidence = {
      ...evidence,
      status: 'expiry-passed',
      expiryOnResume: {
        errorCode: 'auth-expired',
        engineResumeCalls: resumeGid.mock.calls.length,
        newRequests: requests.length - requestsBeforeResume,
        taskStatus: taskManager.getById(taskId)?.status,
      },
    }
    await fs.writeFile(evidencePath, JSON.stringify(evidence, null, 2))
  }, 10_000)

  it('rejects engine redirects before contacting a URI outside the granted path', async () => {
    if (!connection) throw new Error('Fixture setup did not complete')
    await coordinator?.stopAndDrain()
    const { rpc, adapter } = connection
    const client = new Aria2SegmentClient(rpc, adapter)
    const taskManager = new TaskManager()
    coordinator = new MediaTaskCoordinator({
      mediaMetaStore: new MediaMetaStoreImpl(
        path.join(root, 'redirect-metadata')
      ),
      taskManager,
      activityRecorder: NOOP_TASK_ACTIVITY_RECORDER,
      eventBus: { emit() {} },
      publishTaskUpdate: () => {},
      publishTaskUpdateNow: () => {},
      resolveFfmpegBinaryPath: async () => FFMPEG as string,
      makeDownloader: (tmpDir) =>
        new SegmentDownloader({ aria2: client, tmpDir, concurrency: 1 }),
      decryptor: new SegmentDecryptor(),
      assemble: assembleSegments,
      makeFfmpeg: () => new FfmpegService(),
      persist: async () => {},
      mkdtemp: () => fs.mkdtemp(path.join(root, 'redirect-segments-')),
      pickName: async (_dir, desired) => desired,
    })
    const pipeline = new HlsDashPipeline({
      coordinator,
      fetchManifest: async () => {
        throw new Error('Inline HLS must not refetch its wrapper')
      },
    })
    const { taskId } = await pipeline.dispatchResolved({
      taskId: 'plugin-hls-redirect',
      saveDir,
      finalName: 'redirected.mp4',
      sourceMeta: null,
      resolved: {
        kind: 'hls',
        playlist: '#EXTM3U\n#EXTINF:1,\nredirect.ts\n#EXT-X-ENDLIST\n',
        baseUrl: `${baseUrl}/media/inline.m3u8`,
        container: 'mp4',
        requestPolicy: { hostPermissions: ['http://127.0.0.1/media/*'] },
      },
    })
    await vi.waitFor(
      () => {
        expect(taskManager.getById(taskId)?.status).toBe(TaskStatus.Error)
      },
      { timeout: 10_000 }
    )
    const redirectRequests = requests.filter(
      (request) => request.pathname === '/media/redirect.ts'
    ).length
    const targetRequests = requests.filter(
      (request) => request.pathname === '/forbidden/target.ts'
    ).length
    expect(redirectRequests).toBeGreaterThan(0)
    expect(redirectRequests).toBeLessThanOrEqual(4)
    expect(targetRequests).toBe(0)
    expect(existsSync(path.join(saveDir, 'redirected.mp4'))).toBe(false)
    evidence = {
      ...evidence,
      status: 'passed',
      completedAt: new Date().toISOString(),
      redirectConfinement: {
        redirectRejected: true,
        redirectRequests,
        targetRequests,
        taskStatus: taskManager.getById(taskId)?.status,
      },
    }
    await fs.writeFile(evidencePath, JSON.stringify(evidence, null, 2))
  }, 15_000)
})
