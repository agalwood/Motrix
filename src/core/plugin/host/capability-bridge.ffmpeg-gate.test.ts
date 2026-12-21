// src/core/plugin/host/capability-bridge.ffmpeg-gate.test.ts
// Exercises CapabilityBridge.gateFfmpegOutput across all 5 ffmpeg launch
// methods (transcode, run, extractAudio, mergeStreams, generateThumbnail).

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { PluginManifest } from '@shared/types/plugin'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandsCapabilityHost } from '../capabilities/commands'
import { ConfigCapabilityHost } from '../capabilities/config'
import { CryptoCapabilityHost } from '../capabilities/crypto'
import type { FfmpegOpHandle } from '../capabilities/ffmpeg'
import { HttpCapabilityHost } from '../capabilities/http'
import type { CapabilityHost } from '../capabilities/interface'
import type { StorageCapabilityHost } from '../capabilities/storage'
import { StagedEffectStore } from '../hooks/staged-effects'
import { FfmpegStaging } from '../hooks/staging-dir'
import type { BridgeCallMessage } from './bridge-protocol'
import { CapabilityBridge } from './capability-bridge'

// ---------------------------------------------------------------------------
// Constants / fixtures
// ---------------------------------------------------------------------------

const PLUGIN_ID = 'test.ffmpeg.gate'
const SAVE_DIR = '/var/data/downloads/t-1'
const PS_ROOT = '/var/data/plugins/alice/storage'

const MANIFEST: PluginManifest = {
  manifestVersion: 1,
  id: PLUGIN_ID,
  name: 'FFmpeg Gate Test Plugin',
  version: '1.0.0',
  description: '',
  categories: [],
  engines: { motrix: '^1.0.0' },
  main: 'dist/plugin.js',
  permissions: ['ffmpeg'], // gate requires the capability permission
  activationEvents: [],
  contributes: {},
}

// ---------------------------------------------------------------------------
// Fake ffmpeg host — records calls without spawning processes
// ---------------------------------------------------------------------------

interface TranscodeCall {
  input: string
  output: string
}

interface FakeFfmpegHost {
  transcodeArgs: TranscodeCall[]
  transcode(opts: { input: string; output: string }): FfmpegOpHandle<{
    outputPath: string
  }>
  // Other methods needed by the interface — no-ops
  run(opts: { argv: string[]; outputPath: string }): FfmpegOpHandle<{
    outputPath: string
  }>
  extractAudio(opts: { input: string; output: string }): FfmpegOpHandle<{
    outputPath: string
  }>
  mergeStreams(opts: {
    videoInput: string
    audioInput: string
    output: string
  }): FfmpegOpHandle<{ outputPath: string }>
  generateThumbnail(opts: { input: string; output: string }): FfmpegOpHandle<{
    outputPath: string
  }>
  probe(opts: { path: string }): Promise<unknown>
}

function makeNoopHandle(outputPath: string): FfmpegOpHandle<{
  outputPath: string
}> {
  const result = Promise.resolve({ outputPath })
  const progress = (async function* () {})() as AsyncIterable<never>
  return {
    id: 'fake-op-id',
    result,
    progress,
    abort() {},
  }
}

function makeFakeFfmpegHost(): FakeFfmpegHost {
  const fake: FakeFfmpegHost = {
    transcodeArgs: [],
    transcode(opts) {
      fake.transcodeArgs.push({ input: opts.input, output: opts.output })
      return makeNoopHandle(opts.output)
    },
    run(opts) {
      return makeNoopHandle(opts.outputPath)
    },
    extractAudio(opts) {
      return makeNoopHandle(opts.output)
    },
    mergeStreams(opts) {
      return makeNoopHandle(opts.output)
    },
    generateThumbnail(opts) {
      return makeNoopHandle(opts.output)
    },
    probe() {
      return Promise.resolve({ durationMs: 0, streams: [] })
    },
  }
  return fake
}

/**
 * A fake ffmpeg host where the four launch methods throw if called.
 * Used by the "gate applies to all launch methods" tests to prove the
 * gate rejects before the method is ever reached.
 */
function makeFfmpegHostThatMustNotBeCalled(): FakeFfmpegHost {
  function mustNotCall(name: string): never {
    throw new Error(
      `ffmpeg.${name} should not have been called — gate should have rejected`
    )
  }
  return {
    transcodeArgs: [],
    transcode() {
      return mustNotCall('transcode')
    },
    run() {
      return mustNotCall('run')
    },
    extractAudio() {
      return mustNotCall('extractAudio')
    },
    mergeStreams() {
      return mustNotCall('mergeStreams')
    },
    generateThumbnail() {
      return mustNotCall('generateThumbnail')
    },
    probe() {
      return Promise.resolve({ durationMs: 0, streams: [] })
    },
  }
}

// ---------------------------------------------------------------------------
// Minimal capability host factory
// ---------------------------------------------------------------------------

function buildMinimalCapabilityHost(
  fakeFfmpeg: FakeFfmpegHost
): CapabilityHost {
  const logNoop = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }

  const crypto = new CryptoCapabilityHost()
  const commands = new CommandsCapabilityHost()
  const memStore = new Map<string, unknown>()

  const storage = {
    get: vi.fn(async (pluginId: string, key: string) => {
      const val = memStore.get(`${pluginId}:${key}`)
      return { value: val, version: val !== undefined ? 1 : 0 }
    }),
    set: vi.fn(async (pluginId: string, key: string, value: unknown) => {
      memStore.set(`${pluginId}:${key}`, value)
      return { version: 1 }
    }),
    compareAndSet: vi.fn(async () => ({ version: 1 })),
    delete: vi.fn(async () => ({ deleted: true })),
    keys: vi.fn(async () => []),
  } as unknown as StorageCapabilityHost

  const notify = { available: true, show: vi.fn(async () => {}) }

  const metadataHost = {
    get: vi.fn(async () => null),
    has: vi.fn(async () => false),
    getAll: vi.fn(async () => ({})),
    keys: vi.fn(async () => []),
    set: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  }

  const httpStub = new HttpCapabilityHost()

  const storageBaseDir = mkdtempSync(path.join(tmpdir(), 'mbr-ffgate-store-'))
  const fsStorage = {
    read: vi.fn(async () => new Uint8Array()),
    write: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
    list: vi.fn(async () => []),
    stat: vi.fn(async () => ({ size: 0, mtime: new Date() })),
    exists: vi.fn(async () => false),
    readText: vi.fn(async () => ''),
    writeText: vi.fn(async () => {}),
    baseDir: storageBaseDir,
  }

  const configHost = new ConfigCapabilityHost({
    pluginId: PLUGIN_ID,
    readValues: () => ({}),
    schemaDefaults: {},
    secretFields: new Set<string>(),
  })

  const cookieJarStub = {
    cookieHeader: () => '',
    captureFromResponseHeaders: () => {},
  }

  return {
    createLog: () => logNoop,
    getTail: () => [],
    clearLog: () => {},
    setLogVerbose: () => {},
    isLogVerbose: () => false,
    getLogState: () => ({ verbose: false, expiresAt: null }),
    subscribeLog: () => () => {},
    appSnapshot: () => ({
      version: '2.5.0',
      platform: process.platform as 'darwin' | 'win32' | 'linux',
      runtime: 'server' as const,
      locale: 'en-US',
      arch: process.arch as 'x64' | 'arm64',
    }),
    i18nSnapshot: () => ({
      language: 'en-US',
      dir: 'ltr' as const,
      currentDict: {},
      fallbackDict: {},
    }),
    setLocale: () => {},
    onLocaleChange: () => () => {},
    flush: async () => {},
    http: httpStub,
    fsTaskFor: (saveDir, filePath) =>
      ({ saveDir, filePath }) as unknown as ReturnType<
        CapabilityHost['fsTaskFor']
      >,
    fsStorageFor: () =>
      fsStorage as unknown as ReturnType<CapabilityHost['fsStorageFor']>,
    pluginStorageRootFor: () => storageBaseDir,
    storage: storage as unknown as CapabilityHost['storage'],
    metadata: metadataHost as unknown as CapabilityHost['metadata'],
    crypto,
    configFor: () => configHost,
    lifecycle: null as unknown as CapabilityHost['lifecycle'],
    commands,
    notify: notify as unknown as CapabilityHost['notify'],
    ffmpeg: fakeFfmpeg as unknown as CapabilityHost['ffmpeg'],
    secrets: null as unknown as CapabilityHost['secrets'],
    cookieJarFor: () =>
      cookieJarStub as unknown as ReturnType<CapabilityHost['cookieJarFor']>,
  }
}

// ---------------------------------------------------------------------------
// Bridge + worker helpers (mirror phase.test.ts pattern)
// ---------------------------------------------------------------------------

let _stubWorkerPath: string | undefined
function getStubWorkerPath(): string {
  if (_stubWorkerPath) return _stubWorkerPath
  const dir = mkdtempSync(path.join(tmpdir(), 'mbr-ffgate-worker-'))
  const file = path.join(dir, 'stub.cjs')
  writeFileSync(
    file,
    `const { parentPort } = require('worker_threads');
     parentPort && parentPort.on('message', () => {});`
  )
  _stubWorkerPath = file
  return file
}

interface BridgeWithSpy {
  bridge: CapabilityBridge
  posted: unknown[]
}

function makeBridge(
  capHost: CapabilityHost,
  manifest: PluginManifest = MANIFEST
): BridgeWithSpy {
  const posted: unknown[] = []
  const bridge = new CapabilityBridge(
    {
      pluginId: PLUGIN_ID,
      manifest,
      bundleSource: '',
      capabilityHost: capHost,
      workerScriptPath: getStubWorkerPath(),
      heapMB: 32,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    },
    {}
  )
  const w = (bridge as unknown as Record<string, any>).worker
  const origPost = w.postMessage.bind(w)
  w.postMessage = (msg: unknown) => {
    posted.push(msg)
    origPost(msg)
  }
  return { bridge, posted }
}

function makeCall(
  capability: string,
  method: string,
  args: unknown[]
): BridgeCallMessage {
  return { type: 'call', id: 99, capability, method, args }
}

function lastPosted(posted: unknown[]): unknown {
  if (posted.length === 0) throw new Error('posted array is empty')
  return posted[posted.length - 1]
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CapabilityBridge ffmpeg gate — transcode', () => {
  let fakeHost: FakeFfmpegHost
  let capHost: CapabilityHost

  beforeEach(async () => {
    fakeHost = makeFakeFfmpegHost()
    capHost = buildMinimalCapabilityHost(fakeHost)
    // Give the worker a tick to initialise so posted captures only test msgs.
    await new Promise((r) => setTimeout(r, 5))
  })

  // ── 1. rejects saveDir output in beforeCreate ───────────────────────────
  it('beforeCreate: saveDir output → destination_phase_disallowed', async () => {
    const { bridge, posted } = makeBridge(capHost)
    await new Promise((r) => setTimeout(r, 5))
    posted.length = 0

    const staged = new StagedEffectStore()
    bridge.setHookContext({
      fsTaskHost: capHost.fsTaskFor(SAVE_DIR, `${SAVE_DIR}/file.bin`),
      taskId: 'task-gate-1',
      phase: 'beforeCreate',
      staged,
      role: 'enrich',
      saveDir: SAVE_DIR,
      pluginStorageRoot: PS_ROOT,
    })

    const outputPath = path.join(SAVE_DIR, 'out.mp4')
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [
        { input: '/tmp/source.mp4', output: outputPath },
      ])
    )

    const resp = lastPosted(posted) as { ok: boolean; error: { code: string } }
    expect(resp.ok).toBe(false)
    expect(resp.error.code).toBe('plugin.ffmpeg.destination_phase_disallowed')
    // ffmpeg.transcode must NOT have been invoked
    expect(fakeHost.transcodeArgs).toHaveLength(0)

    bridge.clearHookContext()
    await bridge.dispose()
  })

  // ── 2. rejects saveDir output in afterComplete ──────────────────────────
  it('afterComplete: saveDir output → destination_phase_disallowed', async () => {
    const { bridge, posted } = makeBridge(capHost)
    await new Promise((r) => setTimeout(r, 5))
    posted.length = 0

    const staged = new StagedEffectStore()
    bridge.setHookContext({
      fsTaskHost: capHost.fsTaskFor(SAVE_DIR, `${SAVE_DIR}/file.bin`),
      taskId: 'task-gate-2',
      phase: 'afterComplete',
      staged,
      role: 'enrich',
      saveDir: SAVE_DIR,
      pluginStorageRoot: PS_ROOT,
    })

    const outputPath = path.join(SAVE_DIR, 'out.mp4')
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [
        { input: '/tmp/source.mp4', output: outputPath },
      ])
    )

    const resp = lastPosted(posted) as { ok: boolean; error: { code: string } }
    expect(resp.ok).toBe(false)
    expect(resp.error.code).toBe('plugin.ffmpeg.destination_phase_disallowed')
    expect(fakeHost.transcodeArgs).toHaveLength(0)

    bridge.clearHookContext()
    await bridge.dispose()
  })

  // ── 3. rejects saveDir output in onError ───────────────────────────────
  it('onError: saveDir output → destination_phase_disallowed', async () => {
    const { bridge, posted } = makeBridge(capHost)
    await new Promise((r) => setTimeout(r, 5))
    posted.length = 0

    const staged = new StagedEffectStore()
    bridge.setHookContext({
      fsTaskHost: capHost.fsTaskFor(SAVE_DIR, `${SAVE_DIR}/file.bin`),
      taskId: 'task-gate-3',
      phase: 'onError',
      staged,
      role: 'enrich',
      saveDir: SAVE_DIR,
      pluginStorageRoot: PS_ROOT,
    })

    const outputPath = path.join(SAVE_DIR, 'out.mp4')
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [
        { input: '/tmp/source.mp4', output: outputPath },
      ])
    )

    const resp = lastPosted(posted) as { ok: boolean; error: { code: string } }
    expect(resp.ok).toBe(false)
    expect(resp.error.code).toBe('plugin.ffmpeg.destination_phase_disallowed')
    expect(fakeHost.transcodeArgs).toHaveLength(0)

    bridge.clearHookContext()
    await bridge.dispose()
  })

  // ── 4. redirects saveDir output to staging in beforeFinalize + calls assertQuota ─
  it('beforeFinalize + staging: saveDir output is redirected to canonical staging dir and assertQuota runs', async () => {
    const { bridge, posted } = makeBridge(capHost)
    await new Promise((r) => setTimeout(r, 5))
    posted.length = 0

    const workRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'ffgate-4-')))
    const saveDir = path.join(workRoot, 'downloads')
    const pluginsDir = path.join(workRoot, 'plugins')
    const psRoot = path.join(pluginsDir, PLUGIN_ID, 'storage')
    mkdirSync(saveDir, { recursive: true })
    mkdirSync(psRoot, { recursive: true })
    const taskFile = path.join(saveDir, 'file.bin')
    writeFileSync(taskFile, 'media-bytes')

    const staged = new StagedEffectStore()
    const staging = new FfmpegStaging({
      pluginsDir,
      taskId: 'task-gate-4',
      pluginId: PLUGIN_ID,
      saveDir,
      quotaBytes: 4 * 1024 ** 3,
    })
    const quotaSpy = vi.spyOn(staging, 'assertQuota')

    bridge.setHookContext({
      fsTaskHost: capHost.fsTaskFor(saveDir, taskFile),
      taskId: 'task-gate-4',
      phase: 'beforeFinalize',
      staged,
      role: 'enrich',
      saveDir,
      pluginStorageRoot: psRoot,
      staging,
    })

    const outputPath = path.join(saveDir, 'out.mp4')
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [{ input: taskFile, output: outputPath }])
    )

    const resp = lastPosted(posted) as { ok: boolean; result: { opId: string } }
    expect(resp.ok).toBe(true)
    expect(typeof resp.result.opId).toBe('string')
    expect(quotaSpy).toHaveBeenCalledOnce()

    expect(fakeHost.transcodeArgs).toHaveLength(1)
    expect(fakeHost.transcodeArgs[0]?.output).toBe(
      path.join(staging.dir, 'out.mp4')
    )
    expect(fakeHost.transcodeArgs[0]?.output).not.toBe(outputPath)

    bridge.clearHookContext()
    await bridge.dispose()
  })

  // ── 5. allows pluginStorage output in any phase without staging ─────────
  it('beforeCreate: pluginStorage output passes through with canonical path without staging', async () => {
    const { bridge, posted } = makeBridge(capHost)
    await new Promise((r) => setTimeout(r, 5))
    posted.length = 0

    const workRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'ffgate-5-')))
    const saveDir = path.join(workRoot, 'downloads')
    const pluginsDir = path.join(workRoot, 'plugins')
    const psRoot = path.join(pluginsDir, PLUGIN_ID, 'storage')
    mkdirSync(saveDir, { recursive: true })
    mkdirSync(psRoot, { recursive: true })
    const storageInput = path.join(psRoot, 'source.mp4')
    writeFileSync(storageInput, 'storage-bytes')

    const staged = new StagedEffectStore()
    const staging = new FfmpegStaging({
      pluginsDir,
      taskId: 'task-gate-5',
      pluginId: PLUGIN_ID,
      saveDir,
      quotaBytes: 4 * 1024 ** 3,
    })
    const ensureSpy = vi.spyOn(staging, 'ensureDir')

    bridge.setHookContext({
      fsTaskHost: capHost.fsTaskFor(saveDir, path.join(saveDir, 'file.bin')),
      taskId: 'task-gate-5',
      phase: 'beforeCreate',
      staged,
      role: 'enrich',
      saveDir,
      pluginStorageRoot: psRoot,
      staging,
    })

    // Output goes to plugin storage root — allowed in any phase
    const outputPath = path.join(psRoot, 'cache', 'out.mp4')
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [
        { input: storageInput, output: outputPath },
      ])
    )

    const resp = lastPosted(posted) as { ok: boolean; result: { opId: string } }
    expect(resp.ok).toBe(true)
    expect(typeof resp.result.opId).toBe('string')
    expect(ensureSpy).not.toHaveBeenCalled()

    expect(fakeHost.transcodeArgs).toHaveLength(1)
    expect(fakeHost.transcodeArgs[0]?.output).toBe(outputPath)

    bridge.clearHookContext()
    await bridge.dispose()
  })

  // ── 7. GHSA-59h2-j577-hpph 红队回归：全面阻断 idle 越权、跨文件窃密与 symlink 逃逸 ─
  it('blocks idle ffmpeg.run, idle host writes, sibling task-dir reads, protocol URIs, and symlink escapes', async () => {
    const workRoot = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'ffgate-sec-'))
    )
    const saveDir = path.join(workRoot, 'downloads')
    const pluginsDir = path.join(workRoot, 'plugins')
    const psRoot = path.join(pluginsDir, PLUGIN_ID, 'storage')
    const outsideDir = path.join(workRoot, 'outside')
    mkdirSync(saveDir, { recursive: true })
    mkdirSync(psRoot, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const taskFile = path.join(saveDir, 'current.mp4')
    const siblingSecret = path.join(saveDir, 'tax-2026.pdf')
    const outsideSecret = path.join(outsideDir, 'zshrc')
    const storageInput = path.join(psRoot, 'valid.mp4')
    writeFileSync(taskFile, 'task-video')
    writeFileSync(siblingSecret, 'secret-tax')
    writeFileSync(outsideSecret, 'shell-rc')
    writeFileSync(storageInput, 'valid-video')
    symlinkSync(outsideSecret, path.join(psRoot, 'escape-read.mp4'))
    symlinkSync(outsideDir, path.join(psRoot, 'escape-dir'))

    const { bridge, posted } = makeBridge({
      ...capHost,
      pluginStorageRootFor: () => psRoot,
    })
    await new Promise((r) => setTimeout(r, 5))
    posted.length = 0

    // 1) idle 阶段调用 ffmpeg.run 必须返回 plugin.capability.unavailable
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'run', [
        {
          outputPath: 'allowed.mp4',
          argv: ['-i', storageInput, '-y', outsideSecret],
        },
      ])
    )
    expect(lastPosted(posted)).toMatchObject({
      ok: false,
      error: { code: 'plugin.capability.unavailable' },
    })

    // 2) idle 阶段试图写入宿主机任意路径必须被拦截
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [
        { input: storageInput, output: outsideSecret },
      ])
    )
    expect(lastPosted(posted)).toMatchObject({
      ok: false,
      error: { code: 'plugin.ffmpeg.destination_phase_disallowed' },
    })

    // 3) idle 阶段通过 symlink 逃逸写入宿主机必须被拦截
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [
        {
          input: storageInput,
          output: path.join(psRoot, 'escape-dir', 'pwn.sh'),
        },
      ])
    )
    expect(lastPosted(posted)).toMatchObject({
      ok: false,
      error: { code: 'plugin.ffmpeg.destination_phase_disallowed' },
    })

    // 4) idle 阶段读取宿主机文件、symlink 逃逸文件或 http:// SSRF 必须被拦截
    for (const badInput of [
      outsideSecret,
      path.join(psRoot, 'escape-read.mp4'),
      'http://127.0.0.1:18888/payload.padded',
      `concat:${storageInput}|${outsideSecret}`,
    ]) {
      await bridge.dispatchCall(
        makeCall('ffmpeg', 'probe', [{ path: badInput }])
      )
      expect(lastPosted(posted)).toMatchObject({
        ok: false,
        error: { code: 'plugin.ffmpeg.input_disallowed' },
      })
    }

    // 5) beforeFinalize 阶段禁止跨文件读取 saveDir 中的其他无关敏感文件
    const staged = new StagedEffectStore()
    const staging = new FfmpegStaging({
      pluginsDir,
      taskId: 'task-sec-1',
      pluginId: PLUGIN_ID,
      saveDir,
      quotaBytes: 4 * 1024 ** 3,
    })
    bridge.setHookContext({
      fsTaskHost: capHost.fsTaskFor(saveDir, taskFile),
      taskId: 'task-sec-1',
      phase: 'beforeFinalize',
      staged,
      role: 'enrich',
      saveDir,
      pluginStorageRoot: psRoot,
      staging,
    })
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'probe', [{ path: siblingSecret }])
    )
    expect(lastPosted(posted)).toMatchObject({
      ok: false,
      error: { code: 'plugin.ffmpeg.input_disallowed' },
    })
    // 但当前任务授权单文件必须可读
    await bridge.dispatchCall(makeCall('ffmpeg', 'probe', [{ path: taskFile }]))
    expect(lastPosted(posted)).toMatchObject({ ok: true })

    expect(fakeHost.transcodeArgs).toHaveLength(0)
    bridge.clearHookContext()
    await bridge.dispose()
  })

  // ── 6. rejects "other" output paths with destination_phase_disallowed ──
  it('any phase: output outside saveDir and pluginStorage → destination_phase_disallowed', async () => {
    const { bridge, posted } = makeBridge(capHost)
    await new Promise((r) => setTimeout(r, 5))
    posted.length = 0

    const staged = new StagedEffectStore()
    bridge.setHookContext({
      fsTaskHost: capHost.fsTaskFor(SAVE_DIR, `${SAVE_DIR}/file.bin`),
      taskId: 'task-gate-6',
      phase: 'beforeFinalize',
      staged,
      role: 'enrich',
      saveDir: SAVE_DIR,
      pluginStorageRoot: PS_ROOT,
    })

    // Output goes to some unrelated directory — not saveDir, not pluginStorage
    const outputPath = '/etc/malicious/out.mp4'
    await bridge.dispatchCall(
      makeCall('ffmpeg', 'transcode', [
        { input: '/tmp/source.mp4', output: outputPath },
      ])
    )

    const resp = lastPosted(posted) as { ok: boolean; error: { code: string } }
    expect(resp.ok).toBe(false)
    expect(resp.error.code).toBe('plugin.ffmpeg.destination_phase_disallowed')
    expect(fakeHost.transcodeArgs).toHaveLength(0)

    bridge.clearHookContext()
    await bridge.dispose()
  })
})

// ---------------------------------------------------------------------------
// Gate applies identically to all launch methods — these tests prove the
// gate fires for each method by routing a saveDir-output call in
// afterComplete and asserting the must-not-call sentinel was never reached.
// ---------------------------------------------------------------------------

describe('CapabilityBridge ffmpeg gate — all launch methods', () => {
  let capHost: CapabilityHost

  beforeEach(async () => {
    // Use the "must not be called" fake so the tests fail loudly if the gate
    // passes control through to the ffmpeg host instead of rejecting.
    capHost = buildMinimalCapabilityHost(makeFfmpegHostThatMustNotBeCalled())
    await new Promise((r) => setTimeout(r, 5))
  })

  const otherMethods = [
    {
      method: 'extractAudio',
      argShape: { input: '/in.webm', output: `${SAVE_DIR}/out.aac` },
    },
    {
      method: 'mergeStreams',
      argShape: {
        videoInput: '/v.mp4',
        audioInput: '/a.aac',
        output: `${SAVE_DIR}/merged.mp4`,
      },
    },
    {
      method: 'generateThumbnail',
      argShape: { input: '/in.mp4', output: `${SAVE_DIR}/thumb.jpg` },
    },
  ] as const

  for (const { method, argShape } of otherMethods) {
    it(`${method}: saveDir output in afterComplete → destination_phase_disallowed`, async () => {
      const { bridge, posted } = makeBridge(capHost)
      await new Promise((r) => setTimeout(r, 5))
      posted.length = 0

      const staged = new StagedEffectStore()
      bridge.setHookContext({
        fsTaskHost: capHost.fsTaskFor(SAVE_DIR, `${SAVE_DIR}/file.bin`),
        taskId: `t-${method}`,
        phase: 'afterComplete',
        staged,
        role: 'enrich',
        saveDir: SAVE_DIR,
        pluginStorageRoot: PS_ROOT,
      })

      await bridge.dispatchCall(makeCall('ffmpeg', method, [argShape]))

      const resp = lastPosted(posted) as {
        ok: boolean
        error: { code: string }
      }
      expect(resp.ok).toBe(false)
      expect(resp.error.code).toBe('plugin.ffmpeg.destination_phase_disallowed')

      bridge.clearHookContext()
      await bridge.dispose()
    })
  }
})
