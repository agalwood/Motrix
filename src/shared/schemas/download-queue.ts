import { z } from 'zod'

export const DEFAULT_QUEUE_ID = 'default'
export const DEFAULT_QUEUE_CONCURRENCY = 3
/** Matches the engine-wide `maxConcurrentDownloads` upper bound. */
export const MAX_QUEUE_CONCURRENCY = 200
export const QUEUE_CONCURRENCY_PRESETS = [1, 2, 3, 5, 10] as const

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const [y, m, d] = value.split('-').map(Number)
    const date = new Date(Date.UTC(y, m - 1, d))
    return date.getUTCMonth() === m - 1 && date.getUTCDate() === d
  })

/**
 * Wall-clock schedule in the host's local time zone. A stop time earlier than
 * the start time ends on the following day.
 */
export const queueScheduleSchema = z
  .object({
    enabled: z.boolean(),
    kind: z.enum(['once', 'weekly']),
    /** Start date of a one-time schedule. */
    date: isoDate.optional(),
    /** Start days of a weekly schedule, 0 = Sunday. All seven means daily. */
    days: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    startTime: time,
    stopTime: time,
  })
  .refine((s) => s.startTime !== s.stopTime, { path: ['stopTime'] })
  .refine((s) => s.kind !== 'once' || s.date !== undefined, { path: ['date'] })
  .refine((s) => s.kind !== 'weekly' || s.days.length > 0, { path: ['days'] })
export type QueueSchedule = z.infer<typeof queueScheduleSchema>

const queueName = z.string().trim().min(1).max(80)
const concurrency = z.number().int().min(1).max(MAX_QUEUE_CONCURRENCY)
const taskIds = z.array(z.string().min(1)).min(1).max(10_000)

export const queueItemSchema = z.object({
  taskId: z.string().min(1),
  /** Paused by the user: the queue must not start it. */
  held: z.boolean().catch(false),
  /** Resumed by the user while the queue was closed: the queue leaves it alone. */
  manual: z.boolean().catch(false),
  /** Running under the queue's control, so the queue may pause it. */
  owned: z.boolean().catch(false),
})
export type QueueItem = z.infer<typeof queueItemSchema>

export const downloadQueueSchema = z.object({
  id: z.string().min(1),
  /** Empty only for an un-renamed default queue (localized by the UI). */
  name: z.string().max(80),
  enabled: z.boolean().catch(true),
  paused: z.boolean().catch(false),
  /** `paused` was set by the global Pause All and Resume All may lift it. */
  pausedByAll: z.boolean().catch(false),
  /** Time of a manual Start that overrides the schedule until the next stop. */
  forcedAt: z.number().nullable().catch(null),
  maxConcurrent: concurrency.catch(DEFAULT_QUEUE_CONCURRENCY),
  // An unreadable schedule must not turn into "run at any time".
  schedule: queueScheduleSchema.nullable(),
  items: z.array(queueItemSchema),
})
export type DownloadQueue = z.infer<typeof downloadQueueSchema>

export const downloadQueueCommandSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    name: queueName,
    maxConcurrent: concurrency.optional(),
  }),
  z.object({
    action: z.literal('update'),
    id: z.string().min(1),
    name: queueName.optional(),
    enabled: z.boolean().optional(),
    maxConcurrent: concurrency.optional(),
    schedule: queueScheduleSchema.nullable().optional(),
  }),
  z.object({ action: z.literal('delete'), id: z.string().min(1) }),
  z.object({ action: z.literal('start'), id: z.string().min(1) }),
  z.object({ action: z.literal('pause'), id: z.string().min(1) }),
  z.object({ action: z.literal('assign'), id: z.string().min(1), taskIds }),
  z.object({ action: z.literal('unassign'), taskIds }),
  z.object({
    action: z.literal('move'),
    id: z.string().min(1),
    taskId: z.string().min(1),
    toIndex: z.number().int().nonnegative(),
  }),
])
export type DownloadQueueCommand = z.infer<typeof downloadQueueCommandSchema>

export type DownloadQueueError =
  | 'invalid'
  | 'notFound'
  | 'duplicateName'
  | 'defaultQueue'
  | 'unsupportedTask'
  | 'saveFailed'

export type DownloadQueueCommandResult =
  { ok: true; id?: string } | { ok: false; error: DownloadQueueError }

export type DownloadQueueStatus =
  | 'disabled'
  | 'paused'
  | 'scheduled'
  | 'scheduleStopped'
  | 'scheduleFinished'
  | 'running'
  | 'idle'

export interface DownloadQueueView extends DownloadQueue {
  status: DownloadQueueStatus
  activeCount: number
  /** Epoch milliseconds, or null when the schedule has no such boundary. */
  nextStart: number | null
  nextStop: number | null
  /** The last engine request made for this queue failed; it will be retried. */
  engineError: boolean
}

export interface DownloadQueuesSnapshot {
  queues: DownloadQueueView[]
  /** The engine-wide limit, which also bounds every queue. */
  globalLimit: number
}
