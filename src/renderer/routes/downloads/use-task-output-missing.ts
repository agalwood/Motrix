import { transport } from '@renderer/lib/transport'
import { Queries } from '@shared/protocol/queries'
import { checkTaskFileExistsResultSchema } from '@shared/schemas/check-task-file'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import { useEffect, useState } from 'react'

const CHECK_INTERVAL_MS = 10_000

export function useTaskOutputMissing(task: DownloadTask): boolean {
  const outputPath = task.finalPath || task.diskPath
  const key =
    __MOTRIX_TARGET__ === 'electron' &&
    task.status === TaskStatus.Completed &&
    !task.storageOperation &&
    outputPath &&
    outputPath !== task.saveDir
      ? JSON.stringify([task.id, outputPath])
      : null
  const [missingKey, setMissingKey] = useState<string | null>(null)
  const taskId = task.id

  // Task rows are virtualized, so only mounted completed rows check disk.
  useEffect(() => {
    setMissingKey(null)
    if (!key) return

    let disposed = false
    let pending = false
    const check = async () => {
      if (pending || document.hidden) return
      pending = true
      try {
        const result = checkTaskFileExistsResultSchema.safeParse(
          await transport.invoke(Queries.CheckTaskFileExists, { taskId })
        )
        if (!disposed) {
          setMissingKey(
            result.success && !result.data.exists && !result.data.unavailable
              ? key
              : null
          )
        }
      } catch {
        if (!disposed) setMissingKey(null)
      } finally {
        pending = false
      }
    }

    void check()
    const interval = window.setInterval(check, CHECK_INTERVAL_MS)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      disposed = true
      window.clearInterval(interval)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [key, taskId])

  return key !== null && missingKey === key
}
