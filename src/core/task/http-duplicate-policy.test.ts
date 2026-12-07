import { ErrorCode } from '@shared/errors'
import {
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import type { CreateTaskDeps } from './create-task-handler'
import { handleCreateTask } from './create-task-handler'
import {
  HttpDuplicateConflictError,
  inspectHttpDuplicate,
} from './http-duplicate-policy'

describe('inspectHttpDuplicate', () => {
  it('ignores removed tasks and different directories or filenames', () => {
    const tasks = [
      makeDownloadTask({
        id: 'removed',
        saveDir: '/downloads',
        finalName: 'archive.zip',
        status: TaskStatus.Removed,
      }),
      makeDownloadTask({
        id: 'other-dir',
        saveDir: '/other',
        finalName: 'archive.zip',
        status: TaskStatus.Error,
      }),
      makeDownloadTask({
        id: 'other-name',
        saveDir: '/downloads',
        finalName: 'other.zip',
        status: TaskStatus.Error,
      }),
    ]

    expect(
      inspectHttpDuplicate(tasks, {
        finalName: 'archive.zip',
        saveDir: '/downloads',
      })
    ).toEqual({ action: 'create' })
  })

  it('marks failed HTTP/FTP tasks as resumable', () => {
    const failed = makeDownloadTask({
      id: 'err-1',
      name: 'archive.zip',
      finalName: 'archive.zip',
      saveDir: '/downloads',
      type: TaskType.Http,
      status: TaskStatus.Error,
    })

    expect(
      inspectHttpDuplicate([failed], {
        finalName: 'archive.zip',
        saveDir: '/downloads',
      })
    ).toEqual({
      action: 'resume',
      existingTask: failed,
      conflict: {
        reason: 'same-file-different-source',
        existingTaskId: 'err-1',
        existingTaskName: 'archive.zip',
        existingTaskStatus: TaskStatus.Error,
        canResume: true,
        canCreateCopy: true,
      },
    })
  })

  it('marks completed tasks as non-resumable conflicts', () => {
    const completed = makeDownloadTask({
      id: 'done-1',
      name: 'archive.zip',
      finalName: 'archive.zip',
      saveDir: '/downloads',
      type: TaskType.Http,
      status: TaskStatus.Completed,
    })

    expect(
      inspectHttpDuplicate([completed], {
        finalName: 'archive.zip',
        saveDir: '/downloads',
      })
    ).toEqual({
      action: 'conflict',
      conflict: {
        reason: 'completed-file-exists',
        existingTaskId: 'done-1',
        existingTaskName: 'archive.zip',
        existingTaskStatus: TaskStatus.Completed,
        canResume: false,
        canCreateCopy: true,
      },
    })
  })

  it('prefers active conflict over failed task on the same destination', () => {
    const active = makeDownloadTask({
      id: 'active-1',
      name: 'archive.zip',
      finalName: 'archive.zip',
      saveDir: '/downloads',
      type: TaskType.Http,
      status: TaskStatus.Downloading,
    })
    const failed = makeDownloadTask({
      id: 'err-1',
      name: 'archive.zip',
      finalName: 'archive.zip',
      saveDir: '/downloads',
      type: TaskType.Http,
      status: TaskStatus.Error,
    })

    expect(
      inspectHttpDuplicate([failed, active], {
        finalName: 'archive.zip',
        saveDir: '/downloads',
      })
    ).toEqual({
      action: 'conflict',
      conflict: {
        reason: 'same-file-different-source',
        existingTaskId: 'active-1',
        existingTaskName: 'archive.zip',
        existingTaskStatus: TaskStatus.Downloading,
        canResume: false,
        canCreateCopy: true,
      },
    })
  })
})

function makeResumeDeps(existingTasks: ReturnType<typeof makeDownloadTask>[]): {
  deps: CreateTaskDeps
  createDownload: ReturnType<typeof vi.fn>
  forceRemoveTask: ReturnType<typeof vi.fn>
  removeDownloadResult: ReturnType<typeof vi.fn>
  persistTask: ReturnType<typeof vi.fn>
  setTask: ReturnType<typeof vi.fn>
} {
  const createDownload = vi.fn(async () => '0123456789abcdef')
  const forceRemoveTask = vi.fn(async () => undefined)
  const removeDownloadResult = vi.fn(async () => undefined)
  const persistTask = vi.fn(async () => undefined)
  const setTask = vi.fn()
  const taskMap = new Map(existingTasks.map((t) => [t.id, t]))

  const deps: CreateTaskDeps = {
    adapter: {
      getCapabilities: () => ({ ftp: true }),
      createDownload,
      forceRemoveTask,
      removeDownloadResult,
    } as unknown as CreateTaskDeps['adapter'],
    taskManager: {
      getAll: () => [...taskMap.values()],
      getById: (id: string) => taskMap.get(id),
      set: (id: string, task: (typeof existingTasks)[number]) => {
        setTask(id, task)
        taskMap.set(id, task)
      },
      add: vi.fn(),
      remove: vi.fn(() => true),
      reserveEngineTaskId: vi.fn(),
      releaseEngineTaskIdReservation: vi.fn(() => true),
      retireEngineTaskIdReservation: vi.fn(() => true),
      setReservedEngineTaskOwner: vi.fn(),
    } as unknown as CreateTaskDeps['taskManager'],
    settingsManager: {
      getApp: () => ({
        defaultSaveDir: '/downloads',
        detectHttpDuplicates: true,
      }),
      getEngine: () => ({
        performanceProfile: 'balanced',
        maxConnectionPerServer: 16,
        userAgent: 'MotrixTest',
      }),
      getProxy: () => ({ enabled: false }),
    } as unknown as CreateTaskDeps['settingsManager'],
    finalNamePicker: {
      pick: vi.fn(async (_dir: string, name: string) => name),
    } as unknown as CreateTaskDeps['finalNamePicker'],
    torrentMetaStore: {
      persist: vi.fn(),
      read: vi.fn(),
      remove: vi.fn(),
    } as unknown as CreateTaskDeps['torrentMetaStore'],
    activityRecorder: {
      recordSubmitted: vi.fn(),
    } as unknown as CreateTaskDeps['activityRecorder'],
    publishTaskUpdate: vi.fn(),
    persistTask,
    eventBus: { emit: vi.fn() } as unknown as CreateTaskDeps['eventBus'],
    directResourceProxyPolicy:
      undefined as unknown as CreateTaskDeps['directResourceProxyPolicy'],
    createEngineTaskId: () => '0123456789abcdef',
  }

  return {
    deps,
    createDownload,
    forceRemoveTask,
    removeDownloadResult,
    persistTask,
    setTask,
  }
}

describe('HTTP duplicate detection and resume in handleCreateTask', () => {
  it('throws HttpDuplicateConflictError when detectHttpDuplicates is enabled and bypasses with create-copy', async () => {
    const failedTask = makeDownloadTask({
      id: 'err-1',
      engineTaskId: 'gid-old',
      name: 'file.bin',
      finalName: 'file.bin',
      saveDir: '/downloads',
      diskPath: '/downloads/file.bin.motrix',
      finalPath: '/downloads/file.bin',
      status: TaskStatus.Error,
      type: TaskType.Http,
      kind: TaskKind.Direct,
    })
    const { deps, createDownload } = makeResumeDeps([failedTask])

    await expect(
      handleCreateTask(
        {
          type: 'http',
          uris: ['https://example.com/file.bin?token=2'],
          saveDir: '/downloads',
          headers: [],
        },
        deps
      )
    ).rejects.toBeInstanceOf(HttpDuplicateConflictError)
    expect(createDownload).not.toHaveBeenCalled()

    const copyResult = await handleCreateTask(
      {
        type: 'http',
        uris: ['https://example.com/file.bin?token=2'],
        saveDir: '/downloads',
        headers: [],
        duplicatePolicy: 'create-copy',
      },
      deps
    )
    expect(copyResult.taskId).not.toBe('err-1')
    expect(createDownload).toHaveBeenCalledOnce()
  })

  it('resumes an errored HTTP task in place with updated URL, headers, cookies, and clears error fields', async () => {
    const failedTask = makeDownloadTask({
      id: 'err-1',
      engineTaskId: 'gid-old',
      name: 'file.bin',
      finalName: 'file.bin',
      saveDir: '/downloads',
      diskPath: '/downloads/file.bin.motrix',
      finalPath: '/downloads/file.bin',
      status: TaskStatus.Error,
      errorCode: 'HTTP_403' as never,
      errorMessage: 'Forbidden',
      finishedAt: 1000,
      type: TaskType.Http,
      kind: TaskKind.Direct,
      instances: [
        {
          instanceId: 'primary:err-1',
          motrixId: 'err-1',
          gid: 'gid-old',
          phase: TaskInstancePhase.HttpDownload,
          status: TaskStatus.Error,
          progress: 50,
          totalBytes: 1000,
          downloadedBytes: 500,
          uploadedBytes: 0,
          diskPath: '/downloads/file.bin.motrix',
          transitionPhase: TransitionPhase.Idle,
          uris: ['https://example.com/file.bin?token=expired'],
          uriHash: null,
          payload: {},
          createdAt: 100,
          updatedAt: 200,
        },
      ],
    })
    const { deps, createDownload, persistTask } = makeResumeDeps([failedTask])

    const cookies = [
      {
        name: 'session',
        value: 'fresh',
        domain: 'example.com',
        path: '/',
        secure: true,
      },
    ]
    const result = await handleCreateTask(
      {
        type: 'http',
        uris: ['https://example.com/file.bin?token=fresh'],
        saveDir: '/downloads',
        headers: [{ name: 'Authorization', value: 'Bearer fresh' }],
        resumeExistingTaskId: 'err-1',
      },
      deps,
      { cookies }
    )

    expect(result).toEqual({
      outcome: 'created',
      taskId: 'err-1',
      gid: '0123456789abcdef',
    })
    expect(createDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        gid: '0123456789abcdef',
        uris: ['https://example.com/file.bin?token=fresh'],
        saveDir: '/downloads',
        filename: 'file.bin.motrix',
        headers: { Authorization: 'Bearer fresh' },
        cookies,
        resumePolicy: 'sequential-prefix',
      })
    )
    expect(persistTask).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'err-1',
        engineTaskId: '0123456789abcdef',
        status: TaskStatus.Downloading,
        errorCode: null,
        errorMessage: null,
        finishedAt: null,
      })
    )
  })

  it('refuses resuming a completed HTTP task and rolls back on engine dispatch failure', async () => {
    const completedTask = makeDownloadTask({
      id: 'done-1',
      status: TaskStatus.Completed,
      type: TaskType.Http,
      instances: [
        {
          instanceId: 'primary:done-1',
          motrixId: 'done-1',
          gid: 'gid-done',
          phase: TaskInstancePhase.HttpDownload,
          status: TaskStatus.Completed,
          progress: 100,
          totalBytes: 1000,
          downloadedBytes: 1000,
          uploadedBytes: 0,
          diskPath: '/downloads/file.bin',
          transitionPhase: TransitionPhase.Idle,
          uris: ['https://example.com/file.bin'],
          uriHash: null,
          payload: {},
          createdAt: 100,
          updatedAt: 200,
        },
      ],
    })
    const { deps } = makeResumeDeps([completedTask])

    await expect(
      handleCreateTask(
        {
          type: 'http',
          uris: ['https://example.com/file.bin'],
          saveDir: '/downloads',
          headers: [],
          resumeExistingTaskId: 'done-1',
        },
        deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.TaskNotRetryable })

    const failedTask = makeDownloadTask({
      id: 'err-1',
      engineTaskId: 'gid-old',
      saveDir: '/downloads',
      diskPath: '/downloads/file.bin.motrix',
      status: TaskStatus.Error,
      type: TaskType.Http,
      instances: [
        {
          instanceId: 'primary:err-1',
          motrixId: 'err-1',
          gid: 'gid-old',
          phase: TaskInstancePhase.HttpDownload,
          status: TaskStatus.Error,
          progress: 0,
          totalBytes: 0,
          downloadedBytes: 0,
          uploadedBytes: 0,
          diskPath: '/downloads/file.bin.motrix',
          transitionPhase: TransitionPhase.Idle,
          uris: ['https://example.com/file.bin?token=1'],
          uriHash: null,
          payload: {},
          createdAt: 100,
          updatedAt: 200,
        },
      ],
    })
    const rollbackEnv = makeResumeDeps([failedTask])
    rollbackEnv.createDownload.mockRejectedValueOnce(new Error('engine down'))

    await expect(
      handleCreateTask(
        {
          type: 'http',
          uris: ['https://example.com/file.bin?token=2'],
          saveDir: '/downloads',
          headers: [],
          resumeExistingTaskId: 'err-1',
        },
        rollbackEnv.deps
      )
    ).rejects.toThrow('engine down')
    expect(rollbackEnv.deps.taskManager.getById('err-1')?.status).toBe(
      TaskStatus.Error
    )
  })
})
