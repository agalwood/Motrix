import { stat } from 'node:fs/promises'
import path from 'node:path'
import { AppError, ErrorCode } from '@shared/errors'
import type { RevealInFolderResult } from '@shared/schemas/open-task-file'
import type { DownloadTask } from '@shared/types/task'
import { normalizeTaskOutputPath } from './task-output-path'

export interface RevealInFolderDeps {
  platform?: NodeJS.Platform
  shell: {
    showItemInFolder: (path: string) => void
    openPath: (path: string) => Promise<string>
  }
  getTask: (
    taskId: string
  ) => Pick<DownloadTask, 'diskPath' | 'finalPath'> | undefined
}

export type RevealInFolderPayload = { taskId: string }

function resolveOutputPath(
  deps: RevealInFolderDeps,
  payload: RevealInFolderPayload
): string {
  const taskId = payload?.taskId
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new AppError(
      ErrorCode.IpcInvalidPayload,
      'revealInFolder: invalid task id'
    )
  }

  const task = deps.getTask(taskId)
  if (!task) {
    throw new AppError(ErrorCode.TaskNotFound, `Task not found: ${taskId}`)
  }

  // Indexed BT downloads intentionally live in an internal
  // `.motrix/<workspace>/p` staging tree until finalization. Revealing that
  // path leaks an implementation identifier and disagrees with the target
  // path shown by the Inspector, so user-facing navigation follows the
  // stable final destination whenever one is known.
  return task.finalPath || task.diskPath
}

export function createRevealInFolderHandler(deps: RevealInFolderDeps) {
  return async (
    payload: RevealInFolderPayload
  ): Promise<RevealInFolderResult> => {
    const platform = deps.platform ?? process.platform
    const taskPath = normalizeTaskOutputPath(
      resolveOutputPath(deps, payload),
      platform
    )

    try {
      const output = await stat(taskPath).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
          throw error
        }
      )
      if (output !== null) {
        deps.shell.showItemInFolder(taskPath)
        return { targetExists: true }
      }

      // Incomplete outputs can still have a .motrix suffix or live in a BT
      // workspace. showItemInFolder silently fails for their absent final
      // path, so open its containing directory until the output is published.
      const pathApi = platform === 'win32' ? path.win32 : path.posix
      const directory = pathApi.dirname(taskPath)
      if (!(await stat(directory)).isDirectory()) {
        throw new Error('task parent is not a directory')
      }
      const error = await deps.shell.openPath(directory)
      if (error) throw new Error(error)
      return { targetExists: false }
    } catch (cause) {
      throw new AppError(
        ErrorCode.TaskRevealFailed,
        'revealInFolder: task output cannot be revealed',
        cause
      )
    }
  }
}
