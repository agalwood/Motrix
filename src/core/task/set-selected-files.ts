import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { EventBus } from '@core/events/event-bus'
import { hasLegacyImport } from '@core/legacy-import/legacy-task-policy'
import { getLogger } from '@core/logger'
import type { MotrixDatabase } from '@core/session/motrix-database'
import type { TaskManager } from '@core/task/task-manager'
import { AppError, ErrorCode } from '@shared/errors'
import { Events } from '@shared/protocol/events'
import { setSelectedFilesPayloadSchema } from '@shared/schemas/task-file-selection'
import type { DownloadTask, TaskFile } from '@shared/types/task'
import { canEditBtTransferPolicy } from '@shared/types/task-actions'
import { withBtTransferPolicy } from './bt-transfer-policy'

const log = getLogger('SetSelectedFilesHandler')

interface Deps {
  persistTaskFiles?: (
    task: DownloadTask,
    files: readonly TaskFile[]
  ) => Promise<void>
  publishTaskUpdate?: () => void
  authorizeTaskWrite?: (task: DownloadTask) => Promise<void>
  taskManager: Pick<TaskManager, 'getById' | 'set'>
  engine: Pick<EngineAdapter, 'setSelectedFiles' | 'getTaskFiles'>
  db: Pick<MotrixDatabase, 'replaceTaskFiles'>
  eventBus: Pick<EventBus, 'emit'>
  runTaskMutation: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
}

export function createSetSelectedFilesHandler(deps: Deps) {
  return async function setSelectedFiles(rawPayload: unknown): Promise<void> {
    const parsed = setSelectedFilesPayloadSchema.safeParse(rawPayload)
    if (!parsed.success) {
      throw new AppError(
        ErrorCode.InvalidSelection,
        parsed.error.issues[0]?.message ?? 'Invalid file selection'
      )
    }
    const { taskId, indices, engineTaskId } = parsed.data

    await deps.runTaskMutation([taskId], async () => {
      const task = deps.taskManager.getById(taskId)
      if (!task) {
        throw new AppError(ErrorCode.TaskNotFound, `Task ${taskId} not found`)
      }

      if (hasLegacyImport(task))
        throw new AppError(
          ErrorCode.InvalidSelection,
          'legacyImport.activationRequired'
        )
      const gid = task.engineTaskId
      const current = () => {
        const latest = deps.taskManager.getById(taskId)
        if (
          !latest ||
          latest.engineTaskId !== gid ||
          (engineTaskId !== undefined && engineTaskId !== gid)
        )
          throw new AppError(
            ErrorCode.InvalidSelection,
            'task.transferPolicy.failed'
          )
        return latest
      }
      current()
      await deps.authorizeTaskWrite?.(task)
      current()
      await deps.engine.setSelectedFiles(gid, indices)

      const live = await deps.engine.getTaskFiles(gid)
      const latest = current()
      if (deps.persistTaskFiles && canEditBtTransferPolicy(latest)) {
        const updated = withBtTransferPolicy(latest, live)
        await deps.persistTaskFiles(updated, live)
        const after = current()
        deps.taskManager.set(
          taskId,
          after === latest ? updated : withBtTransferPolicy(after, live)
        )
        deps.publishTaskUpdate?.()
      } else {
        deps.db.replaceTaskFiles(
          taskId,
          live.map((file) => ({
            fileIndex: file.index,
            path: file.path,
            size: file.size,
            selected: file.selected,
          }))
        )

        if (latest.bt) {
          deps.taskManager.set(taskId, {
            ...latest,
            bt: { ...latest.bt, selectedFiles: indices },
          })
        }
      }
      deps.eventBus.emit(Events.TaskFilesUpdated, { taskId })
      log.info({ taskId, count: indices.length }, 'selected files updated')
    })
  }
}
