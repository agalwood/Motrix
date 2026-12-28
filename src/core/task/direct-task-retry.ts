import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { TaskManager } from '@core/task/task-manager'
import { AppError, ErrorCode } from '@shared/errors'
import { taskIdsPayloadSchema } from '@shared/schemas/bulk-task-command'
import { hasMediaReplay } from '@shared/types/media-selection-task'
import {
  type DownloadTask,
  TaskInstancePhase,
  TaskStatus,
  TaskType,
} from '@shared/types/task'
import {
  canRetryWithParameters,
  hasRetainedHttpRequestContext,
  isStoppedTaskStatus,
} from '@shared/types/task-actions'

export function directTaskRetryInput(task: DownloadTask) {
  return canRetryWithParameters(task) ? directTaskBinding(task) : null
}

// A media retry retires the old transport but must not replay its signed URL.
// Its original binding is still needed to verify ownership before eviction.
function directTaskBinding(task: DownloadTask) {
  if (!task.engineTaskId) return null
  const primary = task.instances.find(
    (instance) => instance.phase === TaskInstancePhase.HttpDownload
  )
  if (
    !primary ||
    primary.gid !== task.engineTaskId ||
    primary.uris.length !== 1 ||
    !primary.diskPath ||
    primary.diskPath !== task.diskPath
  )
    return null
  return {
    engineTaskId: task.engineTaskId,
    uri: primary.uris[0],
    outputPath: primary.diskPath,
  }
}

export function createGetTaskHttpRetryAvailabilityHandler(
  taskManager: TaskManager,
  adapter: EngineAdapter
) {
  return async (payload: unknown): Promise<string[]> => {
    const ids = [...new Set(taskIdsPayloadSchema.max(1000).parse(payload))]
    if (!adapter.canRetryDirectTask || !adapter.retryDirectTask) return []
    const available: string[] = []
    // Keep engine/database work bounded even for a large selection.
    for (const id of ids) {
      const task = taskManager.getById(id)
      const input = task && directTaskRetryInput(task)
      if (input && (await adapter.canRetryDirectTask(input))) available.push(id)
    }
    return available
  }
}

// On restart a failed HTTP task stays Error in Motrix, but the engine
// restores its retry context as a paused transfer. Purging only history
// leaves that transfer alive. Call under the same mutation lock as Retry.
export async function stopRestoredHttpRetry(
  task: DownloadTask,
  adapter: Pick<EngineAdapter, 'getTaskStatus' | 'forceRemoveTask'>
): Promise<void> {
  if (
    task.status !== TaskStatus.Error ||
    (!hasRetainedHttpRequestContext(task) && !hasMediaReplay(task))
  )
    return

  const gid = task.engineTaskId
  const input = directTaskBinding(task)
  // A GID can be reused. Validate the binding even for stopped rows before
  // allowing the caller to purge history or remove the partial file.
  const hasPausedOwner = async (): Promise<boolean> => {
    const owner = await adapter.getTaskStatus(gid)
    if (!owner) return false
    const stopped = isStoppedTaskStatus(owner.status)
    if (
      !input ||
      owner.engineTaskId !== gid ||
      owner.type !== TaskType.Http ||
      !sameOutput(owner.diskPath, input.outputPath) ||
      (!stopped && owner.status !== TaskStatus.Paused) ||
      (!stopped && owner.uris.length !== 1) ||
      (owner.uris.length > 0 && !owner.uris.includes(input.uri))
    ) {
      throw new AppError(
        ErrorCode.TaskRecoveryAria2Mismatch,
        'Cannot verify the restored HTTP task before removal'
      )
    }
    return !stopped
  }
  if (!(await hasPausedOwner())) return
  await adapter.forceRemoveTask(gid)
  if (await hasPausedOwner()) {
    throw new AppError(
      ErrorCode.TaskRemoveCleanupPartial,
      'Restored HTTP task is still present in the engine'
    )
  }
}

// Windows engine responses use forward slashes. Do not resolve symlinks
// or fold case when checking ownership of an existing output.
function sameOutput(actual: string, expected: string): boolean {
  return process.platform === 'win32'
    ? actual.replaceAll('\\', '/') === expected.replaceAll('\\', '/')
    : actual === expected
}
