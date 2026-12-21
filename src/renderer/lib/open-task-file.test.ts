import { toast } from '@renderer/components/ui/toast'
import { FnosHostRequiredError } from '@renderer/platform/fnos'
import { ErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import { TransportError } from '@shared/protocol/errors'
import { Queries } from '@shared/protocol/queries'
import { TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from './i18n'
import { openTaskFile, revealTaskFolder } from './open-task-file'
import {
  markTaskOutputMissing,
  resetTaskOutputMissingState,
  useTaskOutputMissingStore,
} from './task-output-missing'
import { transport } from './transport'

vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: vi.fn(), update: vi.fn() },
}))
vi.mock('./transport', () => ({ transport: { invoke: vi.fn() } }))

beforeEach(() => {
  vi.resetAllMocks()
  resetTaskOutputMissingState()
})

describe('openTaskFile', () => {
  it('opens by task ID without showing an error on success', async () => {
    vi.mocked(transport.invoke).mockResolvedValueOnce(null)
    await openTaskFile('task-1', i18n.getFixedT('en-US'))
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
      Commands.OpenTaskFile,
      { taskId: 'task-1' }
    )
    expect(toast.add).not.toHaveBeenCalled()
  })

  it.each([
    [
      'en-US',
      'Could not open file',
      'The system could not open this file. Check that its default app is still installed, or use Open folder to choose another app.',
    ],
    [
      'zh-CN',
      '无法打开文件',
      '系统无法打开此文件。请检查默认应用是否仍已安装，或通过“打开文件夹”选择其他应用打开。',
    ],
  ])(
    'explains OS open failures in %s without displaying IPC internals',
    async (locale, title, description) => {
      vi.mocked(transport.invoke).mockRejectedValueOnce(
        new TransportError(
          ErrorCode.TaskOpenAppFailed,
          'The application is missing (-10814)'
        )
      )
      await openTaskFile('task-1', i18n.getFixedT(locale))
      expect(toast.add).toHaveBeenCalledExactlyOnceWith({
        title,
        description,
        type: 'error',
      })
    }
  )

  it.each([
    new TransportError(ErrorCode.TaskOpenFailed, 'ENOENT'),
    new Error(
      "Error invoking remote method 'command:openTaskFile': AppError: Task output could not be opened"
    ),
  ])(
    'does not misidentify other failures as app association failures: %s',
    async (error) => {
      vi.mocked(transport.invoke).mockRejectedValueOnce(error)
      await openTaskFile('task-1', i18n.getFixedT('en-US'))
      expect(toast.add).toHaveBeenCalledExactlyOnceWith({
        title: 'Could not open file',
        description:
          'Check that the file still exists and you have permission to open it.',
        type: 'error',
      })
    }
  )
})

it('shows the fnOS host requirement through the actual open-file error presenter', async () => {
  const error = new FnosHostRequiredError()
  vi.mocked(transport.invoke).mockRejectedValueOnce(error)
  await openTaskFile('task-1', i18n.getFixedT('en-US'))
  expect(toast.add).toHaveBeenCalledWith({
    title: 'Could not open file',
    description: error.message,
    type: 'error',
  })
})

it('handles reveal failures for both the context menu and inspector controls', async () => {
  const error = new FnosHostRequiredError()
  vi.mocked(transport.invoke).mockRejectedValueOnce(error)
  await revealTaskFolder(
    { id: 'task-1', name: 'file.iso' },
    i18n.getFixedT('en-US')
  )
  expect(transport.invoke).toHaveBeenCalledWith(Commands.RevealInFolder, {
    taskId: 'task-1',
  })
  expect(toast.add).toHaveBeenCalledWith({
    title: expect.stringContaining(error.message),
    type: 'error',
  })
})

it('marks a completed task missing when openTaskFile reports TaskFileNotFound and clears on success', async () => {
  const completed = makeDownloadTask({
    id: 'task-missing',
    name: 'archive.zip',
    status: TaskStatus.Completed,
    finalPath: '/downloads/archive.zip',
  })
  vi.mocked(transport.invoke).mockRejectedValueOnce(
    new TransportError(ErrorCode.TaskFileNotFound, 'ENOENT')
  )
  await openTaskFile(completed, i18n.getFixedT('en-US'))
  expect(
    useTaskOutputMissingStore.getState().missingOutputs.get('task-missing')
  ).toBe('/downloads/archive.zip')
  expect(toast.add).toHaveBeenCalledWith({
    title: 'Could not open file',
    description: 'The file was moved or deleted.',
    type: 'error',
  })

  vi.mocked(transport.invoke).mockResolvedValueOnce(null)
  await openTaskFile(completed, i18n.getFixedT('en-US'))
  expect(
    useTaskOutputMissingStore.getState().missingOutputs.has('task-missing')
  ).toBe(false)
})

it('marks completed tasks missing and warns when revealTaskFolder falls back to the parent folder', async () => {
  const completed = makeDownloadTask({
    id: 'task-reveal',
    name: 'video.mp4',
    status: TaskStatus.Completed,
    finalPath: '/downloads/video.mp4',
  })
  vi.mocked(transport.invoke).mockResolvedValueOnce({ targetExists: false })
  await revealTaskFolder(completed, i18n.getFixedT('en-US'))
  expect(
    useTaskOutputMissingStore.getState().missingOutputs.get('task-reveal')
  ).toBe('/downloads/video.mp4')
  expect(toast.add).toHaveBeenCalledWith({
    title: 'File not found',
    description: 'The file was moved or deleted. Opened its folder instead.',
    type: 'warning',
  })

  vi.mocked(transport.invoke).mockResolvedValueOnce({ targetExists: true })
  await revealTaskFolder(completed, i18n.getFixedT('en-US'))
  expect(
    useTaskOutputMissingStore.getState().missingOutputs.has('task-reveal')
  ).toBe(false)
})

it('does not mark an in-progress task missing when revealTaskFolder opens its parent folder', async () => {
  const active = makeDownloadTask({
    id: 'task-active',
    name: 'video.mp4',
    status: TaskStatus.Downloading,
    finalPath: '/downloads/video.mp4',
  })
  markTaskOutputMissing(active)
  vi.mocked(transport.invoke).mockResolvedValueOnce({ targetExists: false })
  await revealTaskFolder(active, i18n.getFixedT('en-US'))
  expect(
    useTaskOutputMissingStore.getState().missingOutputs.has('task-active')
  ).toBe(false)
  expect(toast.add).not.toHaveBeenCalled()
})

it('marks a completed task missing when revealTaskFolder fails and probe confirms file absence', async () => {
  const completed = makeDownloadTask({
    id: 'task-parent-gone',
    name: 'video.mp4',
    status: TaskStatus.Completed,
    finalPath: '/downloads/deleted-dir/video.mp4',
  })
  vi.mocked(transport.invoke)
    .mockRejectedValueOnce(new Error('task output cannot be revealed'))
    .mockResolvedValueOnce({ exists: false })

  await revealTaskFolder(completed, i18n.getFixedT('en-US'))

  expect(transport.invoke).toHaveBeenNthCalledWith(
    2,
    Queries.CheckTaskFileExists,
    { taskId: 'task-parent-gone' }
  )
  expect(
    useTaskOutputMissingStore.getState().missingOutputs.get('task-parent-gone')
  ).toBe('/downloads/deleted-dir/video.mp4')
  expect(toast.add).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'error' })
  )
})

it('does not mark missing on revealTaskFolder failure when existence probe is unavailable', async () => {
  const completed = makeDownloadTask({
    id: 'task-denied',
    name: 'secret.mp4',
    status: TaskStatus.Completed,
    finalPath: '/downloads/locked/secret.mp4',
  })
  vi.mocked(transport.invoke)
    .mockRejectedValueOnce(new Error('permission denied'))
    .mockResolvedValueOnce({ exists: false, unavailable: true })

  await revealTaskFolder(completed, i18n.getFixedT('en-US'))

  expect(
    useTaskOutputMissingStore.getState().missingOutputs.has('task-denied')
  ).toBe(false)
})
