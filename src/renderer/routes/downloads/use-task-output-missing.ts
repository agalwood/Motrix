import { transport } from '@renderer/lib/transport'
import { Queries } from '@shared/protocol/queries'
import { checkTaskFileExistsResultSchema } from '@shared/schemas/check-task-file'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import { useCallback, useEffect, useRef, useState } from 'react'

// Keep the last scan across navigation, including in manual-only mode.
let lastMissing = new Map<string, string>()

export function taskOutputPath(task: DownloadTask) {
  const path = task.finalPath || task.diskPath
  return task.status === TaskStatus.Completed &&
    !task.storageOperation &&
    path &&
    path !== task.saveDir
    ? path
    : null
}

export function useTaskOutputMissing(
  tasks: readonly DownloadTask[],
  ready: boolean,
  manualOnly: boolean | null,
  view: string
) {
  const [missing, setMissing] = useState(lastMissing)
  const [checking, setChecking] = useState(false)
  const currentTasks = useRef(tasks)
  currentTasks.current = tasks
  const run = useRef<(() => void) | null>(null)
  const refresh = useCallback(() => run.current?.(), [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: entering another list view starts a new scan, while live progress updates do not.
  useEffect(() => {
    setChecking(false)
    if (__MOTRIX_TARGET__ !== 'electron' || !ready) return
    let disposed = false
    let pending = false
    const check = async () => {
      if (pending || document.hidden) return
      pending = true
      setChecking(true)
      const next = new Map(lastMissing)
      const items = currentTasks.current.values()
      const worker = async () => {
        for (const task of items) {
          if (disposed) return
          const path = taskOutputPath(task)
          next.delete(task.id)
          if (!path) continue
          try {
            const result = checkTaskFileExistsResultSchema.safeParse(
              await transport.invoke(Queries.CheckTaskFileExists, {
                taskId: task.id,
              })
            )
            if (
              result.success &&
              !result.data.exists &&
              !result.data.unavailable
            )
              next.set(task.id, path)
          } catch {
            // An unavailable path cannot be confirmed missing.
          }
        }
      }
      // Bound simultaneous disk/IPC requests even for a long download history.
      await Promise.all(Array.from({ length: 4 }, worker))
      if (disposed) return
      lastMissing = next
      setMissing(next)
      pending = false
      setChecking(false)
    }
    run.current = check
    if (manualOnly === false) {
      window.addEventListener('focus', check)
      void check()
    }
    return () => {
      disposed = true
      run.current = null
      window.removeEventListener('focus', check)
    }
  }, [ready, manualOnly, view])

  return { missing, checking, refresh }
}
