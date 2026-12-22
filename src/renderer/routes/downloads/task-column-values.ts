import { mediaSelectionPhase } from '@shared/types/media-selection-task'
import { type DownloadTask, TaskStatus, TaskType } from '@shared/types/task'
import {
  getOutputSize,
  getTransferMetrics,
  isMediaProcessing,
  isMediaTask,
} from '@shared/utils/media-progress'

/** Until the media file is finalized, the Size column shows the known transfer total. */
export function getTaskSize(task: DownloadTask): number | null {
  if (mediaSelectionPhase(task)) return null
  const outputBytes = getOutputSize(task)
  if (outputBytes !== null || task.status === TaskStatus.Completed)
    return outputBytes
  return task.mediaProgress?.download.totalBytes ?? null
}

function awaitingTransfer(task: DownloadTask) {
  const schedule = task.scheduling
  return (
    schedule?.waiting ||
    schedule?.pool === 'check' ||
    schedule?.pool === 'synthesis'
  )
}

export function isTaskSpeedApplicable(
  task: DownloadTask,
  field: 'downloadSpeed' | 'uploadSpeed'
): boolean {
  if (mediaSelectionPhase(task) || awaitingTransfer(task)) return false
  if (isMediaTask(task)) {
    return (
      field === 'downloadSpeed' &&
      task.status === TaskStatus.Downloading &&
      task.mediaProgress?.phase === 'downloading'
    )
  }
  const downloading =
    task.status === TaskStatus.Downloading ||
    task.status === TaskStatus.FetchingMetadata
  if (field === 'downloadSpeed') return downloading
  return (
    (task.type === TaskType.Bt || task.type === TaskType.Magnet) &&
    (downloading || task.status === TaskStatus.Seeding)
  )
}

export function getTaskSpeed(
  task: DownloadTask,
  field: 'downloadSpeed' | 'uploadSpeed'
): number | null {
  const speed = task[field]
  return isTaskSpeedApplicable(task, field) &&
    Number.isFinite(speed) &&
    speed >= 0
    ? speed
    : null
}

export function isTaskEtaApplicable(task: DownloadTask): boolean {
  return (
    task.status === TaskStatus.Downloading &&
    !awaitingTransfer(task) &&
    !isMediaProcessing(task)
  )
}

export function getTaskEta(task: DownloadTask): number | null {
  if (!isTaskEtaApplicable(task)) return null
  return getTransferMetrics(task).etaSec
}

export function getTaskConnections(task: DownloadTask): number | null {
  if (awaitingTransfer(task)) return null
  const isBt = task.type === TaskType.Bt || task.type === TaskType.Magnet
  const active =
    task.status === TaskStatus.Downloading ||
    (isBt &&
      (task.status === TaskStatus.FetchingMetadata ||
        task.status === TaskStatus.Seeding))
  if (!active) return null
  return isBt ? (task.bt?.peers ?? 0) : task.connections
}

export function getTaskTimestamp(
  task: DownloadTask,
  field: 'createdAt' | 'finishedAt'
): number | null {
  // finishedAt also records failures in the domain model. Only successful
  // completion belongs in the Completed column, matching the inspector.
  if (field === 'finishedAt' && task.status !== TaskStatus.Completed)
    return null
  const timestamp = task[field]
  return timestamp !== null &&
    timestamp > 0 &&
    Number.isFinite(new Date(timestamp).getTime())
    ? timestamp
    : null
}
