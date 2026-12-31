import { TaskKind, TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import { registerYtdlpRestartHandler } from '../../ytdlp/ytdlp-direct-registry'
import { resumeTask } from './resume-task'

function makeDeps() {
  const task = makeDownloadTask({
    id: 'r1',
    engineTaskId: '',
    status: TaskStatus.Paused,
    kind: TaskKind.Mux,
  })
  task.instances = [
    {
      payload: {
        ytdlpRestart: {
          pageUrl: 'https://example.com/v',
          mode: 'mp4',
          rowId: 'v-1',
        },
      },
    },
  ] as unknown as typeof task.instances
  return {
    taskManager: { getById: vi.fn().mockReturnValue(task), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    getMediaSegmentGids: vi.fn().mockReturnValue([]),
  } as unknown as Parameters<typeof resumeTask>[1]
}

describe('resumeTask after the app was closed', () => {
  it('starts the download again', async () => {
    const handler = vi.fn().mockResolvedValue(true)
    registerYtdlpRestartHandler(handler)
    await resumeTask('r1', makeDeps())
    expect(handler).toHaveBeenCalledWith('r1')
  })

  it('reports an error when it cannot start again', async () => {
    registerYtdlpRestartHandler(async () => false)
    await expect(resumeTask('r1', makeDeps())).rejects.toThrow(
      'cannot be resumed'
    )
  })
})
