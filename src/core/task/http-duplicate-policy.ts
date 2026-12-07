import { AppError, ErrorCode } from '@shared/errors'
import type { HttpDuplicateConflict } from '@shared/schemas/add-task'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus, TaskType } from '@shared/types/task'
import { outputNameIdentity, outputPathIdentity } from './output-path-identity'

export class HttpDuplicateConflictError extends AppError {
  constructor(public readonly conflict: HttpDuplicateConflict) {
    super(
      ErrorCode.HttpDuplicateConflict,
      `HTTP duplicate conflict: ${conflict.reason}`
    )
    this.name = 'HttpDuplicateConflictError'
  }
}

export type HttpDuplicateAdmission =
  | { action: 'create' }
  | {
      action: 'resume'
      existingTask: DownloadTask
      conflict: HttpDuplicateConflict
    }
  | { action: 'conflict'; conflict: HttpDuplicateConflict }

export interface InspectHttpDuplicateInput {
  finalName: string
  saveDir: string
}

const ACTIVE_HTTP_CONFLICT_STATUSES = new Set<TaskStatus>([
  TaskStatus.Downloading,
  TaskStatus.Queued,
  TaskStatus.Paused,
  TaskStatus.Seeding,
  TaskStatus.FetchingMetadata,
  TaskStatus.Finalizing,
])

export function inspectHttpDuplicate(
  tasks: readonly DownloadTask[],
  input: InspectHttpDuplicateInput
): HttpDuplicateAdmission {
  const normalizedName = outputNameIdentity(input.finalName)
  const targetDir = outputPathIdentity(input.saveDir)

  const candidates = tasks.filter((task) => {
    if (task.status === TaskStatus.Removed) return false
    if (outputPathIdentity(task.saveDir) !== targetDir) return false
    if (outputNameIdentity(task.finalName) !== normalizedName) return false
    return true
  })

  if (candidates.length === 0) return { action: 'create' }

  const active = candidates.find((task) =>
    ACTIVE_HTTP_CONFLICT_STATUSES.has(task.status)
  )
  if (active) {
    return {
      action: 'conflict',
      conflict: {
        reason: 'same-file-different-source',
        existingTaskId: active.id,
        existingTaskName: active.name,
        existingTaskStatus: active.status,
        canResume: false,
        canCreateCopy: true,
      },
    }
  }

  const resumable = candidates.find(
    (task) =>
      task.status === TaskStatus.Error &&
      (task.type === TaskType.Http || task.type === TaskType.Ftp)
  )
  if (resumable) {
    return {
      action: 'resume',
      existingTask: resumable,
      conflict: {
        reason: 'same-file-different-source',
        existingTaskId: resumable.id,
        existingTaskName: resumable.name,
        existingTaskStatus: resumable.status,
        canResume: true,
        canCreateCopy: true,
      },
    }
  }

  const completed = candidates.find(
    (task) => task.status === TaskStatus.Completed
  )
  if (completed) {
    return {
      action: 'conflict',
      conflict: {
        reason: 'completed-file-exists',
        existingTaskId: completed.id,
        existingTaskName: completed.name,
        existingTaskStatus: completed.status,
        canResume: false,
        canCreateCopy: true,
      },
    }
  }

  return { action: 'create' }
}
