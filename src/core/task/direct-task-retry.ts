import type {
  EngineAdapter,
  HttpRetryProxyMode,
} from '@core/engine/engine-adapter'
import type { AppliedDownloadProxyPolicyReader } from '@core/proxy/applied-download-proxy-policy'
import type { TaskManager } from '@core/task/task-manager'
import { AppError, ErrorCode } from '@shared/errors'
import { taskIdsPayloadSchema } from '@shared/schemas/bulk-task-command'
import { parseDirectReplayRecipe } from '@shared/schemas/direct-replay-recipe'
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
  if (!canRetryWithParameters(task) || !task.engineTaskId) return null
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

// Only a known inherited policy can move. Explicit request proxies, opaque
// engine options and legacy records keep the route held by the engine.
export async function directTaskRetryProxyMode(
  task: DownloadTask,
  adapter: EngineAdapter,
  policyKnown: boolean
): Promise<HttpRetryProxyMode> {
  const primary = task.instances.find(
    (instance) => instance.phase === TaskInstancePhase.HttpDownload
  )
  const recipe = parseDirectReplayRecipe(primary?.payload)
  if (
    !task.engineTaskId ||
    recipe?.engineContextVersion !== 1 ||
    !recipe.requestModifiers.every(
      (modifier) => modifier === 'headers' || modifier === 'cookies'
    )
  )
    return 'saved'
  // A failed hot update can leave the engine and proxy bridge out of sync.
  // An inherited request must wait for the new policy to be confirmed.
  if (!policyKnown) return 'blocked'
  if (!adapter.getHttpRetryProxyMode) return 'unsupported'
  return adapter.getHttpRetryProxyMode(
    task.engineTaskId,
    recipe.requestModifiers.includes('headers')
  )
}

export function createGetTaskHttpRetryAvailabilityHandler(
  taskManager: TaskManager,
  adapter: EngineAdapter,
  policy?: Pick<AppliedDownloadProxyPolicyReader, 'snapshot'>
) {
  return async (payload: unknown): Promise<string[]> => {
    const ids = [...new Set(taskIdsPayloadSchema.max(1000).parse(payload))]
    if (!adapter.canRetryDirectTask || !adapter.retryDirectTask) return []
    const available: string[] = []
    // Keep engine/database work bounded even for a large selection.
    for (const id of ids) {
      const task = taskManager.getById(id)
      const input = task && directTaskRetryInput(task)
      if (!task || !input || !(await adapter.canRetryDirectTask(input)))
        continue
      const mode = await directTaskRetryProxyMode(
        task,
        adapter,
        policy?.snapshot() != null
      )
      if (mode === 'current' || mode === 'saved') available.push(id)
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
  if (task.status !== TaskStatus.Error || !hasRetainedHttpRequestContext(task))
    return

  const gid = task.engineTaskId
  const input = directTaskRetryInput(task)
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
