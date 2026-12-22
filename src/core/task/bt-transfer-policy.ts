import type { EngineAdapter } from '@core/engine/engine-adapter'
import { AppError, ErrorCode } from '@shared/errors'
import {
  type BtTransferPolicy,
  type BtTransferSettings,
  btTransferChangeSchema,
  btTransferPolicySchema,
  btTransferTargetSchema,
} from '@shared/schemas/bt-transfer-policy'
import {
  type DownloadTask,
  type TaskFile,
  TaskInstancePhase,
} from '@shared/types/task'
import { canEditBtTransferPolicy } from '@shared/types/task-actions'
import type { TaskManager } from './task-manager'

interface ReadDeps {
  taskManager: Pick<TaskManager, 'getById'>
  engine: Pick<EngineAdapter, 'getBtTransferSettings'>
}

interface WriteDeps extends ReadDeps {
  taskManager: Pick<TaskManager, 'getById' | 'set'>
  engine: Pick<
    EngineAdapter,
    'getTaskFiles' | 'getBtTransferSettings' | 'changeBtTransferSettings'
  >
  authorizeTaskWrite?: (task: DownloadTask) => Promise<void>
  runTaskMutation<T>(
    ids: readonly string[],
    operation: () => Promise<T>
  ): Promise<T>
  persistTask: (task: DownloadTask) => Promise<void>
  persistTaskFiles?: (
    task: DownloadTask,
    files: readonly TaskFile[]
  ) => Promise<void>
  publishTaskUpdate: () => void
  publishFiles: (taskId: string) => void
}

function invalidPolicy() {
  return new AppError(ErrorCode.InvalidSelection, 'task.transferPolicy.failed')
}

function ownedTask(deps: ReadDeps, id: string, gid: string) {
  const task = deps.taskManager.getById(id)
  if (!task || task.engineTaskId !== gid || !canEditBtTransferPolicy(task))
    throw invalidPolicy()
  return task
}

/** Only the BT payload instance carries replay state. A missing binding on
 * startup must not discard the saved policy along with the old engine ID. */
export function btReplayPolicy(task: DownloadTask): {
  transferPolicy?: BtTransferPolicy
} {
  const instance = task.instances?.find(
    (item) => item.phase === TaskInstancePhase.BtDownload
  )
  const saved = instance?.payload.btTransferPolicy
  if (saved === undefined) return {}
  const parsed = btTransferPolicySchema.safeParse(saved)
  if (!parsed.success) throw invalidPolicy()
  return { transferPolicy: parsed.data }
}

/** Persist a minimal snapshot from native readback, including effects of a
 * normal checkbox edit (deselection clears an elevated priority). */
export function withBtTransferPolicy(
  task: DownloadTask,
  files?: readonly TaskFile[],
  settings?: BtTransferSettings
): DownloadTask {
  const policy = btReplayPolicy(task).transferPolicy ?? {}
  if (settings) {
    if (settings.scheduler === 'sequential') policy.scheduler = 'sequential'
    else delete policy.scheduler
    if (settings.diskTier !== 'auto') policy.diskTier = settings.diskTier
    else delete policy.diskTier
  }
  const selectedFiles: number[] = []
  if (files) {
    const priorities: [number, number][] = []
    for (const file of files) {
      if (file.padding || !file.selected) continue
      selectedFiles.push(file.index)
      if (file.priority && file.priority > 0)
        priorities.push([file.index, file.priority])
    }
    if (!selectedFiles.length) throw invalidPolicy()
    if (priorities.length) policy.priorities = priorities
    else delete policy.priorities
  }
  return {
    ...task,
    ...(task.bt
      ? {
          bt: {
            ...task.bt,
            ...(files ? { selectedFiles } : {}),
            ...(settings
              ? { sequentialDownload: settings.scheduler === 'sequential' }
              : {}),
          },
        }
      : {}),
    instances: task.instances.map((item) => {
      if (
        item.phase !== TaskInstancePhase.BtDownload ||
        item.gid !== task.engineTaskId
      )
        return item
      const payload = { ...item.payload }
      if (Object.keys(policy).length) payload.btTransferPolicy = policy
      else delete payload.btTransferPolicy
      return { ...item, payload }
    }),
  }
}

export function createGetBtTransferPolicyHandler(deps: ReadDeps) {
  return async (raw: unknown): Promise<BtTransferSettings> => {
    const { taskId, engineTaskId } = btTransferTargetSchema.parse(raw)
    ownedTask(deps, taskId, engineTaskId)
    if (!deps.engine.getBtTransferSettings) throw invalidPolicy()
    const settings = await deps.engine.getBtTransferSettings(engineTaskId)
    ownedTask(deps, taskId, engineTaskId)
    return settings
  }
}

export function createSetBtTransferPolicyHandler(deps: WriteDeps) {
  return async (raw: unknown): Promise<BtTransferSettings> => {
    const parsed = btTransferChangeSchema.safeParse(raw)
    if (!parsed.success) throw invalidPolicy()
    const { taskId, engineTaskId, change } = parsed.data
    const current = () => ownedTask(deps, taskId, engineTaskId)
    return deps.runTaskMutation([taskId], async () => {
      const task = current()
      if (
        !deps.engine.changeBtTransferSettings ||
        !deps.engine.getBtTransferSettings ||
        (change.kind === 'priority' && !deps.persistTaskFiles)
      )
        throw invalidPolicy()
      await deps.authorizeTaskWrite?.(task)
      current()
      // A lost write response is ambiguous. Read back the actual policy before
      // updating replay state or acknowledging the edit to the caller.
      let writeError: unknown
      try {
        await deps.engine.changeBtTransferSettings(engineTaskId, change)
      } catch (error) {
        writeError = error
      }
      current()
      const [settings, files] = await Promise.all([
        deps.engine.getBtTransferSettings(engineTaskId),
        change.kind === 'priority'
          ? deps.engine.getTaskFiles(engineTaskId)
          : undefined,
      ])
      if (change.kind === 'priority') {
        const pending = new Set(change.indices)
        for (const file of files ?? [])
          if (
            !file.padding &&
            file.priority === change.priority &&
            file.selected === (change.priority !== -1)
          )
            pending.delete(file.index)
        if (pending.size) throw writeError ?? invalidPolicy()
      } else if (
        change.kind === 'disk'
          ? settings.diskTier !== change.diskTier
          : settings.scheduler !== change.scheduler
      ) {
        throw writeError ?? invalidPolicy()
      }
      const before = current()
      const updated = withBtTransferPolicy(before, files, settings)
      try {
        if (files && deps.persistTaskFiles)
          await deps.persistTaskFiles(updated, files)
        else await deps.persistTask(updated)
      } finally {
        // The engine already committed. Even if the local transaction failed,
        // keep its state for the next save and notify other open inspectors.
        const latest = current()
        deps.taskManager.set(
          taskId,
          latest === before
            ? updated
            : withBtTransferPolicy(latest, files, settings)
        )
        deps.publishTaskUpdate()
        deps.publishFiles(taskId)
      }
      return settings
    })
  }
}
