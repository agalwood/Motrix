import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { TaskActivityService, type TaskActivityStore } from '@core/activity'
import { createTaskInspectorActivityQuery } from '@core/inspector-activity'
import { ErrorCode } from '@shared/errors'
import { Queries } from '@shared/protocol/queries'
import { DEFAULT_ENGINE_SETTINGS } from '@shared/schemas/engine-settings'
import { publicEngineSettingsSchema } from '@shared/schemas/public-engine-settings'
import { makeDefaultBtExtension, TaskType } from '@shared/types/task'
import { generalSettingsSnapshot } from '@test-utils/general-settings'
import { makeDownloadTask } from '@test-utils/task'
import { manageTempDirs } from '@test-utils/temp-dir'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCoreQueryHandlers, type CoreQueryContext } from './queries'

const NOW = 1_800_000_000_000
const WINDOW_MS = 24 * 60 * 60 * 1000
const TRANSFER_PARAMS = {
  dayStartMs: NOW - WINDOW_MS,
  dayEndMs: NOW,
}
const TRANSFER_SNAPSHOT = {
  today: {
    downloadBytes: '1200',
    uploadBytes: '300',
    totalBytes: '1500',
    startedAt: TRANSFER_PARAMS.dayStartMs,
    endsAt: TRANSFER_PARAMS.dayEndMs,
    coverageStartedAt: TRANSFER_PARAMS.dayStartMs,
  },
  allTime: {
    downloadBytes: '9007199254740993',
    uploadBytes: '7',
    totalBytes: '9007199254741000',
    startedAt: TRANSFER_PARAMS.dayStartMs - WINDOW_MS,
    coverageStartedAt: TRANSFER_PARAMS.dayStartMs - WINDOW_MS,
  },
  updatedAt: NOW - 1_000,
  accuracy: 'estimated' as const,
}
const ACTIVITY_PARAMS = {
  days: [
    {
      dateKey: '2027-01-15',
      fromMs: NOW - WINDOW_MS,
      toMs: NOW,
    },
  ],
}
const ACTIVITY_SNAPSHOT = {
  generation: 'activity-generation',
  revision: 4,
  coverage: {
    trackingStartedAt: NOW - 2 * WINDOW_MS,
    coverageGapAt: null,
  },
  days: [
    {
      dateKey: '2027-01-15',
      submitted: 3,
      downloadCompleted: 2,
      recoveredDownloadCompleted: 1,
    },
  ],
}
const COMMAND_GRAPH_RECORDS = [
  {
    ts: NOW - 2_000,
    type: 'command.invoke',
    caller: 'plugin.source',
    callee: 'plugin.target',
    commandId: 'plugin.target.run',
    argsSize: 2,
    resultSize: 4,
    durMs: 3,
    depth: 1,
    ok: true,
  },
  {
    ts: NOW - 1_000,
    type: 'command.invoke',
    caller: 'plugin.source',
    callee: 'plugin.target',
    commandId: 'plugin.target.run',
    argsSize: 2,
    resultSize: 4,
    durMs: 5,
    depth: 1,
    ok: true,
  },
]

function serializeCommandGraphRecords(): string {
  return `${COMMAND_GRAPH_RECORDS.map((record) => JSON.stringify(record)).join(
    '\n'
  )}\n`
}

describe('buildCoreQueryHandlers', () => {
  describe('GetTransferStats', () => {
    it('delegates the exact day bounds and preserves the runtime snapshot', async () => {
      const transferStats = {
        snapshot: vi.fn(() => TRANSFER_SNAPSHOT),
      }
      const handlers = buildCoreQueryHandlers({
        transferStats,
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetTransferStats]?.(TRANSFER_PARAMS)
      ).resolves.toBe(TRANSFER_SNAPSHOT)
      expect(transferStats.snapshot).toHaveBeenCalledOnce()
      expect(transferStats.snapshot).toHaveBeenCalledWith(TRANSFER_PARAMS)
    })

    it('propagates invalid-bound errors to the caller', async () => {
      const error = new RangeError('Transfer range must align to UTC buckets')
      const transferStats = {
        snapshot: vi.fn(() => {
          throw error
        }),
      }
      const handlers = buildCoreQueryHandlers({
        transferStats,
      } as unknown as CoreQueryContext)
      const invalidParams = {
        dayStartMs: TRANSFER_PARAMS.dayStartMs + 1,
        dayEndMs: TRANSFER_PARAMS.dayEndMs + 1,
      }

      await expect(
        handlers[Queries.GetTransferStats]?.(invalidParams)
      ).rejects.toBe(error)
      expect(transferStats.snapshot).toHaveBeenCalledWith(invalidParams)
    })
  })

  describe('GetTaskActivity', () => {
    it('validates and delegates the local-day boundaries', async () => {
      const taskActivityService = {
        snapshot: vi.fn(() => ACTIVITY_SNAPSHOT),
      }
      const handlers = buildCoreQueryHandlers({
        taskActivityService,
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetTaskActivity]?.(ACTIVITY_PARAMS)
      ).resolves.toBe(ACTIVITY_SNAPSHOT)
      expect(taskActivityService.snapshot).toHaveBeenCalledOnce()
      expect(taskActivityService.snapshot).toHaveBeenCalledWith(ACTIVITY_PARAMS)
    })

    it('rejects malformed input before reaching the store', async () => {
      const store = { snapshot: vi.fn() }
      const taskActivityService = new TaskActivityService(
        store as unknown as TaskActivityStore,
        { emit: vi.fn() }
      )
      const handlers = buildCoreQueryHandlers({
        taskActivityService,
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetTaskActivity]?.({
          days: [{ ...ACTIVITY_PARAMS.days[0], dateKey: '2027-1-15' }],
        })
      ).rejects.toThrow()
      expect(store.snapshot).not.toHaveBeenCalled()
    })

    it('propagates service read failures to the caller', async () => {
      const error = new Error('activity read unavailable')
      const taskActivityService = {
        snapshot: vi.fn(() => {
          throw error
        }),
      }
      const handlers = buildCoreQueryHandlers({
        taskActivityService,
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetTaskActivity]?.(ACTIVITY_PARAMS)
      ).rejects.toBe(error)
    })
  })

  describe('GetTaskDetail & GetTaskSpeedHistory & GetTaskInspectorActivity', () => {
    it('returns the task by id and null when absent', async () => {
      const task = { id: 't1' }
      const handlers = buildCoreQueryHandlers({
        taskManager: {
          getById: vi.fn((id: string) => (id === 't1' ? task : undefined)),
        },
      } as unknown as CoreQueryContext)

      await expect(handlers[Queries.GetTaskDetail]?.('t1')).resolves.toBe(task)
      await expect(
        handlers[Queries.GetTaskDetail]?.('missing')
      ).resolves.toBeNull()
    })

    it('returns task speed history with the requested limit', async () => {
      const snapshot = vi.fn(() => [{ t: 1, down: 10, up: 2 }])
      const handlers = buildCoreQueryHandlers({
        taskSpeedHistoryStore: { snapshot },
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetTaskSpeedHistory]?.({ taskId: 'task-1', limit: 30 })
      ).resolves.toEqual([{ t: 1, down: 10, up: 2 }])
      expect(snapshot).toHaveBeenCalledWith('task-1', 30)
    })

    it('delegates inspector activity snapshot and surfaces TaskNotFound', async () => {
      const snapshot = vi.fn(() => ({ taskId: 'task-1', revision: 8 }))
      const handlers = buildCoreQueryHandlers({
        taskInspectorActivityRuntime: { snapshot },
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetTaskInspectorActivity]?.({ taskId: 'task-1' })
      ).resolves.toEqual({ taskId: 'task-1', revision: 8 })
      expect(snapshot).toHaveBeenCalledWith({ taskId: 'task-1' })

      const realFacadeHandlers = buildCoreQueryHandlers({
        taskInspectorActivityRuntime: createTaskInspectorActivityQuery({
          snapshot: () => null,
        }),
      } as unknown as CoreQueryContext)

      await expect(
        realFacadeHandlers[Queries.GetTaskInspectorActivity]?.({
          taskId: 'missing',
        })
      ).rejects.toMatchObject({
        code: ErrorCode.TaskNotFound,
        message: 'Task not found: missing',
      })
    })
  })

  describe('GetPluginCommandGraph', () => {
    const tempDirs = manageTempDirs('core-command-graph-')
    let pluginsDir: string

    beforeEach(async () => {
      vi.useFakeTimers()
      vi.setSystemTime(NOW)
      pluginsDir = await tempDirs.create()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('returns the normalized command graph DTO', async () => {
      const auditDir = path.join(pluginsDir, '_audit')
      await mkdir(auditDir)
      await writeFile(
        path.join(auditDir, 'command-invokes.ndjson'),
        serializeCommandGraphRecords()
      )
      const handlers = buildCoreQueryHandlers({
        pluginsDir,
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetPluginCommandGraph]?.()
      ).resolves.toEqual({
        edges: [
          {
            sourcePluginId: 'plugin.source',
            targetPluginId: 'plugin.target',
            commandId: 'plugin.target.run',
            calls: 2,
            lastCalledAt: NOW - 1_000,
          },
        ],
        cutoff: NOW - WINDOW_MS,
        generatedAt: NOW,
        truncated: false,
      })
    })

    it('returns an empty complete graph when the audit directory is missing', async () => {
      const handlers = buildCoreQueryHandlers({
        pluginsDir,
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetPluginCommandGraph]?.()
      ).resolves.toEqual({
        edges: [],
        cutoff: NOW - WINDOW_MS,
        generatedAt: NOW,
        truncated: false,
      })
    })
  })

  describe('GetPluginLogState', () => {
    it('returns host expiry and rejects invalid plugin requests', async () => {
      const state = { verbose: true, expiresAt: 3_610_000 }
      const getLogState = vi.fn(() => state)
      const handlers = buildCoreQueryHandlers({
        capabilityHost: { getLogState },
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetPluginLogState]?.({ pluginId: 'alice.demo' })
      ).resolves.toEqual(state)
      expect(getLogState).toHaveBeenCalledWith('alice.demo')
      getLogState.mockClear()

      for (const payload of [null, {}, { pluginId: '' }]) {
        await expect(
          handlers[Queries.GetPluginLogState]?.(payload)
        ).rejects.toThrow()
      }
      expect(getLogState).not.toHaveBeenCalled()
    })
  })

  describe('CheckTaskFileExists', () => {
    const tempDirs = manageTempDirs('motrix-check-file-test-')

    it('distinguishes a moved output from an unavailable check and detects its return', async () => {
      const root = await tempDirs.create()
      const finalPath = path.join(root, 'output.txt')
      const movedPath = path.join(root, 'moved.txt')

      const taskManager = {
        getById: vi.fn((id: string) => {
          if (id === 'output') {
            return makeDownloadTask({ id, finalPath, diskPath: movedPath })
          }
          if (id === 'invalid') {
            return makeDownloadTask({ id, finalPath: 'output.txt' })
          }
          if (id === 'directory') {
            return makeDownloadTask({ id, finalPath: '', diskPath: root })
          }
          return undefined
        }),
      }

      const handlers = buildCoreQueryHandlers({
        taskManager,
      } as unknown as CoreQueryContext)

      const check = (taskId: string) =>
        handlers[Queries.CheckTaskFileExists]?.({ taskId })

      await writeFile(finalPath, 'hello')
      await expect(check('output')).resolves.toEqual({ exists: true })
      await rename(finalPath, movedPath)
      await expect(check('output')).resolves.toEqual({ exists: false })
      await rename(movedPath, finalPath)
      await expect(check('output')).resolves.toEqual({ exists: true })
      await expect(check('directory')).resolves.toEqual({ exists: true })
      for (const taskId of ['invalid', 'unknown']) {
        await expect(check(taskId)).resolves.toEqual({
          exists: false,
          unavailable: true,
        })
      }
      await expect(check('')).rejects.toThrow()
    })
  })

  describe('shared settings, tasks, engine, GeoIP and plugin queries', () => {
    it('validates and delegates GetGeneralSettingsDraft & GetDirectoryPreferences', async () => {
      const snapshot = generalSettingsSnapshot({
        favorites: ['/saved'],
        recent: [],
      })
      const preferences = { favorites: ['/saved/missing'], recent: ['/prev'] }
      const getGeneralSettingsSnapshot = vi.fn(() => snapshot)
      const getApp = vi.fn(() => ({
        directoryPreferences: preferences,
        private: 'not forwarded',
      }))
      const handlers = buildCoreQueryHandlers({
        settingsManager: { getGeneralSettingsSnapshot, getApp },
      } as unknown as CoreQueryContext)

      await expect(
        handlers[Queries.GetGeneralSettingsDraft]?.({ extra: true })
      ).resolves.toEqual({ ok: false, error: { code: 'invalidPath' } })
      expect(getGeneralSettingsSnapshot).not.toHaveBeenCalled()
      await expect(
        handlers[Queries.GetGeneralSettingsDraft]?.({})
      ).resolves.toEqual({ ok: true, value: snapshot })

      await expect(
        handlers[Queries.GetDirectoryPreferences]?.({ extra: true })
      ).resolves.toEqual({ ok: false, error: { code: 'invalidPath' } })
      expect(getApp).not.toHaveBeenCalled()
      await expect(
        handlers[Queries.GetDirectoryPreferences]?.({})
      ).resolves.toEqual({ ok: true, value: preferences })
    })

    it('returns committed locale, active settings file location, and tracker sync status', async () => {
      const settings = {
        app: { language: 'system' },
        engine: DEFAULT_ENGINE_SETTINGS,
      }
      const exposed = publicEngineSettingsSchema.parse(settings.engine)
      let resolved = 'fr'
      const getSyncStatus = vi.fn(() => 'probing')
      const handlers = buildCoreQueryHandlers({
        settingsManager: {
          get: () => settings,
          getFilePath: () => '/custom profile/settings.json',
        },
        getResolvedLanguage: () => resolved,
        trackerManager: { getSyncStatus },
      } as unknown as CoreQueryContext)

      await expect(handlers[Queries.GetSettings]?.()).resolves.toEqual({
        ...settings,
        engine: exposed,
        resolvedLanguage: 'fr',
      })
      resolved = 'zh-CN'
      await expect(handlers[Queries.GetSettings]?.()).resolves.toEqual({
        ...settings,
        engine: exposed,
        resolvedLanguage: 'zh-CN',
      })
      expect(settings.engine).toHaveProperty('sqlite3DbPath')
      expect(exposed).not.toHaveProperty('sqlite3DbPath')
      await expect(
        handlers[Queries.GetSettingsFileLocation]?.()
      ).resolves.toEqual({ path: '/custom profile/settings.json' })
      await expect(handlers[Queries.GetTrackerSyncStatus]?.()).resolves.toBe(
        'probing'
      )
    })

    it('hydrates slim ListTasks, awaits startup readiness for task queries', async () => {
      const bt = makeDefaultBtExtension({
        trackers: ['udp://tracker.example:80/announce'],
        announceList: [['udp://tracker.example:80/announce']],
        magnetUri: 'magnet:?xt=urn:btih:abc',
        peers: 7,
      })
      const task = makeDownloadTask({ id: 't1', type: TaskType.Bt, bt })
      const original = structuredClone(task)
      let release!: () => void
      const ready = new Promise<void>((resolve) => {
        release = resolve
      })
      const taskManager = {
        getAll: vi.fn(() => [task]),
        getById: vi.fn((id: string) => (id === 't1' ? task : undefined)),
      }
      const inspectorSnapshot = vi.fn(() => ({ taskId: 't1', revision: 8 }))
      const handlers = buildCoreQueryHandlers({
        taskManager,
        taskInspectorActivityRuntime: { snapshot: inspectorSnapshot },
        waitForTasksReady: () => ready,
      } as unknown as CoreQueryContext)

      const listP = handlers[Queries.ListTasks]?.()
      const detailP = handlers[Queries.GetTaskDetail]?.('t1')
      const inspectorP = handlers[Queries.GetTaskInspectorActivity]?.({
        taskId: 't1',
      })
      await Promise.resolve()
      expect(taskManager.getAll).not.toHaveBeenCalled()
      expect(taskManager.getById).not.toHaveBeenCalled()
      expect(inspectorSnapshot).not.toHaveBeenCalled()

      release()
      await expect(listP).resolves.toEqual([
        {
          ...task,
          bt: { ...bt, trackers: [], announceList: [], magnetUri: null },
        },
      ])
      await expect(detailP).resolves.toEqual(original)
      await expect(inspectorP).resolves.toEqual({ taskId: 't1', revision: 8 })
      expect(task).toEqual(original)
    })

    it('delegates GetEngineDiagnostics, GetTaskPieces, GeoIP, peers, and plugin grants', async () => {
      const diagnostics = { state: 'failed' }
      const supervisor = {
        diagnose: vi
          .fn()
          .mockResolvedValueOnce(diagnostics)
          .mockRejectedValueOnce(new Error('diagnostics unavailable')),
      }
      const task = makeDownloadTask({ id: 'task-bt', engineTaskId: 'gid-bt' })
      const getTaskPieces = vi.fn().mockResolvedValue({
        pieceLength: 1_048_576,
        numPieces: 8,
        bitfield: 'c0',
      })
      const getTaskPeers = vi.fn().mockResolvedValue([
        {
          id: '1.2.3.4:6881',
          ip: '1.2.3.4',
          port: 6881,
          client: null,
          clientVersion: null,
          progress: 0.5,
          downSpeed: 1024,
          upSpeed: 0,
          seeder: false,
          amChoking: false,
          peerChoking: true,
        },
      ])
      const geoStatus = { enabled: true, hasDatabase: true, loaded: true }
      const lookupCountry = vi.fn(() => ({
        code: 'US',
        name: 'United States',
      }))
      const pluginGrants = {
        getGrants: vi.fn(async () => ({ notify: 'granted' })),
        listAllGrants: vi.fn(async () => ({
          'test.plugin': { notify: 'granted' },
        })),
      }

      const handlers = buildCoreQueryHandlers({
        supervisor,
        taskManager: {
          getAll: vi.fn(() => [task]),
          getById: vi.fn(() => task),
        },
        engineAdapter: { getTaskPieces, getTaskPeers },
        geoipManager: {
          getStatus: vi.fn(() => geoStatus),
          isEnabled: vi.fn(() => true),
          lookupCountry,
        },
        pluginGrants,
      } as unknown as CoreQueryContext)

      await expect(handlers[Queries.GetEngineDiagnostics]?.()).resolves.toBe(
        diagnostics
      )
      await expect(handlers[Queries.GetEngineDiagnostics]?.()).rejects.toThrow(
        'diagnostics unavailable'
      )
      await expect(
        handlers[Queries.GetTaskPieces]?.({ taskId: 'task-bt' })
      ).resolves.toEqual({
        pieceLength: 1_048_576,
        numPieces: 8,
        bitfield: 'c0',
      })
      expect(getTaskPieces).toHaveBeenCalledWith('gid-bt')
      await expect(handlers[Queries.GetGeoIPStatus]?.()).resolves.toBe(
        geoStatus
      )
      await expect(
        handlers[Queries.GetTaskPeers]?.({ taskId: 'task-bt' })
      ).resolves.toEqual([
        expect.objectContaining({
          ip: '1.2.3.4',
          country: { code: 'US', name: 'United States' },
        }),
      ])
      await expect(
        handlers[Queries.GetPluginGrants]?.('test.plugin')
      ).resolves.toEqual({ notify: 'granted' })
      await expect(handlers[Queries.ListPluginGrants]?.()).resolves.toEqual({
        'test.plugin': { notify: 'granted' },
      })
    })
  })
})
