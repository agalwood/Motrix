import { createTaskInspectorActivityQuery } from '@core/inspector-activity'
import { FfmpegCapabilityHost } from '@core/plugin/capabilities/ffmpeg'
import { ErrorCode } from '@shared/errors'
import { PROTOCOL_ENVELOPE_VERSION } from '@shared/protocol/errors'
import { Queries } from '@shared/protocol/queries'
import { makeTaskInspectorActivitySnapshot } from '@test-utils/task-inspector-activity'
import { ipcMain } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MainProcessWorkCoordinator } from '../main-process-work-coordinator'
import { makeElectronFfmpegDetect } from '../plugin/ffmpeg-detect-electron'
import type { QueryContext } from './queries'
import { buildQueryHandlers, registerQueryHandlers } from './queries'

const ipcMocks = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
  defaultResolveProxy: vi.fn(),
  systemProxySession: {
    setProxy: vi.fn(),
    forceReloadProxyConfig: vi.fn(),
    resolveProxy: vi.fn(),
  },
  fromPartition: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: ipcMocks.handle,
    removeHandler: ipcMocks.removeHandler,
  },
  session: {
    defaultSession: { resolveProxy: ipcMocks.defaultResolveProxy },
    fromPartition: ipcMocks.fromPartition.mockReturnValue(
      ipcMocks.systemProxySession
    ),
  },
}))

vi.mock('./trusted-ipc', () => ({
  registerTrustedIpcHandler: (
    channel: string,
    listener: (...args: unknown[]) => unknown
  ) => ipcMocks.handle(channel, listener),
}))

vi.mock('../plugin/ffmpeg-detect-electron', () => ({
  makeElectronFfmpegDetect: vi.fn(() => async () => ({
    active: null,
    candidates: [],
  })),
}))

const mockedFfmpegFactory = vi.mocked(makeElectronFfmpegDetect)

describe('buildQueryHandlers', () => {
  it('returns FFmpeg installation state without accepting renderer paths', async () => {
    const handlers = buildQueryHandlers({
      userDataDir: '/fixture',
    } as QueryContext)
    await expect(
      handlers[Queries.GetFfmpegInstallStatus]?.()
    ).resolves.toMatchObject({ phase: 'idle' })
    await expect(
      handlers[Queries.GetFfmpegInstallStatus]?.({ userDataDir: '/other' })
    ).rejects.toThrow()
  })
  it('does not register server-only directory location queries in Electron', () => {
    const handlers = buildQueryHandlers({} as unknown as QueryContext)
    expect(handlers[Queries.ListServerDirectoryLocations]).toBeUndefined()
  })

  it('reads the OS proxy through an isolated system-mode session', async () => {
    ipcMocks.systemProxySession.setProxy.mockResolvedValue(undefined)
    ipcMocks.systemProxySession.forceReloadProxyConfig.mockResolvedValue(
      undefined
    )
    ipcMocks.systemProxySession.resolveProxy.mockResolvedValue(
      'PROXY 10.0.0.1:8080'
    )
    const handlers = buildQueryHandlers({} as QueryContext)

    await expect(handlers[Queries.GetSystemProxy]?.()).resolves.toEqual({
      protocol: 'http',
      host: '10.0.0.1',
      port: 8080,
    })
    expect(ipcMocks.fromPartition).toHaveBeenCalledWith(
      'motrix-system-proxy-probe',
      { cache: false }
    )
    expect(ipcMocks.systemProxySession.setProxy).toHaveBeenCalledWith({
      mode: 'system',
    })
    expect(
      ipcMocks.systemProxySession.forceReloadProxyConfig
    ).toHaveBeenCalledOnce()
    expect(ipcMocks.systemProxySession.resolveProxy).toHaveBeenCalledWith(
      'https://example.com'
    )
    expect(ipcMocks.defaultResolveProxy).not.toHaveBeenCalled()
  })

  it('delegates CLI status to the shared singleton service', async () => {
    const status = { phase: 'ready', installCommand: 'npm install -g x' }
    const cliToolService = {
      getStatus: vi.fn().mockResolvedValue(status),
    }
    const handlers = buildQueryHandlers({
      cliToolService,
    } as unknown as QueryContext)

    await expect(handlers[Queries.GetCliToolStatus]?.()).resolves.toBe(status)
    expect(cliToolService.getStatus).toHaveBeenCalledOnce()
  })

  it('keeps a query waiting on startup inside the shutdown drain', async () => {
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    const coordinator = new MainProcessWorkCoordinator()
    const snapshot = vi.fn(() => makeTaskInspectorActivitySnapshot('task-1', 8))
    const dispose = registerQueryHandlers({
      taskInspectorActivityRuntime: { snapshot },
      waitForTasksReady: () => ready,
      trackAsyncWork: <T>(operation: () => Promise<T>) =>
        coordinator.run(operation),
      settingsManager: { get: vi.fn() },
      userDataDir: '/data',
    } as unknown as QueryContext)
    const registration = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(
        ([channel]) => channel === Queries.GetTaskInspectorActivity
      )

    const result = registration?.[1]({} as never, { taskId: 'task-1' })
    const drain = coordinator.stopAndDrain()
    let drained = false
    void drain.then(() => {
      drained = true
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(snapshot).not.toHaveBeenCalled()
    expect(drained).toBe(false)

    release()
    await expect(result).resolves.toMatchObject({ ok: true })
    await drain
    expect(snapshot).toHaveBeenCalledOnce()
    dispose()
  })
})

describe('registerQueryHandlers — inspector error envelope', () => {
  beforeEach(() => {
    vi.mocked(ipcMain.handle).mockClear()
  })

  it('catches before Electron serializes AppError', async () => {
    const dispose = registerQueryHandlers({
      taskInspectorActivityRuntime: createTaskInspectorActivityQuery({
        snapshot: () => null,
      }),
      settingsManager: { get: vi.fn() },
      userDataDir: '/data',
    } as unknown as QueryContext)
    const registration = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(
        ([channel]) => channel === Queries.GetTaskInspectorActivity
      )
    expect(registration).toBeDefined()
    const handler = registration?.[1]
    const value = await handler?.({} as never, { taskId: 'missing' })
    expect(value).toEqual({
      protocol: PROTOCOL_ENVELOPE_VERSION,
      ok: false,
      error: {
        code: ErrorCode.TaskNotFound,
        message: 'Task not found: missing',
      },
    })

    dispose()
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(
      Queries.GetTaskInspectorActivity
    )
  })

  it.each([
    { label: 'zero arguments', args: [] },
    {
      label: 'extra arguments',
      args: [{ taskId: 'task-1' }, { poison: true }],
    },
  ])('rejects $label before invoking the Activity reader', async ({ args }) => {
    const snapshot = vi.fn(() => ({ revision: 1 }))
    const dispose = registerQueryHandlers({
      taskInspectorActivityRuntime: { snapshot },
      settingsManager: { get: vi.fn() },
      userDataDir: '/data',
    } as unknown as QueryContext)
    const registration = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(
        ([channel]) => channel === Queries.GetTaskInspectorActivity
      )
    const handler = registration?.[1]

    const value = await handler?.({} as never, ...args)

    expect(value).toMatchObject({
      protocol: PROTOCOL_ENVELOPE_VERSION,
      ok: false,
      error: { code: ErrorCode.IpcInvalidPayload },
    })
    expect(snapshot).not.toHaveBeenCalled()
    dispose()
  })

  it('maps a poisoned Activity success DTO before Electron serialization', async () => {
    const poisoned = makeTaskInspectorActivitySnapshot('task-1') as ReturnType<
      typeof makeTaskInspectorActivitySnapshot
    > & {
      self?: unknown
    }
    poisoned.self = poisoned
    const dispose = registerQueryHandlers({
      taskInspectorActivityRuntime: { snapshot: () => poisoned },
      settingsManager: { get: vi.fn() },
      userDataDir: '/data',
    } as unknown as QueryContext)
    const registration = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(
        ([channel]) => channel === Queries.GetTaskInspectorActivity
      )

    const value = await registration?.[1]({} as never, { taskId: 'task-1' })

    expect(value).toEqual({
      protocol: PROTOCOL_ENVELOPE_VERSION,
      ok: false,
      error: {
        code: ErrorCode.EngineProtocolError,
        message: 'Request failed',
      },
    })
    dispose()
  })
})

describe('GetUpdateState handler', () => {
  it('returns the latest update-manager snapshot', async () => {
    const state = { phase: 'idle', currentVersion: '2.0.0' }
    const updateManager = { getState: vi.fn(() => state) }
    const handlers = buildQueryHandlers({
      updateManager,
    } as unknown as QueryContext)

    await expect(handlers[Queries.GetUpdateState]?.()).resolves.toBe(state)
    expect(updateManager.getState).toHaveBeenCalledOnce()
  })
})

describe('GetTaskBtTracker handler', () => {
  it('delegates to engineAdapter.getTaskBtTracker', async () => {
    const engineAdapter = {
      getTaskBtTracker: vi.fn().mockResolvedValue(['http://a']),
    }
    const handlers = buildQueryHandlers({
      engineAdapter,
    } as unknown as QueryContext)
    const result = await handlers[Queries.GetTaskBtTracker]?.({
      engineGid: 'gid-1',
    })
    expect(engineAdapter.getTaskBtTracker).toHaveBeenCalledWith('gid-1')
    expect(result).toEqual(['http://a'])
  })
})

describe('GetFfmpegDetection handler', () => {
  beforeEach(() => {
    mockedFfmpegFactory.mockClear()
  })

  it('does not let an older detection replace a newer unavailable result', async () => {
    const oldResult = {
      active: { path: '/old/ffmpeg', version: '7.0' },
      candidates: [],
    }
    let finish!: (result: typeof oldResult) => void
    const probe = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValueOnce({ active: null, candidates: [] })
    mockedFfmpegFactory.mockReturnValueOnce(probe)
    const ffmpeg = new FfmpegCapabilityHost({ detect: { available: false } })
    const ctx = {
      settingsManager: {},
      userDataDir: '/data',
      capabilityHost: { ffmpeg },
    } as unknown as QueryContext
    const handlers = buildQueryHandlers(ctx)
    const old = handlers[Queries.GetFfmpegDetection]?.()
    await handlers[Queries.GetFfmpegDetection]?.()
    finish(oldResult)
    await old
    expect(ffmpeg.available).toBe(false)
  })

  it('returns the enriched detection result from the factory', async () => {
    const fakeDetection = {
      active: { path: '/u/ffmpeg', version: '6.0.1' },
      candidates: [
        {
          kind: 'manual' as const,
          path: '/u/ffmpeg',
          state: 'active' as const,
          version: '6.0.1',
        },
        {
          kind: 'userData' as const,
          path: '/d/binaries/ffmpeg',
          state: 'missing' as const,
        },
        { kind: 'env' as const, path: null, state: 'unconfigured' as const },
        {
          kind: 'path' as const,
          path: 'ffmpeg',
          state: 'available' as const,
          version: '4.0',
        },
      ],
    }
    mockedFfmpegFactory.mockReturnValueOnce(async () => fakeDetection)

    const settingsManager = {
      get: vi.fn(() => ({ media: { ffmpegBinaryPath: '/u/ffmpeg' } })),
    }
    const ffmpeg = new FfmpegCapabilityHost({ detect: { available: false } })
    const ctx = {
      capabilityHost: { ffmpeg },
      settingsManager,
      userDataDir: '/data',
    } as unknown as QueryContext

    const handlers = buildQueryHandlers(ctx)
    const result = await handlers[Queries.GetFfmpegDetection]?.()
    expect(result).toEqual(fakeDetection)
    expect(ffmpeg.available).toBe(true)
    expect(ffmpeg.version).toBe(fakeDetection.active.version)
    expect(mockedFfmpegFactory).toHaveBeenCalledWith({
      settingsManager,
      userDataDir: '/data',
    })
  })
})
