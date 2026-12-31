import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { EventBus } from '@core/events/event-bus'
import type { MotrixDatabase } from '@core/session/motrix-database'
import type { SessionManager } from '@core/session/session-manager'
import type { DownloadTask } from '@shared/types/task'
import {
  type BulkTaskCommandResult,
  isStoppedTaskStatus,
} from '@shared/types/task-actions'
import { readYtdlpRestart } from '@shared/types/ytdlp-restart'
import type { Logger } from '../../logger'
import { stopRestoredHttpRetry } from '../direct-task-retry'
import type { MediaMetaStore } from '../media-meta-store'
import { getMediaMetaPath } from '../media-task-files'
import { collectTaskGids } from '../task-instance'
import type { TaskManager } from '../task-manager'

interface Candidate {
  id: string
  gids: readonly string[]
}

export interface ClearStoppedTasksDeps {
  mediaMetaStore?: Pick<MediaMetaStore, 'remove'>
  cancelMedia?: (taskId: string) => Promise<void>
  taskManager: Pick<TaskManager, 'getAll' | 'getById' | 'remove'>
  adapter: Pick<
    EngineAdapter,
    'removeDownloadResults' | 'getTaskStatus' | 'forceRemoveTask'
  >
  db: Pick<MotrixDatabase, 'deleteTasks'>
  taskPersistence: Pick<SessionManager, 'runExclusivePersistence'>
  eventBus: Pick<EventBus, 'emit'>
  log: Pick<Logger, 'info' | 'warn'>
  /**
   * Immediate TaskUpdated publication (TaskUpdatePublisher.publishNow).
   * This action already coalesces N deletions into its one closing
   * broadcast, so it flushes immediately instead of waiting out the window.
   */
  publishTaskUpdateNow: () => void
  deleteParentTasks?: (
    taskIds: readonly string[],
    deleteParents: () => void | Promise<void>
  ) => Promise<void>
  runTaskMutation?: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
}

function taskGids(task: DownloadTask): string[] {
  return [...collectTaskGids(task)].sort()
}

function sameGids(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((gid, index) => gid === right[index])
  )
}

function snapshotCandidates(tasks: readonly DownloadTask[]): Candidate[] {
  return tasks
    .filter((task) => isStoppedTaskStatus(task.status))
    .map((task) => ({ id: task.id, gids: taskGids(task) }))
}

export async function clearStoppedTasks(
  deps: ClearStoppedTasksDeps,
  taskIds?: readonly string[]
): Promise<BulkTaskCommandResult> {
  const allowed = taskIds ? new Set(taskIds) : null
  const candidates = snapshotCandidates(
    deps.taskManager.getAll().filter((task) => !allowed || allowed.has(task.id))
  )
  // A retry may reclaim the same GID. Hold the task locks before inspecting
  // or stopping restored transfers, through the durable parent deletion.
  const run = () => clearUnderMutation(deps, candidates)
  return deps.runTaskMutation
    ? deps.runTaskMutation(
        candidates.map((item) => item.id),
        run
      )
    : run()
}

function currentCandidate(deps: ClearStoppedTasksDeps, candidate: Candidate) {
  const current = deps.taskManager.getById(candidate.id)
  return current &&
    isStoppedTaskStatus(current.status) &&
    sameGids(candidate.gids, taskGids(current))
    ? current
    : undefined
}

async function clearUnderMutation(
  deps: ClearStoppedTasksDeps,
  candidates: Candidate[]
): Promise<BulkTaskCommandResult> {
  const succeeded: string[] = []
  const cleaned: Candidate[] = []

  // Keep normal history cleanup batched. A failed live-owner check
  // excludes only its own task from the purge and parent deletion.
  const flatGids: string[] = []
  const spans: { candidate: Candidate; start: number }[] = []
  let failedTasks = 0
  let firstFailure: { err: unknown; taskId: string; gid: string } | null = null
  for (const candidate of candidates) {
    const task = currentCandidate(deps, candidate)
    if (!task) continue
    try {
      await stopRestoredHttpRetry(task, deps.adapter)
    } catch (err) {
      failedTasks += 1
      firstFailure ??= { err, taskId: task.id, gid: task.engineTaskId }
      continue
    }
    spans.push({ candidate, start: flatGids.length })
    flatGids.push(...candidate.gids)
  }
  let settled: PromiseSettledResult<void>[] | null = []
  if (flatGids.length > 0) {
    try {
      settled = await deps.adapter.removeDownloadResults(flatGids)
    } catch (err) {
      // Transport-level failure: nothing was confirmed cleaned, so every
      // candidate is retained — the same outcome the serial loop produced
      // when each individual round-trip failed.
      settled = null
      deps.log.warn({ err }, 'clearStoppedTasks engine cleanup failed')
    }
  }
  if (settled) {
    // Aggregate failures into ONE warning: a chunk-level transport failure
    // surfaces as per-entry rejections for potentially the entire history,
    // and per-candidate logging would turn that into an O(N) log storm
    // (dev-mode logging is a synchronous file write).
    for (const { candidate, start } of spans) {
      const failedAt = candidate.gids.findIndex(
        (_gid, index) => settled[start + index]?.status !== 'fulfilled'
      )
      if (failedAt === -1) {
        cleaned.push(candidate)
        continue
      }
      failedTasks += 1
      if (!firstFailure) {
        const entry = settled[start + failedAt]
        firstFailure = {
          err: entry?.status === 'rejected' ? entry.reason : undefined,
          taskId: candidate.id,
          gid: candidate.gids[failedAt],
        }
      }
    }
    if (firstFailure) {
      deps.log.warn(
        { ...firstFailure, failedTasks },
        'clearStoppedTasks engine cleanup failed'
      )
    }
  }

  // A paused yt-dlp task keeps a resume folder on disk. cancelMedia deletes it,
  // and the task must still be in the task list when it runs.
  for (const candidate of cleaned) {
    const task = currentCandidate(deps, candidate)
    if (!task || !readYtdlpRestart(task)?.tmpDirName) continue
    await deps.cancelMedia?.(task.id).catch((err) => {
      deps.log.warn({ err, taskId: task.id }, 'Failed to remove resume folder')
    })
  }

  const count = await deps.taskPersistence.runExclusivePersistence(async () => {
    const ids = cleaned
      .filter((candidate) => currentCandidate(deps, candidate))
      .map((candidate) => candidate.id)

    if (ids.length === 0) return 0

    const mediaPaths = ids.flatMap((id) => {
      const task = deps.taskManager.getById(id)
      const metaPath = task && getMediaMetaPath(task)
      return metaPath ? [metaPath] : []
    })

    const deleteParents = (): void => {
      deps.db.deleteTasks(ids)
      for (const id of ids) deps.taskManager.remove(id)
    }
    if (deps.deleteParentTasks) {
      await deps.deleteParentTasks(ids, deleteParents)
    } else {
      deleteParents()
    }
    succeeded.push(...ids)
    for (const metaPath of mediaPaths) {
      await deps.mediaMetaStore?.remove(metaPath).catch((err) => {
        deps.log.warn({ err, metaPath }, 'Failed to remove media metadata')
      })
    }
    deps.publishTaskUpdateNow()
    return ids.length
  })
  deps.log.info(
    { candidateCount: candidates.length, count },
    'clearStoppedTasks removed terminal tasks'
  )
  const removed = new Set(succeeded)
  return {
    succeeded,
    failed: candidates
      .filter((c) => !removed.has(c.id))
      .map((c) => ({
        taskId: c.id,
        reason: 'Task changed or engine cleanup failed',
      })),
  }
}
