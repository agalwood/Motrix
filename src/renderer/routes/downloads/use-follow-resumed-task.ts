import { isTaskAvailable } from '@shared/lib/task-navigation'
import type { DownloadTask } from '@shared/types/task'
import { readYtdlpRestart } from '@shared/types/ytdlp-restart'
import { useEffect, useRef } from 'react'
import { useDownloadsSelection } from './store'
import { useDownloadsView } from './view-preferences'

interface FollowedTask {
  id: string
  key: string
  inspectorVisible: boolean
}

/**
 * Resuming a big yt-dlp download after a restart replaces the task with a new
 * one (new id) that keeps the same resume folder name. Follow it: when the
 * selected task is gone and its successor shows up, select the successor and
 * keep the inspector open.
 */
export function useFollowResumedTask(tasks: readonly DownloadTask[]): void {
  const committedIds = useDownloadsSelection(
    (state) => state.committedSelectedIds
  )
  const select = useDownloadsSelection((state) => state.select)
  const inspectorVisible = useDownloadsView((state) => state.inspectorVisible)
  const followed = useRef<FollowedTask | null>(null)

  useEffect(() => {
    const current = tasks.find((task) => committedIds.has(task.id))
    if (current) {
      const key = readYtdlpRestart(current)?.tmpDirName
      followed.current = key ? { id: current.id, key, inspectorVisible } : null
      return
    }

    const last = followed.current
    // Wait while the old task is still listed, or when nothing was followed.
    if (!last || tasks.some((task) => task.id === last.id)) return

    const successor = tasks.find(
      (task) =>
        task.id !== last.id &&
        isTaskAvailable(task.status) &&
        readYtdlpRestart(task)?.tmpDirName === last.key
    )
    if (!successor) return

    followed.current = { ...last, id: successor.id }
    select(successor.id)
    if (last.inspectorVisible) {
      useDownloadsView.getState().setInspectorVisible(true)
    }
  }, [tasks, committedIds, inspectorVisible, select])
}
