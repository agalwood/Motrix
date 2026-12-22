import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MotrixDatabase } from '@core/session/motrix-database'
import { SessionManager } from '@core/session/session-manager'
import {
  btStoragePayload,
  createBtDirectStoragePlan,
  parseBtFileLayout,
} from '@core/task/bt-storage-layout'
import { TaskManager } from '@core/task/task-manager'
import { encode } from '@motrix/torrent'
import { TaskInstancePhase, TaskKind, TaskStatus } from '@shared/types/task'
import { binary, start } from '@test-utils/taiji'
import { makeInstanceRow, makeTaskRow } from '@test-utils/task-rows'
import { expect, it } from 'vitest'

it.skipIf(!existsSync(binary))(
  'replays the selected file without widening a paused orphan after a second restart',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'motrix-bt-replay-'))
    const db = new MotrixDatabase(path.join(root, 'motrix.db'))
    let engine: Awaited<ReturnType<typeof start>> | undefined
    try {
      db.init()
      const names = ['a.bin', 'b.bin', 'c.bin']
      const bytes = Buffer.from(
        encode({
          info: {
            name: 'fixture',
            'piece length': 16384,
            pieces: Buffer.alloc(60, 5),
            files: names.map((name) => ({ length: 16384, path: [name] })),
          },
        })
      )
      const torrentMetaPath = path.join(root, 'fixture.torrent')
      await writeFile(torrentMetaPath, bytes)
      const layout = await parseBtFileLayout(bytes)
      const finalPath = path.join(root, 'fixture')
      const plan = createBtDirectStoragePlan(finalPath, layout, torrentMetaPath)
      const task = {
        ...makeTaskRow('fixture', TaskKind.Bt),
        infoHash: layout.infoHash,
        torrentMetaPath,
        finalPath,
        finalName: 'fixture',
        fileCount: 3,
        totalBytes: 16384,
        aggStatus: TaskStatus.Paused,
      }
      const old = '1111222233334444'
      const instance = {
        ...makeInstanceRow('i', 'fixture', old, TaskInstancePhase.BtDownload),
        diskPath: finalPath,
        status: task.aggStatus,
        payload: btStoragePayload(plan.layout),
      }
      const files = names.map((name, fileIndex) => ({
        fileIndex,
        selected: fileIndex === 1,
        path: path.join(finalPath, name),
        size: 16384,
      }))
      db.saveTaskWithInstancesAndFiles({ task, instances: [instance], files })
      let gid: string | undefined
      for (const round of [1, 2]) {
        engine = await start(root)
        const tasks = new TaskManager()
        await new SessionManager(
          tasks,
          engine.rpc,
          db,
          engine.adapter
        ).restore()
        const restored = tasks.getById(task.motrixId)!
        expect(restored.bt?.selectedFiles).toEqual([1])
        expect(restored.engineTaskId).not.toBe(old)
        if (round === 2) expect(restored.engineTaskId).toBe(gid)
        gid = restored.engineTaskId
        expect(
          (await engine.adapter.getTaskFiles(gid))
            .filter((file) => file.selected)
            .map((file) => file.index)
        ).toEqual([1])
        expect((await engine.rpc.tellStatus(gid)).status).toBe('paused')
        expect(
          db.getTaskFiles(task.motrixId).map((file) => file.selected)
        ).toEqual([false, true, false])
        await engine.close()
        engine = undefined
      }
    } finally {
      await engine?.close()
      db.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)
