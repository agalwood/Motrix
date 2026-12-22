import type { DownloadTask } from '@shared/types/task'

/**
 * Projection applied at the TaskUpdated broadcast and ListTasks boundaries
 * (option E of the emit-coalescing design): `bt.trackers`,
 * `bt.announceList`, and `bt.magnetUri` are static per-task tracker data
 * that never changes between polls yet accounts for ~51% of a realistic
 * full-list payload's bytes. Dropping them from the hot path halves every
 * structured clone / JSON serialization; the inspector reads them on
 * demand through the full per-task `Queries.GetTaskDetail`.
 *
 * The STORED task keeps the full fields — persistence
 * (`SessionManager.buildTaskPayload`), restore (`adoptByMetadata`), and
 * the MDXP task/list mapper all read from TaskManager directly and are
 * deliberately untouched by this projection.
 */
export function slimTaskForBroadcast(task: DownloadTask): DownloadTask {
  // Sparse priorities can still be large for a whole-directory edit. The
  // inspector reads them with the file table, never on the hot polling path.
  if (task.instances?.some((item) => item.payload?.btTransferPolicy)) {
    task = {
      ...task,
      instances: task.instances.map((item) => {
        if (!item.payload.btTransferPolicy) return item
        const payload = { ...item.payload }
        delete payload.btTransferPolicy
        return { ...item, payload }
      }),
    }
  }
  const bt = task.bt
  if (!bt) return task
  if (
    bt.trackers.length === 0 &&
    bt.announceList.length === 0 &&
    bt.magnetUri === null &&
    bt.webSeeds === undefined
  ) {
    return task
  }
  return {
    ...task,
    bt: {
      ...bt,
      trackers: [],
      announceList: [],
      magnetUri: null,
      webSeeds: undefined,
    },
  }
}

export function slimTasksForBroadcast(
  tasks: readonly DownloadTask[]
): DownloadTask[] {
  return tasks.map(slimTaskForBroadcast)
}
