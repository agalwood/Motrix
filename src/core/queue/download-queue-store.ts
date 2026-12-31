import { readFile, rename } from 'node:fs/promises'
import type { Logger } from '@core/logger'
import {
  DEFAULT_QUEUE_CONCURRENCY,
  DEFAULT_QUEUE_ID,
  type DownloadQueue,
  downloadQueueSchema,
} from '@shared/schemas/download-queue'
import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'

const fileSchema = z.object({
  version: z.literal(1),
  queues: z.array(z.unknown()),
})

export interface DownloadQueueStore {
  load(): Promise<DownloadQueue[]>
  save(queues: readonly DownloadQueue[]): Promise<void>
}

export function makeDefaultQueue(): DownloadQueue {
  return {
    id: DEFAULT_QUEUE_ID,
    name: '',
    enabled: true,
    paused: false,
    pausedByAll: false,
    forcedAt: null,
    maxConcurrent: DEFAULT_QUEUE_CONCURRENCY,
    schedule: null,
    items: [],
  }
}

/**
 * Queues live in their own JSON file rather than the task database, so an
 * older Motrix build can still open the profile after a downgrade.
 */
export function createDownloadQueueStore(
  filePath: string,
  log: Pick<Logger, 'error'>
): DownloadQueueStore {
  async function preserveDamagedFile(err: unknown): Promise<void> {
    const backup = `${filePath}.corrupt-${Date.now()}`
    log.error(
      { err, backup },
      'download queue file is damaged; keeping a copy and using what is readable'
    )
    await rename(filePath, backup)
  }

  const save = (queues: readonly DownloadQueue[]) =>
    writeFileAtomic(
      filePath,
      `${JSON.stringify({ version: 1, queues }, null, 2)}\n`,
      { mode: 0o600 }
    )

  return {
    async load() {
      let raw: string
      try {
        raw = await readFile(filePath, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT')
          return [makeDefaultQueue()]
        throw err
      }
      const queues: DownloadQueue[] = []
      let damaged: unknown = null
      try {
        for (const entry of fileSchema.parse(JSON.parse(raw)).queues) {
          const parsed = downloadQueueSchema.safeParse(entry)
          if (parsed.success) queues.push(parsed.data)
          else damaged = parsed.error
        }
      } catch (err) {
        damaged = err
      }
      // A task belongs to at most one queue.
      const seen = new Set<string>()
      for (const queue of queues) {
        queue.items = queue.items.filter((item) => {
          if (seen.has(item.taskId)) return false
          seen.add(item.taskId)
          return true
        })
      }
      if (!queues.some((queue) => queue.id === DEFAULT_QUEUE_ID))
        queues.unshift(makeDefaultQueue())
      if (damaged) {
        await preserveDamagedFile(damaged)
        // Write the readable queues back, or a restart would lose them.
        await save(queues)
      }
      return queues
    },

    save,
  }
}
