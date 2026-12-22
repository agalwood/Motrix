import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { encode } from '@motrix/torrent'
import { DEFAULT_ENGINE_SETTINGS } from '@shared/schemas/engine-settings'
import { TaskStatus } from '@shared/types/task'
import { bundled, start } from '@test-utils/taiji'
import { expect, it } from 'vitest'

it.skipIf(!process.env.MOTRIX_TAIJI_BIN && !existsSync(bundled))(
  'keeps the seed FIFO independent through pause, reorder, budget changes and restart',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'motrix-taiji-pools-'))
    const defaults = {
      ...DEFAULT_ENGINE_SETTINGS,
      dhtEnabled: false,
      btEnableLpd: false,
    }
    const settings = {
      ...defaults,
      maxConcurrentSeeds: 1,
      maxConcurrentChecks: 3,
      mediaSynthesisConcurrency: 4,
    }
    let daemon: Awaited<ReturnType<typeof start>> | undefined
    try {
      daemon = await start(root)
      const { adapter, rpc } = daemon
      await adapter.applySettings(settings, defaults)
      expect(await rpc.getGlobalOption()).toMatchObject({
        'max-concurrent-seeds': '1',
        'max-concurrent-checks': '3',
        'media-synthesis-concurrency': '4',
      })
      const gids: string[] = []
      for (let i = 0; i < 3; i++) {
        const payload = Buffer.alloc(16384, 37 + i)
        const name = `seed-${i}.bin`
        await writeFile(path.join(root, name), payload)
        const metadata = encode({
          info: {
            name,
            length: payload.length,
            'piece length': payload.length,
            pieces: createHash('sha1').update(payload).digest(),
          },
        })
        const gid = await adapter.addTorrent({
          metadata,
          saveDir: root,
          checkIntegrity: true,
          seedRatio: 0,
          seedTime: 0,
        })
        gids.push(gid)
        await expect
          .poll(async () => (await adapter.getTaskStatus(gid))?.status)
          .toBe(TaskStatus.Seeding)
      }
      const [, first, second] = gids
      const expected = {
        activeTasks: 1,
        waitingTasks: 2,
        pools: { download: 0, seed: 1, check: 0, synthesis: 0 },
      }
      await expect.poll(() => adapter.getGlobalStats()).toMatchObject(expected)
      expect((await rpc.getGlobalStat()).numActive).toBe('0')
      expect(await adapter.getTaskStatus(first)).toMatchObject({
        progress: 1,
        scheduling: { pool: 'seed', waiting: true, paused: false },
      })
      await adapter.pauseTask(first)
      expect(await adapter.getTaskStatus(first)).toMatchObject({
        status: TaskStatus.Paused,
        scheduling: { pool: 'download', waiting: true, paused: true },
      })
      expect(await adapter.listWaitingTaskIds(second)).toEqual([second])
      await adapter.resumeTask(first)
      expect(await adapter.listWaitingTaskIds(first)).toEqual([second, first])
      expect(await adapter.changePosition(first, 0, 'POS_SET')).toBe(0)
      expect(await adapter.listWaitingTaskIds(first)).toEqual([first, second])
      await adapter.applySettings(
        { ...settings, maxConcurrentSeeds: 0 },
        settings
      )
      await expect
        .poll(() => adapter.getGlobalStats())
        .toMatchObject({
          activeTasks: 3,
          waitingTasks: 0,
          pools: { download: 0, seed: 3 },
        })
      await daemon.close()
      daemon = undefined
      daemon = await start(root)
      await expect
        .poll(() => daemon!.adapter.getGlobalStats())
        .toMatchObject({
          activeTasks: 3,
          waitingTasks: 0,
          pools: { download: 0, seed: 3, check: 0, synthesis: 0 },
        })
      const snapshot = await daemon.adapter.listScheduledTasks()
      expect(snapshot.active.map((row) => row.gid).sort()).toEqual(
        [...gids].sort()
      )
      expect(
        snapshot.active.every(
          (row) => row.scheduling?.pool === 'seed' && !row.scheduling.waiting
        )
      ).toBe(true)
    } finally {
      await daemon?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
