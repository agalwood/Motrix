import type { Aria2TaskStatus } from '@core/engine/aria2/types'
import type { TaskManager } from '@core/task/task-manager'
import { TaskInstancePhase } from '@shared/types/task'

export interface PendingMagnetMetadataObserver {
  observe(raw: Aria2TaskStatus): boolean
}

export function shouldSkipForPendingMagnetMetadata(
  raw: Aria2TaskStatus,
  tracker: PendingMagnetMetadataObserver | null,
  tasks: Pick<TaskManager, 'getByEngineTaskId'>
): boolean {
  if (tracker?.observe(raw)) return true
  // A poll can hold an aria2 snapshot after cleanup has evicted its result.
  // The app continues to own the metadata phase until a swap or removal.
  return (
    tasks
      .getByEngineTaskId(raw.gid)
      ?.instances.some(
        (instance) =>
          instance.gid === raw.gid &&
          instance.phase === TaskInstancePhase.MagnetMetadataResolution
      ) ?? false
  )
}
