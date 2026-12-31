import { AsyncLocalStorage } from 'node:async_hooks'
import type { EventBus } from '@core/events/event-bus'
import type { Logger } from '@core/logger'
import {
  currentWindow,
  nextWindowStart,
  stoppedSince,
} from '@shared/lib/queue-schedule'
import { Events } from '@shared/protocol/events'
import {
  DEFAULT_QUEUE_CONCURRENCY,
  DEFAULT_QUEUE_ID,
  type DownloadQueue,
  type DownloadQueueCommandResult,
  type DownloadQueueError,
  type DownloadQueueStatus,
  type DownloadQueuesSnapshot,
  type DownloadQueueView,
  downloadQueueCommandSchema,
  type QueueItem,
} from '@shared/schemas/download-queue'
import { type DownloadTask, TaskKind, TaskStatus } from '@shared/types/task'
import { canPause, canResume } from '@shared/types/task-actions'
import {
  type DownloadQueueStore,
  makeDefaultQueue,
} from './download-queue-store'

const TICK_MS = 5_000
const RETRY_MS = 30_000
/** Longer than a poll cycle, so a stale snapshot cannot look like a pause. */
const RESUME_SETTLE_MS = 15_000

export type SettleUserControl = (succeeded: boolean) => void

/** Hooks that explicit user controls report through `TaskActionDeps`. */
export interface TaskQueueControl {
  /**
   * Report an explicit control before calling the engine. The returned function
   * must be called once the engine request has settled.
   */
  noteUserPause(taskId: string): SettleUserControl
  noteUserResume(taskId: string): SettleUserControl
  pauseAll(): Promise<void>
  resumeAll(): Promise<void>
  isQueued(taskId: string): boolean
}

export interface DownloadQueueManagerDeps {
  store: DownloadQueueStore
  eventBus: EventBus
  log: Pick<Logger, 'warn' | 'error' | 'info'>
  getTask(taskId: string): DownloadTask | undefined
  /** Must not report back through `TaskQueueControl`. */
  pauseTask(taskId: string): Promise<void>
  resumeTask(taskId: string): Promise<void>
  isEngineReady(): boolean
  getGlobalLimit(): number
  newId(): string
  now?: () => number
}

/** Holding an engine slot: downloading, or waiting for the engine to start it. */
function isActive(task: DownloadTask): boolean {
  return (
    task.status === TaskStatus.Downloading ||
    task.status === TaskStatus.Queued ||
    task.status === TaskStatus.FetchingMetadata
  )
}

function isSettled(task: DownloadTask): boolean {
  return (
    task.status === TaskStatus.Completed ||
    task.status === TaskStatus.Error ||
    task.status === TaskStatus.Removed ||
    task.status === TaskStatus.Seeding ||
    task.status === TaskStatus.Finalizing
  )
}

export function canQueueTask(task: DownloadTask): boolean {
  return (
    (task.kind === TaskKind.Direct || task.kind === TaskKind.Bt) &&
    task.status !== TaskStatus.MetadataReady &&
    !task.storageOperation &&
    !isSettled(task)
  )
}

function newItem(taskId: string): QueueItem {
  return { taskId, held: false, manual: false, owned: false }
}

/**
 * Owns queue state and drives the engine towards it. Every state change and
 * engine request runs on one promise chain; `reconcile` is idempotent and
 * derives what to do from the clock and the current task snapshots, so a
 * missed timer (sleep, clock change) is corrected by the next pass.
 */
export class DownloadQueueManager implements TaskQueueControl {
  private queues: DownloadQueue[] = []
  private chain: Promise<unknown> = Promise.resolve()
  private timer: ReturnType<typeof setInterval> | null = null
  private started = false
  private scheduled = false
  private dirty = false
  private lastPublished = ''
  /** Tasks this process has resumed for a queue, and when. */
  private readonly resumed = new Map<string, number>()
  /** Tasks with a user's pause or resume still in flight. */
  private readonly userPending = new Map<string, 'pause' | 'resume'>()
  /** Tasks seen failed, so that a retry can be recognised. */
  private readonly errored = new Set<string>()
  private stopping = false
  private unreadable = false
  /** Tasks seen at least once, so that a later absence means "removed". */
  private readonly seen = new Set<string>()
  private readonly retryAt = new Map<string, number>()
  private readonly failing = new Set<string>()
  private loaded: Promise<void> | null = null

  constructor(private readonly deps: DownloadQueueManagerDeps) {}

  private readonly onTasksChanged = () => this.schedule()

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  load(): Promise<void> {
    this.loaded ??= this.deps.store.load().then(
      (queues) => {
        this.queues = queues
      },
      (err) => {
        // Start the app without queues, and never overwrite the unread file.
        this.unreadable = true
        this.queues = [makeDefaultQueue()]
        this.deps.log.error({ err }, 'could not read download queues')
      }
    )
    return this.loaded
  }

  /** Call once persisted tasks have been restored into the task list. */
  async start(): Promise<void> {
    await this.load()
    if (this.started) return
    this.started = true
    this.stopping = false
    // Restoring is complete: an entry without a task now is stale.
    for (const queue of this.queues)
      for (const item of queue.items) this.seen.add(item.taskId)
    this.deps.eventBus.on(Events.TaskUpdated, this.onTasksChanged)
    this.timer = setInterval(() => this.schedule(), TICK_MS)
    this.timer.unref?.()
    await this.reconcile()
  }

  async stop(): Promise<void> {
    this.started = false
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.deps.eventBus.off(Events.TaskUpdated, this.onTasksChanged)
    await this.chain
  }

  // Captured at construction. TaskUpdated is often emitted from inside a task
  // mutation, and work chained from that listener would inherit its async
  // context; the task lock then rejects the pause or resume half way through.
  private readonly outsideTaskMutation = AsyncLocalStorage.snapshot()

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(
      () => this.outsideTaskMutation(operation) as Promise<T>
    )
    this.chain = result.catch(() => {})
    return result
  }

  private schedule(): void {
    if (this.scheduled || !this.started) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      void this.reconcile()
    })
  }

  reconcile(): Promise<void> {
    return this.run(async () => {
      try {
        await this.reconcileNow()
      } catch (err) {
        this.deps.log.error({ err }, 'download queue reconcile failed')
      }
    })
  }

  // ── queries ────────────────────────────────────────────────

  snapshot(): DownloadQueuesSnapshot {
    const now = this.now()
    return {
      queues: this.queues.map((queue) => this.view(queue, now)),
      globalLimit: this.deps.getGlobalLimit(),
    }
  }

  isQueued(taskId: string): boolean {
    return this.find(taskId) !== null
  }

  hasQueue(id: string): boolean {
    return this.queues.some((queue) => queue.id === id)
  }

  private find(
    taskId: string
  ): { queue: DownloadQueue; item: QueueItem } | null {
    for (const queue of this.queues) {
      const item = queue.items.find((entry) => entry.taskId === taskId)
      if (item) return { queue, item }
    }
    return null
  }

  private isOpen(queue: DownloadQueue, now: number): boolean {
    if (!queue.enabled || queue.paused) return false
    if (!queue.schedule?.enabled || queue.forcedAt !== null) return true
    return currentWindow(queue.schedule, now) !== null
  }

  private view(queue: DownloadQueue, now: number): DownloadQueueView {
    const schedule = queue.schedule?.enabled ? queue.schedule : null
    const window = schedule ? currentWindow(schedule, now) : null
    const nextStart = schedule ? nextWindowStart(schedule, now) : null
    const activeCount = queue.items.filter((item) => {
      const task = this.deps.getTask(item.taskId)
      return task !== undefined && isActive(task)
    }).length
    let status: DownloadQueueStatus
    if (!queue.enabled) status = 'disabled'
    else if (queue.paused) status = 'paused'
    else if (!this.isOpen(queue, now)) {
      if (nextStart === null) status = 'scheduleFinished'
      else
        status = queue.items.some((item) => {
          const task = this.deps.getTask(item.taskId)
          return task?.status === TaskStatus.Paused && task.downloadedBytes > 0
        })
          ? 'scheduleStopped'
          : 'scheduled'
    } else status = activeCount > 0 ? 'running' : 'idle'
    return {
      ...structuredClone(queue),
      status,
      activeCount,
      nextStart,
      nextStop: window?.end ?? null,
      engineError: queue.items.some((item) => this.failing.has(item.taskId)),
    }
  }

  // ── commands ───────────────────────────────────────────────

  async execute(raw: unknown): Promise<DownloadQueueCommandResult> {
    const parsed = downloadQueueCommandSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, error: 'invalid' }
    await this.load()
    return this.run(async () => {
      const command = parsed.data
      const fail = (error: DownloadQueueError) =>
        ({ ok: false, error }) as const
      let createdId: string | undefined
      const byId = (id: string) => this.queues.find((queue) => queue.id === id)
      const nameTaken = (name: string, except?: string) =>
        this.queues.some(
          (queue) =>
            queue.id !== except &&
            queue.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        )
      const before = structuredClone(this.queues)

      if (command.action === 'create') {
        if (nameTaken(command.name)) return fail('duplicateName')
        createdId = this.deps.newId()
        this.queues.push({
          id: createdId,
          name: command.name,
          enabled: true,
          paused: false,
          pausedByAll: false,
          forcedAt: null,
          maxConcurrent: command.maxConcurrent ?? DEFAULT_QUEUE_CONCURRENCY,
          schedule: null,
          items: [],
        })
      } else if (command.action === 'unassign') {
        for (const taskId of command.taskIds) this.detach(taskId)
      } else {
        const queue = byId(command.id)
        if (!queue) return fail('notFound')
        switch (command.action) {
          case 'update': {
            if (command.name !== undefined) {
              if (nameTaken(command.name, queue.id))
                return fail('duplicateName')
              queue.name = command.name
            }
            if (command.enabled !== undefined) {
              queue.enabled = command.enabled
              if (!command.enabled) queue.forcedAt = null
            }
            if (command.maxConcurrent !== undefined)
              queue.maxConcurrent = command.maxConcurrent
            // Saving an unchanged schedule must not end a manual start.
            if (
              command.schedule !== undefined &&
              JSON.stringify(command.schedule) !==
                JSON.stringify(queue.schedule)
            ) {
              queue.schedule = command.schedule
              // A new schedule replaces an earlier manual override.
              queue.forcedAt = null
            }
            break
          }
          case 'delete': {
            if (queue.id === DEFAULT_QUEUE_ID) return fail('defaultQueue')
            // Its downloads keep their current state and leave queue control.
            this.queues = this.queues.filter((entry) => entry !== queue)
            break
          }
          case 'start': {
            queue.enabled = true
            queue.paused = false
            queue.pausedByAll = false
            const schedule = queue.schedule
            queue.forcedAt =
              schedule?.enabled && !currentWindow(schedule, this.now())
                ? this.now()
                : null
            for (const item of queue.items) this.retryAt.delete(item.taskId)
            break
          }
          case 'pause': {
            queue.paused = true
            queue.pausedByAll = false
            queue.forcedAt = null
            // An explicit queue pause also covers manually started members.
            for (const item of queue.items) {
              const task = this.deps.getTask(item.taskId)
              if (task && isActive(task)) item.owned = true
              item.manual = false
            }
            break
          }
          case 'assign': {
            for (const taskId of command.taskIds) {
              const task = this.deps.getTask(taskId)
              if (!task || !canQueueTask(task)) return this.rollback(before)
            }
            const open = this.isOpen(queue, this.now())
            for (const taskId of new Set(command.taskIds)) {
              if (queue.items.some((item) => item.taskId === taskId)) continue
              this.detach(taskId)
              const task = this.deps.getTask(taskId) as DownloadTask
              // Putting a running download into a closed queue stops it now.
              queue.items.push({
                ...newItem(taskId),
                owned: !open && isActive(task),
              })
            }
            break
          }
          case 'move': {
            const from = queue.items.findIndex(
              (item) => item.taskId === command.taskId
            )
            if (from < 0) return fail('notFound')
            const [item] = queue.items.splice(from, 1)
            queue.items.splice(command.toIndex, 0, item)
            break
          }
        }
      }

      try {
        await this.save()
      } catch (err) {
        this.queues = before
        this.deps.log.error({ err }, 'could not save download queues')
        return fail('saveFailed')
      }
      if (this.started) await this.reconcileNow()
      this.publish()
      return { ok: true, ...(createdId ? { id: createdId } : {}) }
    })
  }

  private rollback(before: DownloadQueue[]): DownloadQueueCommandResult {
    this.queues = before
    return { ok: false, error: 'unsupportedTask' }
  }

  private detach(taskId: string): void {
    for (const queue of this.queues) {
      queue.items = queue.items.filter((item) => item.taskId !== taskId)
    }
    this.retryAt.delete(taskId)
    this.failing.delete(taskId)
    this.resumed.delete(taskId)
  }

  // ── user controls ──────────────────────────────────────────

  // Synchronous on purpose: a queue resume already in flight checks `held`
  // when it returns and pauses again, so the user's pause always wins. While the
  // user's request is in flight the task snapshot is stale, so reconcile leaves
  // the item alone.
  noteUserPause(taskId: string): SettleUserControl {
    return this.noteControl(taskId, 'pause', () => ({
      held: true,
      owned: false,
      manual: false,
    }))
  }

  noteUserResume(taskId: string): SettleUserControl {
    return this.noteControl(taskId, 'resume', (queue) => ({
      held: false,
      manual: !this.isOpen(queue, this.now()),
    }))
  }

  private noteControl(
    taskId: string,
    control: 'pause' | 'resume',
    patch: (queue: DownloadQueue) => Partial<QueueItem>
  ): SettleUserControl {
    const found = this.find(taskId)
    if (!found) return () => {}
    const previous = { ...found.item }
    Object.assign(found.item, patch(found.queue))
    this.userPending.set(taskId, control)
    this.resumed.delete(taskId)
    this.retryAt.delete(taskId)
    this.dirty = true
    this.schedule()
    return (succeeded) => {
      this.userPending.delete(taskId)
      const item = this.find(taskId)?.item
      if (item && !succeeded) Object.assign(item, previous)
      this.dirty = true
      this.schedule()
    }
  }

  pauseAll(): Promise<void> {
    return this.run(async () => {
      for (const queue of this.queues) {
        if (queue.paused || queue.items.length === 0) continue
        queue.paused = true
        queue.pausedByAll = true
        queue.forcedAt = null
        // The bulk pause that follows is not one of this queue's requests.
        for (const item of queue.items) this.resumed.delete(item.taskId)
      }
      this.dirty = true
      await this.flush()
    })
  }

  resumeAll(): Promise<void> {
    return this.run(async () => {
      for (const queue of this.queues) {
        for (const item of queue.items) item.held = false
        if (!queue.pausedByAll) continue
        queue.paused = false
        queue.pausedByAll = false
      }
      this.dirty = true
      if (this.started) await this.reconcileNow()
      else await this.flush()
    })
  }

  // ── reconciliation ─────────────────────────────────────────

  private async reconcileNow(): Promise<void> {
    const now = this.now()
    if (!this.deps.isEngineReady()) {
      // A restarted engine restores its own pause state.
      this.resumed.clear()
    } else {
      for (const queue of [...this.queues]) {
        await this.reconcileQueue(queue, now)
      }
    }
    await this.flush()
    this.publish()
  }

  private async save(): Promise<void> {
    if (this.unreadable) throw new Error('download queue file was not readable')
    await this.deps.store.save(this.queues)
  }

  private async flush(): Promise<void> {
    if (!this.dirty) return
    this.dirty = false
    try {
      await this.save()
    } catch (err) {
      this.dirty = true
      this.deps.log.error({ err }, 'could not save download queues')
    }
  }

  private publish(): void {
    const snapshot = this.snapshot()
    const serialized = JSON.stringify(snapshot)
    if (serialized === this.lastPublished) return
    this.lastPublished = serialized
    this.deps.eventBus.emit(Events.DownloadQueuesChanged, snapshot)
  }

  private set(item: QueueItem, patch: Partial<QueueItem>): void {
    for (const [key, value] of Object.entries(patch)) {
      if (item[key as keyof QueueItem] !== value) this.dirty = true
    }
    Object.assign(item, patch)
  }

  private async reconcileQueue(
    queue: DownloadQueue,
    now: number
  ): Promise<void> {
    if (
      queue.forcedAt !== null &&
      (!queue.schedule?.enabled ||
        stoppedSince(queue.schedule, queue.forcedAt, now) ||
        currentWindow(queue.schedule, now))
    ) {
      // Inside a window the schedule takes over and will stop the queue.
      queue.forcedAt = null
      this.dirty = true
    }
    const removed = queue.items.filter((item) => {
      if (this.deps.getTask(item.taskId)) {
        this.seen.add(item.taskId)
        return false
      }
      return this.seen.has(item.taskId)
    })
    if (removed.length > 0) {
      queue.items = queue.items.filter((item) => !removed.includes(item))
      this.dirty = true
    }

    const open = this.isOpen(queue, now)
    for (const item of queue.items) {
      const task = this.deps.getTask(item.taskId)
      if (!task || this.userPending.has(item.taskId)) continue
      if (task.status === TaskStatus.Error) this.errored.add(item.taskId)
      if (isSettled(task)) {
        this.set(item, { owned: false, manual: false, held: false })
        this.failing.delete(item.taskId)
      } else if (isActive(task)) {
        // A retried download comes back under the queue's control.
        if (this.errored.delete(item.taskId))
          this.set(item, { owned: true, held: false, manual: false })
        else if (open && !item.manual && !item.held)
          this.set(item, { owned: true })
        if (open) this.failing.delete(item.taskId)
      } else if (task.status === TaskStatus.Paused) {
        const since = this.resumed.get(item.taskId)
        if (since === undefined || Math.abs(now - since) > RESUME_SETTLE_MS) {
          this.resumed.delete(item.taskId)
          this.set(item, { owned: false, manual: false })
        }
        if (!open || item.held) this.failing.delete(item.taskId)
      }
    }

    const active = queue.items.filter((item) => {
      const task = this.deps.getTask(item.taskId)
      return task !== undefined && isActive(task)
    })

    if (!open) {
      for (const item of active) {
        if (this.stopping) return
        if (item.owned && !this.userPending.has(item.taskId))
          await this.pause(item, now)
      }
      return
    }

    // A download the user is resuming already claims its slot.
    let running =
      active.length +
      queue.items.filter(
        (item) =>
          this.userPending.get(item.taskId) === 'resume' &&
          !active.includes(item)
      ).length
    for (const item of [...active].reverse()) {
      if (running <= queue.maxConcurrent) break
      if (this.userPending.has(item.taskId)) continue
      if (item.owned && (await this.pause(item, now))) running--
    }
    for (const item of queue.items) {
      if (running >= queue.maxConcurrent || this.stopping) break
      if (!this.deps.isEngineReady()) break
      const task = this.deps.getTask(item.taskId)
      if (!task || item.held || item.manual || !canResume(task)) continue
      if (item.owned || task.storageOperation) continue
      if (this.userPending.has(item.taskId)) continue
      if ((this.retryAt.get(item.taskId) ?? 0) > now) continue
      if (await this.resume(item, now)) running++
    }
  }

  private async pause(item: QueueItem, now: number): Promise<boolean> {
    const task = this.deps.getTask(item.taskId)
    if (!task || !canPause(task)) return false
    if ((this.retryAt.get(item.taskId) ?? 0) > now) return false
    try {
      await this.deps.pauseTask(item.taskId)
    } catch (err) {
      this.recordFailure(item.taskId, now, err, 'pause')
      return false
    }
    this.failing.delete(item.taskId)
    this.resumed.delete(item.taskId)
    this.set(item, { owned: false })
    return true
  }

  private async resume(item: QueueItem, now: number): Promise<boolean> {
    // Persist ownership first: after a crash the queue must still know that it
    // started this download and may have to stop it.
    this.set(item, { owned: true })
    await this.flush()
    this.resumed.set(item.taskId, now)
    try {
      await this.deps.resumeTask(item.taskId)
    } catch (err) {
      this.resumed.delete(item.taskId)
      this.set(item, { owned: false })
      this.recordFailure(item.taskId, now, err, 'resume')
      return false
    }
    this.failing.delete(item.taskId)
    if (item.held) {
      try {
        await this.deps.pauseTask(item.taskId)
      } catch (err) {
        this.recordFailure(item.taskId, now, err, 'pause')
      }
      this.resumed.delete(item.taskId)
      this.set(item, { owned: false })
      return false
    }
    return true
  }

  private recordFailure(
    taskId: string,
    now: number,
    err: unknown,
    operation: 'pause' | 'resume'
  ): void {
    this.retryAt.set(taskId, now + RETRY_MS)
    this.failing.add(taskId)
    this.deps.log.warn(
      { err, taskId, operation },
      'download queue engine request failed; will retry'
    )
  }
}
