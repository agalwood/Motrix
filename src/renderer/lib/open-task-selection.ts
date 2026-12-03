import { mediaSelectionPhase } from '@shared/types/media-selection-task'
import type { DownloadTask } from '@shared/types/task'
import { mediaSelection } from './media-selection'
import { openAddTaskDialog } from './open-add-task-dialog'
import { openMagnetFileSelection } from './open-magnet-file-selection'

export async function openTaskSelection(task: DownloadTask): Promise<boolean> {
  if (!mediaSelectionPhase(task)) return openMagnetFileSelection(task.id)
  // The host filters pending selections for the current operator and may have
  // already settled this row while an older snapshot was still on screen.
  const list = await mediaSelection({ action: 'list' })
  if (
    !list.some(
      (e) =>
        e.id === task.id && e.phase !== 'starting' && e.phase !== 'subtitles'
    )
  )
    return false
  await openAddTaskDialog({ tab: 'links', mediaSelectionId: task.id })
  return true
}
