import { stat } from 'node:fs/promises'
import { getLogger } from '@core/logger'
import { AppError, ErrorCode } from '@shared/errors'
import { openTaskFilePayloadSchema } from '@shared/schemas/open-task-file'
import { type DownloadTask, TaskKind, TaskStatus } from '@shared/types/task'
import { canOpenTaskFile } from '@shared/types/task-actions'
import { normalizeTaskOutputPath } from './task-output-path'

const log = getLogger('open-task-file')

interface OpenTaskFileDeps {
  platform?: NodeJS.Platform
  previewPlaylist?: (taskId: string) => Promise<string | null>
  shell: { openPath: (path: string) => Promise<string> }
  getTask: (taskId: string) => DownloadTask | undefined
}

export function createOpenTaskFileHandler(deps: OpenTaskFileDeps) {
  return async (payload: unknown): Promise<void> => {
    const parsed = openTaskFilePayloadSchema.safeParse(payload)
    if (!parsed.success)
      throw new AppError(ErrorCode.IpcInvalidPayload, 'Invalid task id')
    const task = deps.getTask(parsed.data.taskId)
    if (!task) throw new AppError(ErrorCode.TaskNotFound, 'Task not found')
    if (parsed.data.preview) {
      const canPreview = (candidate?: DownloadTask) =>
        candidate?.kind === TaskKind.Hls &&
        candidate.mediaProgress?.canPreview &&
        (candidate.status === TaskStatus.Downloading ||
          candidate.status === TaskStatus.Paused)
      if (!canPreview(task) || !deps.previewPlaylist)
        throw new AppError(ErrorCode.InvalidSelection, 'Preview is not ready')
      const playlist = await deps.previewPlaylist(task.id)
      if (!playlist || !canPreview(deps.getTask(task.id)))
        throw new AppError(
          ErrorCode.InvalidSelection,
          'Preview is no longer available'
        )
      if (await deps.shell.openPath(playlist))
        throw new AppError(
          ErrorCode.TaskOpenAppFailed,
          'Could not open the preview'
        )
      return
    }
    if (!canOpenTaskFile(task))
      throw new AppError(ErrorCode.InvalidSelection, 'Task output is not ready')

    // Resolve only the task-owned published path, never a renderer-supplied path.
    const storedPath = task.finalPath || task.diskPath
    const outputPath = normalizeTaskOutputPath(
      storedPath,
      deps.platform ?? process.platform
    )
    let stage: 'stat' | 'recheck' | 'open' = 'stat'
    try {
      if (!(await stat(outputPath)).isFile())
        throw new Error('Task output is not a file')
      // Check again after the filesystem read in case the task was removed.
      stage = 'recheck'
      const current = deps.getTask(task.id)
      if (
        !current ||
        !canOpenTaskFile(current) ||
        (current.finalPath || current.diskPath) !== storedPath
      )
        throw new Error('Task output changed')
      stage = 'open'
      const error = await deps.shell.openPath(outputPath)
      if (error) throw new Error(error)
    } catch (cause) {
      log.warn(
        {
          err: cause,
          taskId: task.id,
          outputPath,
          finalPath: task.finalPath,
          diskPath: task.diskPath,
          stage,
        },
        'task_open_failed'
      )
      const detail = cause instanceof Error ? cause.message : String(cause)
      const errno = (cause as NodeJS.ErrnoException | undefined)?.code
      const missing =
        stage === 'stat' && (errno === 'ENOENT' || errno === 'ENOTDIR')
      throw new AppError(
        stage === 'open'
          ? ErrorCode.TaskOpenAppFailed
          : missing
            ? ErrorCode.TaskFileNotFound
            : ErrorCode.TaskOpenFailed,
        `Task output could not be opened: ${detail}`,
        cause
      )
    }
  }
}
