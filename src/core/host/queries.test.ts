import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TaskActivityService, type TaskActivityStore } from '@core/activity'
import { createTaskInspectorActivityQuery } from '@core/inspector-activity'
import { ErrorCode } from '@shared/errors'
import { Queries } from '@shared/protocol/queries'
import { makeDownloadTask } from '@test-utils/task'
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
    let pluginsDir: string

    beforeEach(async () => {
      vi.useFakeTimers()
      vi.setSystemTime(NOW)
      pluginsDir = await mkdtemp(path.join(tmpdir(), 'core-command-graph-'))
    })

    afterEach(async () => {
      vi.useRealTimers()
      await rm(pluginsDir, { recursive: true, force: true })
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
    it('distinguishes a moved output from an unavailable check and detects its return', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'motrix-check-file-test-'))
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

      try {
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
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
  })
})
