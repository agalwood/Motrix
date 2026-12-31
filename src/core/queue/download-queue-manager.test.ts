import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventBus } from '@core/events/event-bus'
import { Events } from '@shared/protocol/events'
import { DEFAULT_QUEUE_ID } from '@shared/schemas/download-queue'
import { type DownloadTask, TaskKind, TaskStatus } from '@shared/types/task'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DownloadQueueManager } from './download-queue-manager'
import { createDownloadQueueStore } from './download-queue-store'

const at = (h: number, m = 0, day = 5) => new Date(2026, 0, day, h, m).getTime()
const Q = DEFAULT_QUEUE_ID

describe('DownloadQueueManager', () => {
  let dir: string
  let file: string
  let now: number
  let ready: boolean
  let tasks: Map<string, DownloadTask>
  let calls: string[]
  let manager: DownloadQueueManager
  let failResume: Set<string>
  let onResume: ((id: string) => void) | undefined
  let nextId = 0
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  let eventBus: EventBus

  const add = (id: string, status = TaskStatus.Paused) =>
    tasks.set(id, {
      id,
      status,
      kind: TaskKind.Direct,
      downloadedBytes: 0,
      instances: [],
    } as unknown as DownloadTask)
  const set = (id: string, status: TaskStatus) => {
    const task = tasks.get(id)
    if (task) tasks.set(id, { ...task, status })
  }
  const active = () =>
    [...tasks.values()]
      .filter((t) => t.status === TaskStatus.Downloading)
      .map((t) => t.id)

  function build() {
    return new DownloadQueueManager({
      store: createDownloadQueueStore(file, log),
      eventBus,
      log,
      getTask: (id) => tasks.get(id),
      pauseTask: async (id) => {
        calls.push(`pause ${id}`)
        set(id, TaskStatus.Paused)
      },
      resumeTask: async (id) => {
        calls.push(`resume ${id}`)
        if (failResume.has(id)) throw new Error('rpc down')
        set(id, TaskStatus.Downloading)
        onResume?.(id)
      },
      isEngineReady: () => ready,
      getGlobalLimit: () => 10,
      newId: () => `q${++nextId}`,
      now: () => now,
    })
  }

  async function assign(ids: string[], id = Q) {
    for (const taskId of ids) if (!tasks.has(taskId)) add(taskId)
    await manager.execute({ action: 'assign', id, taskIds: ids })
  }
  const update = (patch: Record<string, unknown>, id = Q) =>
    manager.execute({ action: 'update', id, ...patch })
  const nightly = {
    enabled: true,
    kind: 'weekly',
    days: [0, 1, 2, 3, 4, 5, 6],
    startTime: '01:00',
    stopTime: '07:00',
  }
  const view = (id = Q) => manager.snapshot().queues.find((q) => q.id === id)!

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'motrix-queues-'))
    file = path.join(dir, 'download-queues.json')
    now = at(12)
    ready = true
    tasks = new Map()
    calls = []
    failResume = new Set()
    onResume = undefined
    eventBus = new EventBus()
    manager = build()
    await manager.start()
  })
  afterEach(async () => {
    await manager.stop()
    await rm(dir, { recursive: true, force: true })
  })

  it('provides a default queue and starts in order up to the limit', async () => {
    await update({ maxConcurrent: 2 })
    await assign(['a', 'b', 'c', 'd'])
    expect(active()).toEqual(['a', 'b'])
    set('a', TaskStatus.Completed)
    await manager.reconcile()
    expect(active()).toEqual(['b', 'c'])
    set('b', TaskStatus.Error)
    await manager.reconcile()
    expect(active()).toEqual(['c', 'd'])
    expect(calls).toEqual(['resume a', 'resume b', 'resume c', 'resume d'])
  })

  // Regression: the real task lock rejected a resume that inherited the
  // context of the mutation which emitted TaskUpdated, after the engine had
  // already started it, so the queue overshot its limit.
  it('does not run engine actions inside the emitter’s async context', async () => {
    const mutation = new AsyncLocalStorage<string>()
    const seen: Array<string | undefined> = []
    onResume = () => seen.push(mutation.getStore())
    await update({ maxConcurrent: 1 })
    await assign(['a', 'b'])
    mutation.run('lock on a', () => {
      set('a', TaskStatus.Completed)
      eventBus.emit(Events.TaskUpdated, [])
    })
    await vi.waitFor(() => expect(active()).toEqual(['b']))
    expect(seen).toEqual([undefined, undefined])
  })

  it('fills a freed slot when the task list changes', async () => {
    await update({ maxConcurrent: 1 })
    await assign(['a', 'b'])
    set('a', TaskStatus.Completed)
    eventBus.emit(Events.TaskUpdated, [])
    await vi.waitFor(() => expect(active()).toEqual(['b']))
  })

  it('counts engine-waiting tasks against the limit', async () => {
    await update({ maxConcurrent: 1 })
    await assign(['a', 'b'])
    set('a', TaskStatus.Queued)
    await manager.reconcile()
    expect(calls).toEqual(['resume a'])
  })

  it('pauses the excess from the end when the limit is lowered', async () => {
    await assign(['a', 'b', 'c'])
    await update({ maxConcurrent: 1 })
    expect(active()).toEqual(['a'])
    await update({ maxConcurrent: 3 })
    expect(active()).toEqual(['a', 'b', 'c'])
  })

  it('does not restart a download the user paused', async () => {
    await update({ maxConcurrent: 1 })
    await assign(['a', 'b'])
    manager.noteUserPause('a')
    set('a', TaskStatus.Paused)
    await manager.reconcile()
    await manager.reconcile()
    expect(active()).toEqual(['b'])
    set('b', TaskStatus.Completed)
    await manager.reconcile()
    expect(active()).toEqual([])
  })

  it('lets a user pause win over a resume in flight', async () => {
    onResume = (id) => manager.noteUserPause(id)
    await assign(['a'])
    expect(active()).toEqual([])
    expect(calls).toEqual(['resume a', 'pause a'])
  })

  it('leaves a manual start outside the schedule alone', async () => {
    await update({ schedule: nightly })
    await assign(['a', 'b'])
    expect(active()).toEqual([])
    manager.noteUserResume('a')
    set('a', TaskStatus.Downloading)
    await manager.reconcile()
    now = at(1, 0, 6)
    await manager.reconcile()
    now = at(7, 0, 6)
    await manager.reconcile()
    expect(active()).toEqual(['a'])
    expect(calls).toEqual(['resume b', 'pause b'])
  })

  it('never touches downloads outside every queue', async () => {
    add('other', TaskStatus.Downloading)
    add('parked')
    await update({ schedule: nightly })
    await assign(['a'])
    await manager.execute({ action: 'pause', id: Q })
    expect(tasks.get('other')?.status).toBe(TaskStatus.Downloading)
    expect(tasks.get('parked')?.status).toBe(TaskStatus.Paused)
    expect(calls).toEqual([])
  })

  it('starts and stops at the scheduled times and repeats', async () => {
    now = at(0, 30)
    await update({ schedule: nightly })
    await assign(['a'])
    expect(view().status).toBe('scheduled')
    expect(view().nextStart).toBe(at(1))
    now = at(1)
    await manager.reconcile()
    expect(active()).toEqual(['a'])
    expect(view()).toMatchObject({ status: 'running', nextStop: at(7) })
    tasks.set('a', { ...tasks.get('a')!, downloadedBytes: 1 })
    now = at(7)
    await manager.reconcile()
    expect(active()).toEqual([])
    expect(view().status).toBe('scheduleStopped')
    now = at(1, 0, 6)
    await manager.reconcile()
    expect(active()).toEqual(['a'])
  })

  it('pauses a running download moved into a waiting queue', async () => {
    const created = await manager.execute({ action: 'create', name: 'Night' })
    const night = (created as { id: string }).id
    await update({ schedule: nightly }, night)
    await assign(['a'])
    await assign(['a'], night)
    expect(active()).toEqual([])
    expect(view().items).toEqual([])
    expect(view(night).items.map((i) => i.taskId)).toEqual(['a'])
  })

  it('keeps overlapping schedules independent', async () => {
    const created = await manager.execute({ action: 'create', name: 'Early' })
    const early = (created as { id: string }).id
    await update({ schedule: nightly })
    await update(
      { schedule: { ...nightly, startTime: '02:00', stopTime: '03:00' } },
      early
    )
    await assign(['a'])
    await assign(['b'], early)
    now = at(2, 30, 6)
    await manager.reconcile()
    expect(active()).toEqual(['a', 'b'])
    now = at(3, 0, 6)
    await manager.reconcile()
    expect(active()).toEqual(['a'])
  })

  it('applies an edited or removed schedule at once', async () => {
    await update({ schedule: nightly })
    await assign(['a'])
    now = at(2, 0, 6)
    await manager.reconcile()
    await update({ schedule: { ...nightly, startTime: '03:00' } })
    expect(active()).toEqual([])
    await update({ schedule: null })
    expect(active()).toEqual(['a'])
  })

  it('manual start overrides the schedule until the next stop', async () => {
    await update({ schedule: nightly })
    await assign(['a'])
    await manager.execute({ action: 'start', id: Q })
    expect(active()).toEqual(['a'])
    now = at(8, 0, 6)
    await manager.reconcile()
    expect(active()).toEqual([])
    expect(view().forcedAt).toBeNull()
  })

  it('pauses, resumes and disables a queue', async () => {
    await assign(['a'])
    await manager.execute({ action: 'pause', id: Q })
    expect(active()).toEqual([])
    await manager.execute({ action: 'start', id: Q })
    expect(active()).toEqual(['a'])
    await update({ enabled: false })
    expect(active()).toEqual([])
    expect(view().status).toBe('disabled')
  })

  it('pause all stops queues from refilling and resume all restores them', async () => {
    await update({ maxConcurrent: 1 })
    await assign(['a', 'b'])
    await manager.pauseAll()
    set('a', TaskStatus.Paused)
    await manager.reconcile()
    expect(active()).toEqual([])
    await manager.resumeAll()
    expect(active()).toEqual(['a'])
  })

  describe('user controls while the engine request is in flight', () => {
    it('keeps a manual pause when the task still looks active', async () => {
      add('a', TaskStatus.Downloading)
      await assign(['a'])
      const settle = manager.noteUserPause('a')
      await manager.reconcile()
      set('a', TaskStatus.Paused)
      settle(true)
      await manager.reconcile()
      expect(calls).not.toContain('resume a')
      expect(view().items[0].held).toBe(true)
    })

    it('keeps a manual resume made outside the window', async () => {
      now = at(12)
      await update({ schedule: nightly })
      await assign(['a'])
      const settle = manager.noteUserResume('a')
      await manager.reconcile()
      set('a', TaskStatus.Downloading)
      settle(true)
      await manager.reconcile()
      expect(view().items[0].manual).toBe(true)
      expect(calls).toEqual([])
    })

    it('does not send a second resume beside the user’s own', async () => {
      await update({ maxConcurrent: 1 })
      await manager.execute({ action: 'pause', id: Q })
      await assign(['a', 'b'])
      await manager.execute({ action: 'start', id: Q })
      await manager.execute({ action: 'pause', id: Q })
      calls.length = 0
      manager.noteUserResume('a')
      await update({ name: 'Any' })
      expect(calls).toEqual([])
    })

    it('restores the item when the engine refuses the pause', async () => {
      await assign(['a'])
      manager.noteUserPause('a')(false)
      await manager.reconcile()
      expect(view().items[0]).toMatchObject({ held: false, owned: true })
    })
  })

  it('takes back a download that fell back to paused', async () => {
    await assign(['a'])
    calls.length = 0
    set('a', TaskStatus.Paused)
    await manager.reconcile()
    expect(calls).toEqual([])
    now += 20_000
    await manager.reconcile()
    await manager.reconcile()
    expect(calls).toEqual(['resume a'])
  })

  it('pauses a retried download when its queue is closed', async () => {
    await assign(['a'])
    set('a', TaskStatus.Error)
    await manager.reconcile()
    now = at(12)
    await update({ schedule: nightly })
    set('a', TaskStatus.Downloading)
    await manager.reconcile()
    expect(tasks.get('a')?.status).toBe(TaskStatus.Paused)
  })

  it('keeps a manual start when an unchanged schedule is saved', async () => {
    now = at(12)
    await update({ schedule: nightly })
    await assign(['a'])
    await manager.execute({ action: 'start', id: Q })
    await update({ name: 'Renamed', schedule: nightly })
    expect(active()).toEqual(['a'])
  })

  it('drops entries whose task no longer exists after a restart', async () => {
    await assign(['a'])
    await manager.stop()
    tasks.delete('a')
    manager = build()
    await manager.start()
    expect(view().items).toEqual([])
  })

  it('manages names, order, moves and deletion', async () => {
    const created = await manager.execute({ action: 'create', name: 'Films' })
    const films = (created as { id: string }).id
    expect(await manager.execute({ action: 'create', name: 'films' })).toEqual({
      ok: false,
      error: 'duplicateName',
    })
    await update({ name: 'Movies' }, films)
    await update({ enabled: false }, films)
    await assign(['a', 'b', 'c'], films)
    await manager.execute({
      action: 'move',
      id: films,
      taskId: 'c',
      toIndex: 0,
    })
    expect(view(films).items.map((i) => i.taskId)).toEqual(['c', 'a', 'b'])
    await manager.execute({ action: 'unassign', taskIds: ['a'] })
    expect(view(films).name).toBe('Movies')
    expect(view(films).items).toHaveLength(2)
    expect(await manager.execute({ action: 'delete', id: Q })).toEqual({
      ok: false,
      error: 'defaultQueue',
    })
    await manager.execute({ action: 'delete', id: films })
    expect(manager.snapshot().queues).toHaveLength(1)
    expect(tasks.get('b')?.status).toBe(TaskStatus.Paused)
  })

  it('rejects ineligible tasks and invalid commands', async () => {
    add('done', TaskStatus.Completed)
    expect(
      await manager.execute({ action: 'assign', id: Q, taskIds: ['done'] })
    ).toEqual({ ok: false, error: 'unsupportedTask' })
    expect(await update({ maxConcurrent: 0 })).toEqual({
      ok: false,
      error: 'invalid',
    })
    expect(view().items).toEqual([])
  })

  it('drops removed downloads', async () => {
    await update({ maxConcurrent: 1 })
    await assign(['a', 'b'])
    tasks.delete('a')
    await manager.reconcile()
    expect(view().items.map((i) => i.taskId)).toEqual(['b'])
    expect(active()).toEqual(['b'])
  })

  it('backs off after an engine failure without blocking the queue', async () => {
    await update({ maxConcurrent: 1 })
    failResume.add('a')
    await assign(['a', 'b'])
    expect(active()).toEqual(['b'])
    expect(view().engineError).toBe(true)
    await manager.reconcile()
    expect(calls.filter((c) => c === 'resume a')).toHaveLength(1)
    set('b', TaskStatus.Completed)
    failResume.clear()
    now += 31_000
    await manager.reconcile()
    expect(active()).toEqual(['a'])
    expect(view().engineError).toBe(false)
  })

  it('waits for the engine', async () => {
    ready = false
    await assign(['a'])
    expect(calls).toEqual([])
    ready = true
    await manager.reconcile()
    expect(active()).toEqual(['a'])
  })

  it('recovers order, settings and ownership after a restart', async () => {
    await update({ maxConcurrent: 1, schedule: nightly })
    now = at(2)
    await assign(['a', 'b'])
    await manager.execute({ action: 'move', id: Q, taskId: 'b', toIndex: 0 })
    await manager.stop()

    // Closed during the window, reopened after the stop with `a` still running.
    now = at(9)
    calls = []
    manager = build()
    await manager.start()
    expect(view().items.map((i) => i.taskId)).toEqual(['b', 'a'])
    expect(view().maxConcurrent).toBe(1)
    expect(calls).toEqual(['pause a'])

    // Reopened inside a later window: restored paused tasks run again.
    now = at(3, 0, 6)
    await manager.reconcile()
    expect(active()).toEqual(['b'])
  })

  it('re-resumes its own task that the restart restored as paused', async () => {
    await assign(['a'])
    await manager.stop()
    set('a', TaskStatus.Paused)
    manager = build()
    await manager.start()
    expect(active()).toEqual(['a'])
  })

  it('keeps a user hold across restarts', async () => {
    await assign(['a'])
    manager.noteUserPause('a')
    set('a', TaskStatus.Paused)
    await manager.reconcile()
    await manager.stop()
    manager = build()
    await manager.start()
    expect(active()).toEqual([])
  })

  it('preserves a damaged file and keeps readable queues', async () => {
    await manager.stop()
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        queues: [
          {
            id: 'x',
            name: 'Bad schedule',
            schedule: { enabled: 1 },
            items: [],
          },
          { id: 'y', name: 'Good', schedule: null, items: [] },
        ],
      })
    )
    manager = build()
    await manager.start()
    expect(manager.snapshot().queues.map((q) => q.id)).toEqual([Q, 'y'])
    expect(
      (await readdir(dir)).some((name) => name.includes('.corrupt-'))
    ).toBe(true)
  })

  it('keeps the readable queues of a damaged file across restarts', async () => {
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        queues: [
          { ...view(), id: 'ok', name: 'Kept', status: undefined },
          { id: 'broken' },
        ],
      })
    )
    for (let run = 0; run < 2; run++) {
      await manager.stop()
      manager = build()
      await manager.start()
      expect(manager.snapshot().queues.map((q) => q.name)).toContain('Kept')
    }
  })

  it('writes a versioned file', async () => {
    await assign(['a'])
    expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(1)
  })
})
