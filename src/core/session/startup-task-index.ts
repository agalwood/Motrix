import { getLegacyQuarantinedGids } from '@core/legacy-import/legacy-task-policy'
import { isCompletedDirectOutput } from '@core/task/completed-direct-task-policy'
import { taskRowToDownloadTask } from '@core/task/task-row-to-download-task'
import { TaskInstancePhase, TaskKind, TaskStatus } from '@shared/types/task'
import type { MotrixDatabase, TaskWithInstances } from './motrix-database'

export function indexStartupTasks(pairs: readonly TaskWithInstances[]) {
  const completed = new Set<string>()
  const held = new Set<string>()
  const owners = new Map<string, TaskWithInstances | null>()
  for (const pair of pairs) {
    for (const gid of getLegacyQuarantinedGids(pair)) held.add(gid)
    for (const { gid, phase, payload } of pair.instances) {
      // A native HLS child is ephemeral. The media sweep removes it before
      // Ready. Never restart a transfer without its in-memory request keys.
      if (
        pair.task.kind === TaskKind.Hls &&
        phase === TaskInstancePhase.HlsSegment &&
        typeof payload.nativeMediaGid === 'string'
      )
        held.add(payload.nativeMediaGid)
      if (!gid) continue
      if (payload.pendingStorageBinding !== undefined) held.add(gid)
      const previous = owners.get(gid)
      if (previous === undefined) owners.set(gid, pair)
      else if (previous !== pair) {
        owners.set(gid, null)
        held.add(gid)
      }
    }
    if (pair.task.aggStatus !== TaskStatus.Completed) continue
    const task = taskRowToDownloadTask(pair.task, pair.instances)
    if (isCompletedDirectOutput(task) && task.engineTaskId)
      completed.add(task.engineTaskId)
  }
  return { completed, held, owners }
}

export type StartupTaskIndex = ReturnType<typeof indexStartupTasks>

// One reader per reconciliation. Check both this connection's writes and
// other connections' commits after asynchronous work, never once per GID.
export function createStartupTaskReader(db: MotrixDatabase) {
  const revision = db.database.prepare(
    'SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version'
  )
  let cached: StartupTaskIndex | undefined
  let previous: { writes: number; external: number } | undefined
  return (): StartupTaskIndex => {
    const current = revision.get() as { writes: number; external: number }
    if (
      !cached ||
      previous?.writes !== current.writes ||
      previous.external !== current.external
    ) {
      cached = indexStartupTasks(db.getAllTasks())
      previous = current
    }
    return cached
  }
}
