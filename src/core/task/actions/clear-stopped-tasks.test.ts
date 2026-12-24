import { Events } from '@shared/protocol/events'
import type { DownloadTask, TaskInstance } from '@shared/types/task'
import {
  TaskInstancePhase,
  TaskStatus,
  TransitionPhase,
} from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import type { ClearStoppedTasksDeps } from './clear-stopped-tasks'
import { clearStoppedTasks } from './clear-stopped-tasks'

function instance(taskId: string, gid: string, index: number): TaskInstance {
  return {
    instanceId: `${taskId}-instance-${index}`,
    motrixId: taskId,
    gid,
    phase: TaskInstancePhase.HttpDownload,
    status: TaskStatus.Completed,
    progress: 1,
    totalBytes: 1,
    downloadedBytes: 1,
    uploadedBytes: 0,
    diskPath: '',
    transitionPhase: TransitionPhase.Idle,
    uris: [],
    uriHash: null,
    payload: {},
    createdAt: 1,
    updatedAt: 1,
  }
}

function task(
  id: string,
  status: TaskStatus,
  options: { engineTaskId?: string; instanceGids?: string[] } = {}
): DownloadTask {
  const engineTaskId = options.engineTaskId ?? `gid-${id}`
  return makeDownloadTask({
    id,
    engineTaskId,
    status,
    instances: (options.instanceGids ?? []).map((gid, index) =>
      instance(id, gid, index)
    ),
  })
}

function createDeps(initial: readonly DownloadTask[]) {
  const tasks = new Map(initial.map((item) => [item.id, item]))
  const taskManager = {
    getAll: vi.fn(() => [...tasks.values()]),
    getById: vi.fn((id: string) => tasks.get(id)),
    remove: vi.fn((id: string) => tasks.delete(id)),
  }
  const eventBus = {
    emit: vi.fn(),
  }
  const deps = {
    taskManager,
    adapter: {
      getTaskStatus: vi.fn<(id: string) => Promise<DownloadTask | null>>(
        async () => null
      ),
      forceRemoveTask: vi.fn(async () => undefined),
      removeDownloadResults: vi.fn<
        (gids: readonly string[]) => Promise<PromiseSettledResult<void>[]>
      >(async (gids) =>
        gids.map(() => ({ status: 'fulfilled' as const, value: undefined }))
      ),
    },
    db: {
      deleteTasks: vi.fn(),
    },
    taskPersistence: {
      runExclusivePersistence: vi.fn(
        async (operation: () => unknown | Promise<unknown>) => operation()
      ) as unknown as ClearStoppedTasksDeps['taskPersistence']['runExclusivePersistence'],
    },
    eventBus,
    log: {
      info: vi.fn(),
      warn: vi.fn(),
    },
    // Spy pass-through: the action must force one immediate flush; the
    // pass-through keeps the legacy eventBus.emit payload assertions valid.
    publishTaskUpdateNow: vi.fn(() =>
      eventBus.emit(Events.TaskUpdated, taskManager.getAll())
    ),
    deleteParentTasks: vi.fn(
      async (
        _taskIds: readonly string[],
        deleteParents: () => void | Promise<void>
      ) => deleteParents()
    ),
  } satisfies ClearStoppedTasksDeps

  return { deps, tasks }
}

describe('clearStoppedTasks', () => {
  it.each([
    'active',
    'different-path',
    'different-source',
    'different-terminal-path',
    'still-paused',
    'offline',
  ])(
    'keeps an unconfirmed HTTP owner while clearing unrelated history: %s',
    async (scenario) => {
      const failed = task('failed', TaskStatus.Error, {
        instanceGids: ['gid-failed'],
      })
      failed.diskPath = '/downloads/test.motrix'
      const primary = failed.instances[0]
      primary.diskPath = failed.diskPath
      primary.uris = ['https://example.org/test']
      primary.payload.directReplay = {
        version: 1,
        engineContextVersion: 1,
        requestModifiers: [],
        replayability: 'uri-only',
      }
      const { deps, tasks } = createDeps([
        failed,
        task('completed', TaskStatus.Completed),
      ])
      if (scenario === 'offline') {
        deps.adapter.getTaskStatus.mockRejectedValue(new Error('offline'))
      } else {
        deps.adapter.getTaskStatus.mockResolvedValue({
          ...failed,
          status:
            scenario === 'active'
              ? TaskStatus.Downloading
              : scenario === 'different-terminal-path'
                ? TaskStatus.Completed
                : TaskStatus.Paused,
          uris:
            scenario === 'different-source'
              ? ['https://example.org/other']
              : primary.uris,
          diskPath: scenario.endsWith('path')
            ? '/downloads/other'
            : failed.diskPath,
        })
      }
      const result = await clearStoppedTasks(deps)
      expect(result.succeeded).toEqual(['completed'])
      expect(result.failed.map((item) => item.taskId)).toEqual(['failed'])
      expect(tasks.get('failed')).toBe(failed)
      expect(deps.adapter.forceRemoveTask).toHaveBeenCalledTimes(
        scenario === 'still-paused' ? 1 : 0
      )
      expect(
        deps.adapter.removeDownloadResults
      ).toHaveBeenCalledExactlyOnceWith(['gid-completed'])
    }
  )

  it('rechecks the selection after a concurrent retry acquires the task first', async () => {
    const initial = task('failed', TaskStatus.Error)
    const { deps, tasks } = createDeps([initial])
    const result = await clearStoppedTasks({
      ...deps,
      runTaskMutation: async (ids, run) => {
        expect(ids).toEqual(['failed'])
        tasks.set('failed', { ...initial, status: TaskStatus.Downloading })
        return run()
      },
    })
    expect(result.failed.map((item) => item.taskId)).toEqual(['failed'])
    expect(deps.adapter.removeDownloadResults).not.toHaveBeenCalled()
    expect(deps.db.deleteTasks).not.toHaveBeenCalled()
  })

  it('cleans metadata only for successfully deleted media tasks', async () => {
    const completed = task('media-done', TaskStatus.Completed, {
      engineTaskId: '',
    })
    const active = task('media-active', TaskStatus.Downloading, {
      engineTaskId: '',
    })
    for (const item of [completed, active]) {
      item.instances = [
        {
          ...instance(item.id, '', 0),
          phase: TaskInstancePhase.HlsSegment,
          gid: null,
          payload: { mediaMetaPath: `/metadata/media/${item.id}/files.json` },
        },
      ]
    }
    const { deps } = createDeps([completed, active])
    const mediaMetaStore = { remove: vi.fn(async () => {}) }
    await clearStoppedTasks({ ...deps, mediaMetaStore })
    expect(mediaMetaStore.remove).toHaveBeenCalledExactlyOnceWith(
      '/metadata/media/media-done/files.json'
    )
  })

  it('keeps media metadata if the batch database deletion fails', async () => {
    const completed = task('media-done', TaskStatus.Completed, {
      engineTaskId: '',
    })
    completed.instances = [
      {
        ...instance(completed.id, '', 0),
        phase: TaskInstancePhase.HlsSegment,
        gid: null,
        payload: { mediaMetaPath: '/metadata/media/media-done/files.json' },
      },
    ]
    const { deps } = createDeps([completed])
    const mediaMetaStore = { remove: vi.fn(async () => {}) }
    deps.db.deleteTasks.mockImplementation(() => {
      throw new Error('disk full')
    })
    await expect(
      clearStoppedTasks({ ...deps, mediaMetaStore })
    ).rejects.toThrow('disk full')
    expect(mediaMetaStore.remove).not.toHaveBeenCalled()
  })

  it('clears only frozen candidate IDs, preserving newly stopped tasks and files', async () => {
    const { deps, tasks } = createDeps([
      task('first', TaskStatus.Completed),
      task('later', TaskStatus.Completed),
      task('finalizing', TaskStatus.Finalizing),
    ])
    expect(await clearStoppedTasks(deps, ['first', 'finalizing'])).toEqual({
      succeeded: ['first'],
      failed: [],
    })
    expect([...tasks.keys()]).toEqual(['later', 'finalizing'])
    expect(deps.adapter.removeDownloadResults).toHaveBeenCalledWith([
      'gid-first',
    ])
    expect(deps.db.deleteTasks).toHaveBeenCalledWith(['first'])
  })

  it('deletes Completed, Error, and Removed while retaining active tasks', async () => {
    const { deps, tasks } = createDeps([
      task('active', TaskStatus.Downloading),
      task('completed', TaskStatus.Completed),
      task('error', TaskStatus.Error),
      task('paused', TaskStatus.Paused),
      task('removed', TaskStatus.Removed),
    ])

    await clearStoppedTasks(deps)

    expect(deps.db.deleteTasks).toHaveBeenCalledWith([
      'completed',
      'error',
      'removed',
    ])
    expect([...tasks.keys()]).toEqual(['active', 'paused'])
    expect(deps.eventBus.emit).toHaveBeenCalledWith(
      Events.TaskUpdated,
      expect.arrayContaining([
        expect.objectContaining({ id: 'active' }),
        expect.objectContaining({ id: 'paused' }),
      ])
    )
  })

  it('deduplicates engineTaskId and every non-empty instance gid', async () => {
    const { deps } = createDeps([
      task('multi', TaskStatus.Completed, {
        engineTaskId: 'gid-primary',
        instanceGids: ['gid-secondary', 'gid-primary', '', 'gid-third'],
      }),
    ])

    await clearStoppedTasks(deps)

    expect(deps.adapter.removeDownloadResults).toHaveBeenCalledExactlyOnceWith([
      'gid-primary',
      'gid-secondary',
      'gid-third',
    ])
  })

  it('retains only the task whose engine cleanup fails and continues', async () => {
    const { deps, tasks } = createDeps([
      task('broken', TaskStatus.Error),
      task('clean', TaskStatus.Completed),
    ])
    deps.adapter.removeDownloadResults.mockImplementation(async (gids) =>
      gids.map((gid) =>
        gid === 'gid-broken'
          ? { status: 'rejected' as const, reason: new Error('fault: denied') }
          : { status: 'fulfilled' as const, value: undefined }
      )
    )

    await clearStoppedTasks(deps)

    expect(deps.log.warn).toHaveBeenCalledOnce()
    expect(deps.db.deleteTasks).toHaveBeenCalledWith(['clean'])
    expect([...tasks.keys()]).toEqual(['broken'])
  })

  it('aggregates many per-candidate failures into one warning', async () => {
    const { deps, tasks } = createDeps([
      task('b-1', TaskStatus.Error),
      task('b-2', TaskStatus.Error),
      task('b-3', TaskStatus.Completed),
    ])
    // Every gid faults — e.g. a chunk-level transport failure reported as
    // per-entry rejections. A million-row history must not produce a
    // million warn lines (dev-mode logging is a synchronous file write).
    deps.adapter.removeDownloadResults.mockImplementation(async (gids) =>
      gids.map(() => ({
        status: 'rejected' as const,
        reason: new Error('request timed out'),
      }))
    )

    await clearStoppedTasks(deps)

    expect(deps.log.warn).toHaveBeenCalledTimes(1)
    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ failedTasks: 3 }),
      expect.any(String)
    )
    expect(deps.db.deleteTasks).not.toHaveBeenCalled()
    expect([...tasks.keys()].sort()).toEqual(['b-1', 'b-2', 'b-3'])
  })

  it('keeps a task when one of its GIDs has no cleanup acknowledgement', async () => {
    const { deps, tasks } = createDeps([
      task('multi', TaskStatus.Error, { instanceGids: ['other'] }),
    ])
    deps.adapter.removeDownloadResults.mockResolvedValue([
      { status: 'fulfilled', value: undefined },
    ])
    const result = await clearStoppedTasks(deps)
    expect(result.failed.map((item) => item.taskId)).toEqual(['multi'])
    expect(deps.db.deleteTasks).not.toHaveBeenCalled()
    expect(tasks.has('multi')).toBe(true)
  })

  it('retains every task when the whole batch RPC fails', async () => {
    const { deps, tasks } = createDeps([
      task('one', TaskStatus.Completed),
      task('two', TaskStatus.Error),
    ])
    deps.adapter.removeDownloadResults.mockRejectedValue(
      new Error('engine offline')
    )

    await clearStoppedTasks(deps)

    expect(deps.log.warn).toHaveBeenCalledOnce()
    expect(deps.db.deleteTasks).not.toHaveBeenCalled()
    expect([...tasks.keys()].sort()).toEqual(['one', 'two'])
  })

  it('revalidates status and gid identity inside the persistence queue', async () => {
    const resumed = task('resumed', TaskStatus.Completed)
    const replaced = task('replaced', TaskStatus.Error, {
      instanceGids: ['gid-old'],
    })
    const reordered = task('reordered', TaskStatus.Completed, {
      engineTaskId: 'gid-a',
      instanceGids: ['gid-b', 'gid-c'],
    })
    const { deps, tasks } = createDeps([resumed, replaced, reordered])
    deps.adapter.removeDownloadResults.mockImplementation(async (gids) => {
      for (const gid of gids) {
        if (gid === 'gid-resumed') {
          tasks.set('resumed', { ...resumed, status: TaskStatus.Downloading })
        }
        if (gid === 'gid-old') {
          tasks.set(
            'replaced',
            task('replaced', TaskStatus.Error, {
              engineTaskId: 'gid-replacement',
            })
          )
        }
        if (gid === 'gid-c') {
          tasks.set('reordered', {
            ...reordered,
            instances: [...reordered.instances].reverse(),
          })
        }
      }
      return gids.map(() => ({
        status: 'fulfilled' as const,
        value: undefined,
      }))
    })

    await clearStoppedTasks(deps)

    expect(deps.db.deleteTasks).toHaveBeenCalledWith(['reordered'])
    expect([...tasks.keys()].sort()).toEqual(['replaced', 'resumed'])
  })

  it('keeps memory unchanged and emits nothing when database deletion fails', async () => {
    const completed = task('completed', TaskStatus.Completed)
    const { deps, tasks } = createDeps([completed])
    deps.db.deleteTasks.mockImplementation(() => {
      throw new Error('disk full')
    })

    await expect(clearStoppedTasks(deps)).rejects.toThrow('disk full')

    expect(tasks.get('completed')).toBe(completed)
    expect(deps.taskManager.remove).not.toHaveBeenCalled()
    expect(deps.eventBus.emit).not.toHaveBeenCalled()
  })

  it('tombstones every selected task before the batched parent delete', async () => {
    const { deps } = createDeps([
      task('completed', TaskStatus.Completed),
      task('error', TaskStatus.Error),
    ])
    const order: string[] = []
    deps.deleteParentTasks.mockImplementation(
      async (taskIds, deleteParents) => {
        order.push(`tombstone:${taskIds.join(',')}`)
        await deleteParents()
      }
    )
    deps.db.deleteTasks.mockImplementation(() => {
      order.push('parent-delete')
    })

    await clearStoppedTasks(deps)

    expect(order).toEqual(['tombstone:completed,error', 'parent-delete'])
  })

  it('emits one command-owned snapshot and a second call is a no-op', async () => {
    const { deps } = createDeps([task('completed', TaskStatus.Completed)])

    await clearStoppedTasks(deps)
    await clearStoppedTasks(deps)

    expect(deps.db.deleteTasks).toHaveBeenCalledOnce()
    expect(deps.publishTaskUpdateNow).toHaveBeenCalledOnce()
    expect(deps.eventBus.emit).toHaveBeenCalledOnce()
    expect(deps.eventBus.emit).toHaveBeenCalledWith(Events.TaskUpdated, [])
    expect(deps.taskPersistence.runExclusivePersistence).toHaveBeenCalledTimes(
      2
    )
  })
})
