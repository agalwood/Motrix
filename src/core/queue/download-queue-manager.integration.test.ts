// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventBus } from '@core/events/event-bus'
import { DEFAULT_QUEUE_ID } from '@shared/schemas/download-queue'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import {
  bundledAria2Exists,
  canBindLoopbackTcp,
  connectAdapter,
  spawnAria2ForTest,
} from '@test-utils/aria2'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import { DownloadQueueManager } from './download-queue-manager'
import { createDownloadQueueStore } from './download-queue-store'

const SIZE = 192 * 1024
const BODY = Buffer.from(Array.from({ length: SIZE }, (_, i) => i % 251))
const at = (h: number, m = 0) => new Date(2026, 0, 5, h, m).getTime()

/**
 * A deliberately poor server: a slow trickle with Range support. The first
 * request for `/cut` is dropped half way through its body.
 */
async function slowServer(ranges: string[]): Promise<Server> {
  let cut = false
  const server = createServer((req, res) => {
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    const start = match ? Number(match[1]) : 0
    const end = match?.[2] ? Number(match[2]) : SIZE - 1
    if (start > 0) ranges.push(`${req.url} ${start}`)
    res.writeHead(match ? 206 : 200, {
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
      ...(match ? { 'content-range': `bytes ${start}-${end}/${SIZE}` } : {}),
    })
    const drop = req.url === '/cut' && !cut
    if (drop) cut = true
    let offset = start
    const timer = setInterval(() => {
      if (drop && offset >= start + SIZE / 2) return res.destroy()
      const next = Math.min(offset + 8 * 1024, end + 1)
      res.write(BODY.subarray(offset, next))
      offset = next
      if (offset > end) res.end()
    }, 100)
    res.on('close', () => clearInterval(timer))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return server
}

describe.skipIf(!bundledAria2Exists() || !canBindLoopbackTcp())(
  'DownloadQueueManager with real aria2 and a slow server',
  () => {
    it('limits concurrency, stops and restarts on schedule, and keeps data intact', async () => {
      const baseDir = await mkdtemp(path.join(tmpdir(), 'motrix-queue-'))
      const ranges: string[] = []
      const server = await slowServer(ranges)
      const handle = await spawnAria2ForTest({
        baseDir,
        extraArgs: ['--retry-wait=1', '--max-tries=5'],
      })
      let disconnect: (() => void) | undefined
      let manager: DownloadQueueManager | undefined
      try {
        const connection = await connectAdapter(handle)
        disconnect = connection.disconnect
        const { rpc, adapter } = connection
        const tasks = new Map<string, DownloadTask>()
        const gids = new Map<string, string>()
        const port = (server.address() as AddressInfo).port
        for (const id of ['a', 'cut', 'c']) {
          const gid = await rpc.addUri([`http://127.0.0.1:${port}/${id}`], {
            pause: 'true',
            out: id,
            split: '1',
          })
          gids.set(id, gid)
          tasks.set(
            id,
            makeDownloadTask({
              id,
              engineTaskId: gid,
              status: TaskStatus.Paused,
            })
          )
        }
        const gid = (id: string) => gids.get(id) as string
        const refresh = async () => {
          for (const [id, task] of tasks) {
            const current = await adapter.getTaskStatus(gid(id))
            if (current)
              tasks.set(id, {
                ...task,
                status: current.status,
                downloadedBytes: current.downloadedBytes,
              })
          }
        }
        const statuses = () => [...tasks.values()].map((task) => task.status)
        let now = at(0, 59)
        const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
        manager = new DownloadQueueManager({
          store: createDownloadQueueStore(
            path.join(baseDir, 'download-queues.json'),
            log
          ),
          eventBus: new EventBus(),
          log,
          getTask: (id) => tasks.get(id),
          pauseTask: async (id) => {
            await adapter.pauseTask(gid(id))
            await refresh()
          },
          resumeTask: async (id) => {
            await adapter.resumeTask(gid(id))
            await refresh()
          },
          isEngineReady: () => true,
          getGlobalLimit: () => 10,
          newId: () => 'unused',
          now: () => now,
        })
        await manager.start()
        const id = DEFAULT_QUEUE_ID
        await manager.execute({
          action: 'update',
          id,
          maxConcurrent: 2,
          schedule: {
            enabled: true,
            kind: 'weekly',
            days: [0, 1, 2, 3, 4, 5, 6],
            startTime: '01:00',
            stopTime: '07:00',
          },
        })
        await manager.execute({
          action: 'assign',
          id,
          taskIds: ['a', 'cut', 'c'],
        })
        let peak = 0
        const step = async () => {
          await refresh()
          await manager?.reconcile()
          const active = await rpc.tellActive()
          peak = Math.max(peak, active.length)
        }

        await step()
        expect(statuses()).toEqual(Array(3).fill(TaskStatus.Paused))

        now = at(1)
        await vi.waitFor(
          async () => {
            await step()
            expect(tasks.get('a')?.downloadedBytes).toBeGreaterThan(0)
          },
          { timeout: 8_000, interval: 100 }
        )
        expect(tasks.get('c')?.status).toBe(TaskStatus.Paused)

        now = at(7)
        await vi.waitFor(
          async () => {
            await step()
            expect(statuses()).not.toContain(TaskStatus.Downloading)
          },
          { timeout: 8_000, interval: 100 }
        )

        now = at(1) + 24 * 3_600_000
        await vi.waitFor(
          async () => {
            await step()
            expect(statuses()).toEqual(Array(3).fill(TaskStatus.Completed))
          },
          { timeout: 30_000, interval: 100 }
        )
        expect(peak).toBe(2)
        expect(ranges.length).toBeGreaterThan(0)
        for (const name of ['a', 'cut', 'c']) {
          const file = await readFile(path.join(baseDir, name))
          expect(file.equals(BODY)).toBe(true)
        }
      } finally {
        await manager?.stop()
        disconnect?.()
        await handle.kill()
        server.closeAllConnections()
        server.close()
        await rm(baseDir, { recursive: true, force: true })
      }
    }, 60_000)
  }
)
