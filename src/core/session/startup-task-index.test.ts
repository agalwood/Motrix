// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TaijiStartupGuard } from '@core/engine/taiji/taiji-startup-guard'
import { TaskInstancePhase, TaskKind, TaskStatus } from '@shared/types/task'
import { makeInstanceRow, makeTaskRow } from '@test-utils/task-rows'
import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { MotrixDatabase } from './motrix-database'
import {
  createStartupTaskReader,
  indexStartupTasks,
} from './startup-task-index'

function owner(i: number, status = TaskStatus.Queued) {
  const id = `task-${i}`
  const gid = (i + 1).toString(16).padStart(16, '0')
  const task = makeTaskRow(id, TaskKind.Direct)
  const instance = makeInstanceRow(id, id, gid, TaskInstancePhase.HttpDownload)
  task.aggStatus = instance.status = status
  task.finalPath = instance.diskPath = `/downloads/${id}`
  return { task, instances: [instance] }
}

it('reads an unchanged database once across authorization and multiple release batches', async () => {
  const db = new MotrixDatabase(':memory:')
  db.init()
  try {
    const tasks = Array.from({ length: 2000 }, (_, i) =>
      owner(i, i === 0 ? TaskStatus.Completed : TaskStatus.Queued)
    )
    db.database.transaction(() => {
      for (const task of tasks) db.saveTaskWithInstances(task)
    })()
    const reads = vi.spyOn(db, 'getAllTasks')
    const released: string[] = []
    const removeResult = vi.fn().mockResolvedValue(undefined)
    const gids = tasks.map((p) => p.instances[0].gid!)
    const guard = new TaijiStartupGuard({
      createTaskReader: () => createStartupTaskReader(db),
      countPending: () => db.countPendingEngineTasks(),
      removeResult,
      rpc: {
        getNativeCapabilities: async () => ({
          schemaVersion: 1,
          version: 'taiji/0.9.3',
          rpcExtensions: [],
        }),
        getGlobalOption: async () => ({
          'motrix-startup-tasks': JSON.stringify(
            gids.map((gid) => [gid, true])
          ),
        }),
        tellStatus: vi.fn().mockResolvedValue({ status: 'complete' }),
        forceRemove: vi.fn(),
        changeGlobalOption: vi.fn(async (options: Record<string, string>) => {
          released.push(...JSON.parse(options['motrix-release-startup']))
          return 'OK' as const
        }),
        discardStartupTask: vi.fn(),
        releaseStartupTasks: vi.fn(),
        listStartupTasks: vi.fn(),
      },
      authorizeResume: async (gid, pair) => pair?.instances[0].gid === gid,
    })
    const boot = await guard.prepare([])
    expect(boot.pendingTasks).toBe(1999)
    await boot.reconcile(() => false)
    expect(removeResult).toHaveBeenCalledWith(gids[0])
    expect(released).toEqual(gids.slice(1))
    expect(reads).toHaveBeenCalledOnce()
  } finally {
    db.close()
  }
})

it('refreshes the startup index on local writes and external commits', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'motrix-startup-index-'))
  const file = path.join(dir, 'tasks.db')
  const db = new MotrixDatabase(file)
  db.init()
  try {
    const read = createStartupTaskReader(db)
    const first = read()
    const pair = owner(0, TaskStatus.Completed)
    db.saveTaskWithInstances(pair)
    const second = read()
    expect(second).not.toBe(first)
    expect(second.completed.has(pair.instances[0].gid!)).toBe(true)
    const other = new Database(file)
    try {
      other
        .prepare('DELETE FROM tasks WHERE motrix_id=?')
        .run(pair.task.motrixId)
    } finally {
      other.close()
    }
    expect(read().completed.size).toBe(0)
  } finally {
    db.close()
    rmSync(dir, { force: true, recursive: true })
  }
})

it('holds ambiguous owners instead of granting a write or discarding a result', () => {
  const a = owner(0),
    b = owner(1)
  b.instances[0].gid = a.instances[0].gid
  const index = indexStartupTasks([a, b])
  expect(index.owners.get(a.instances[0].gid!)).toBeNull()
  expect(index.held.has(a.instances[0].gid!)).toBe(true)
})

it('holds ephemeral HLS children without making them independent tasks', () => {
  const gid = 'b'.repeat(16)
  const task = makeTaskRow('hls', TaskKind.Hls)
  const segment = makeInstanceRow(
    'segment',
    'hls',
    null,
    TaskInstancePhase.HlsSegment
  )
  segment.payload = { nativeMediaGid: gid }
  const index = indexStartupTasks([{ task, instances: [segment] }])
  expect(index.held.has(gid)).toBe(true)
  expect(index.owners.has(gid)).toBe(false)
})

it('holds a paused BT owner while its committed storage binding is pending', () => {
  const pair = owner(12, TaskStatus.Paused)
  pair.task.kind = TaskKind.Bt
  pair.instances[0].phase = TaskInstancePhase.BtDownload
  pair.instances[0].payload.pendingStorageBinding = {
    target: pair.task.finalPath,
  }
  expect(indexStartupTasks([pair]).held.has(pair.instances[0].gid!)).toBe(true)
})
