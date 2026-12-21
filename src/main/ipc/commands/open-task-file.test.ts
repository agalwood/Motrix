// @vitest-environment node
import { stat } from 'node:fs/promises'
import { ErrorCode } from '@shared/errors'
import { TaskKind, TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createOpenTaskFileHandler } from './open-task-file'

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@core/logger', () => ({ getLogger: () => ({ warn }) }))
vi.mock('node:fs/promises', () => ({ stat: vi.fn() }))

function setup(platform: NodeJS.Platform = 'linux') {
  const task = makeDownloadTask({
    id: 'a',
    status: TaskStatus.Completed,
    fileCount: 1,
    finalPath: '/downloads/final.bin',
    diskPath: '/downloads/partial.bin',
  })
  const shell = { openPath: vi.fn(async () => '') }
  const getTask = vi.fn(() => task)
  return {
    task,
    shell,
    getTask,
    handler: createOpenTaskFileHandler({ shell, getTask, platform }),
  }
}

beforeEach(() => {
  warn.mockClear()
  vi.mocked(stat)
    .mockReset()
    .mockResolvedValue({ isFile: () => true } as Awaited<
      ReturnType<typeof stat>
    >)
})

describe('openTaskFile', () => {
  it('opens only a live coordinator preview and rechecks the task after awaiting it', async () => {
    const { task, shell, getTask } = setup()
    task.status = TaskStatus.Downloading
    task.kind = TaskKind.Hls
    task.mediaProgress = {
      version: 1,
      phase: 'downloading',
      canPreview: true,
      download: {
        progress: 0.5,
        completedParts: 1,
        totalParts: 2,
        totalBytes: null,
      },
      muxProgress: null,
      outputBytes: null,
    }
    const playlist = '/staging/preview.m3u8'
    const previewPlaylist = vi.fn(async () => playlist)
    const handle = createOpenTaskFileHandler({
      getTask,
      shell,
      previewPlaylist,
    })
    const request = { taskId: task.id, preview: true, path: '/not-owned.m3u8' }
    await handle(request)
    expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(playlist)
    previewPlaylist.mockImplementationOnce(async () => {
      task.status = TaskStatus.Removed
      return playlist
    })
    await expect(handle(request)).rejects.toMatchObject({
      code: ErrorCode.InvalidSelection,
    })
    expect(shell.openPath).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['//nas/share//模型 文件.bin', '\\\\nas\\share\\模型 文件.bin'],
    ['\\\\nas\\share\\folder//file.bin', '\\\\nas\\share\\folder\\file.bin'],
    ['C:/downloads//file.bin', 'C:\\downloads\\file.bin'],
  ])(
    'normalizes Windows output before stat and open: %s',
    async (stored, expected) => {
      const { handler, task, shell } = setup('win32')
      task.finalPath = stored
      await handler({ taskId: 'a' })
      expect(stat).toHaveBeenCalledExactlyOnceWith(expected)
      expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(expected)
      expect(task.finalPath).toBe(stored)
    }
  )

  it('still rejects a changed stored path after normalizing Windows output', async () => {
    const { handler, task, shell } = setup('win32')
    task.finalPath = '//nas/share//file.bin'
    vi.mocked(stat).mockImplementationOnce(async () => {
      task.finalPath = '//nas/share/other.bin'
      return { isFile: () => true } as Awaited<ReturnType<typeof stat>>
    })
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.TaskOpenFailed,
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it.each([
    '//?/UNC/nas/share/file.bin',
    '\\\\.\\PhysicalDrive0',
    'C:file.bin',
  ])('rejects unsafe Windows output: %s', async (output) => {
    const { handler, task, shell } = setup('win32')
    task.finalPath = output
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.IpcInvalidPayload,
    })
    expect(stat).not.toHaveBeenCalled()
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('opens only the published file owned by the task, ignoring supplied paths', async () => {
    const { handler, shell } = setup()
    await handler({ taskId: 'a', path: '/some/other/file' })
    expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(
      '/downloads/final.bin'
    )
  })

  it.each([
    TaskStatus.Downloading,
    TaskStatus.Finalizing,
    TaskStatus.Seeding,
    TaskStatus.Removed,
    TaskStatus.Error,
  ])('rejects %s tasks at execution time', async (status) => {
    const { handler, task, shell } = setup()
    task.status = status
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.InvalidSelection,
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('rejects multi-file tasks even when they claim a file path', async () => {
    const { handler, task, shell } = setup()
    task.fileCount = 2
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.InvalidSelection,
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it.each([
    'relative/file',
    'https://example.test/file',
    '//?/C:/file',
    '/downloads/\0file',
  ])('rejects an invalid stored path: %s', async (output) => {
    const { handler, task, shell } = setup()
    task.finalPath = output
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.IpcInvalidPayload,
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it.each(['missing', 'directory', 'denied'])(
    'does not open a %s output',
    async (kind) => {
      const { handler, shell } = setup()
      if (kind === 'directory')
        vi.mocked(stat).mockResolvedValueOnce({
          isFile: () => false,
        } as Awaited<ReturnType<typeof stat>>)
      else vi.mocked(stat).mockRejectedValueOnce(new Error(kind))
      await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
        code: ErrorCode.TaskOpenFailed,
      })
      expect(shell.openPath).not.toHaveBeenCalled()
    }
  )

  it('rechecks the task after the filesystem read', async () => {
    const { handler, task, shell } = setup()
    vi.mocked(stat).mockImplementationOnce(async () => {
      task.status = TaskStatus.Removed
      return { isFile: () => true } as Awaited<ReturnType<typeof stat>>
    })
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.TaskOpenFailed,
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('preserves the filesystem failure in the IPC message and logs the published path', async () => {
    const { handler, shell } = setup()
    const cause = Object.assign(
      new Error('ENOENT: no such file or directory'),
      {
        code: 'ENOENT',
      }
    )
    vi.mocked(stat).mockRejectedValueOnce(cause)
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.TaskFileNotFound,
      message:
        'Task output could not be opened: ENOENT: no such file or directory',
      cause,
    })
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      {
        err: cause,
        taskId: 'a',
        outputPath: '/downloads/final.bin',
        finalPath: '/downloads/final.bin',
        diskPath: '/downloads/partial.bin',
        stage: 'stat',
      },
      'task_open_failed'
    )
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('classifies an operating system open failure separately from a missing file', async () => {
    const { handler, shell } = setup()
    shell.openPath.mockResolvedValueOnce('No application available')
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.TaskOpenAppFailed,
      message: 'Task output could not be opened: No application available',
    })
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        stage: 'open',
        outputPath: '/downloads/final.bin',
      }),
      'task_open_failed'
    )
  })

  it('classifies a rejected OS open request without depending on its language', async () => {
    const { handler, shell } = setup()
    shell.openPath.mockRejectedValueOnce(new Error('应用程序已被删除'))
    await expect(handler({ taskId: 'a' })).rejects.toMatchObject({
      code: ErrorCode.TaskOpenAppFailed,
      message: 'Task output could not be opened: 应用程序已被删除',
    })
  })

  it.each([null, {}, { taskId: '' }, { taskId: 3 }])(
    'rejects invalid requests',
    async (payload) => {
      const { handler, shell } = setup()
      await expect(handler(payload)).rejects.toMatchObject({
        code: ErrorCode.IpcInvalidPayload,
      })
      expect(shell.openPath).not.toHaveBeenCalled()
    }
  )
})
