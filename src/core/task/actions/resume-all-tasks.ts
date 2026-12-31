import { canResume } from '@shared/types/task-actions'
import { type BulkTaskActionResult, runBulkTaskAction } from './pause-all-tasks'
import { resumeTask } from './resume-task'
import type { TaskActionDeps } from './shared'

export async function resumeAllTasks(
  deps: TaskActionDeps
): Promise<BulkTaskActionResult> {
  const result = await runBulkTaskAction(
    deps.taskManager
      .getAll()
      .filter(canResume)
      // Queued downloads restart through their queue, within its limits.
      .filter((task) => !deps.queueControl?.isQueued(task.id))
      .map((task) => task.id),
    deps,
    resumeTask
  )
  await deps.queueControl?.resumeAll()
  return result
}
