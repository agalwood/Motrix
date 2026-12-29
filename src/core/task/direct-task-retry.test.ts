import type { EngineAdapter } from '@core/engine/engine-adapter'
import { TaskInstancePhase, TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { makeInstanceRow } from '@test-utils/task-rows'
import { describe, expect, it, vi } from 'vitest'
import {
  createGetTaskHttpRetryAvailabilityHandler,
  directTaskRetryInput,
  stopRestoredHttpRetry,
} from './direct-task-retry'
import type { TaskManager } from './task-manager'

describe('HTTP retry availability', () => {
  it('verifies and retires a paused media GID without allowing native replay of the signed link', async () => {
    const uri = 'https://cdn.example/resource?sig=old'
    const task = makeDownloadTask({
      status: TaskStatus.Error,
      engineTaskId: 'old',
      diskPath: '/downloads/media.motrix',
    })
    task.instances = [
      {
        ...makeInstanceRow(
          'primary',
          task.id,
          task.engineTaskId,
          TaskInstancePhase.HttpDownload
        ),
        uris: [uri],
        diskPath: task.diskPath,
        payload: { mediaReplay: true },
      },
    ]
    const paused = { ...task, uris: [uri], status: TaskStatus.Paused }
    const adapter = {
      getTaskStatus: vi
        .fn()
        .mockResolvedValueOnce({
          ...paused,
          uris: ['https://other.example/test'],
        })
        .mockResolvedValueOnce(paused)
        .mockResolvedValueOnce(null),
      forceRemoveTask: vi.fn(async () => {}),
    }
    expect(directTaskRetryInput(task)).toBeNull()
    await expect(stopRestoredHttpRetry(task, adapter)).rejects.toThrow(
      'Cannot verify'
    )
    expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
    await stopRestoredHttpRetry(task, adapter)
    expect(adapter.forceRemoveTask).toHaveBeenCalledExactlyOnceWith('old')
  })
  it('rejects missing persisted ownership before consulting the engine', async () => {
    const task = makeDownloadTask({
      status: TaskStatus.Error,
      diskPath: '/downloads/file.motrix',
    })
    const adapter = {
      canRetryDirectTask: vi.fn(),
      retryDirectTask: vi.fn(),
    } as unknown as EngineAdapter
    const handler = createGetTaskHttpRetryAvailabilityHandler(
      { getById: () => task } as unknown as TaskManager,
      adapter
    )
    expect(await handler([task.id, task.id])).toEqual([])
    expect(adapter.canRetryDirectTask).not.toHaveBeenCalled()
  })
})
