import {
  MediaProgressSchema,
  type MediaProgressSnapshot,
} from '@shared/schemas/media-progress'
import {
  type DownloadTask,
  TaskInstancePhase,
  TaskStatus,
} from '@shared/types/task'
import { isMediaTask } from '@shared/utils/media-progress'

const MIN_RATE_WINDOW_MS = 4_000
const MAX_RATE_WINDOW_MS = 20_000
const RATE_BUCKET_MS = 500

/** Tracks bytes received across concurrent streams, including between segment handoffs. */
export class MediaDownloadSpeed {
  private readonly buckets: { start: number; bytes: number }[] = []

  private windowMs = MIN_RATE_WINDOW_MS
  private lastArrival: number | undefined

  constructor(private startedAt: number) {}

  reset(now: number) {
    this.buckets.length = 0
    this.startedAt = now
    this.windowMs = MIN_RATE_WINDOW_MS
    this.lastArrival = undefined
  }

  sample(now: number, received: number, engineRate: number): number {
    const start = Math.floor(now / RATE_BUCKET_MS) * RATE_BUCKET_MS
    while (
      this.buckets.length &&
      this.buckets[0].start <= start - MAX_RATE_WINDOW_MS
    ) {
      this.buckets.shift()
    }
    if (received > 0) {
      // At low rates aria2 commits a whole piece only every few seconds.
      // Cover two observed arrivals, including a handoff between streams.
      if (
        this.lastArrival === undefined ||
        now - this.lastArrival >= RATE_BUCKET_MS
      ) {
        const gap = now - (this.lastArrival ?? this.startedAt)
        this.windowMs = Math.min(
          MAX_RATE_WINDOW_MS,
          Math.max(MIN_RATE_WINDOW_MS, gap * 2, this.windowMs * 0.85)
        )
        this.lastArrival = now
      }
      const latest = this.buckets.at(-1)
      if (latest?.start === start) latest.bytes += received
      else this.buckets.push({ start, bytes: received })
    }
    const bytes = this.buckets.reduce(
      (sum, bucket) =>
        bucket.start > start - this.windowMs ? sum + bucket.bytes : sum,
      0
    )
    const elapsed = Math.min(
      this.windowMs,
      Math.max(RATE_BUCKET_MS, now - this.startedAt)
    )
    return Math.round((bytes * 1000) / elapsed) || engineRate
  }
}

export function setMediaProgress(
  task: DownloadTask,
  snapshot: MediaProgressSnapshot
): void {
  task.mediaProgress = snapshot
  task.progress = snapshot.download.progress
  task.totalBytes = snapshot.download.totalBytes ?? 0
  task.sizeWhenDone = snapshot.outputBytes ?? 0
  const instance = task.instances.find(
    (i) => i.phase === TaskInstancePhase.HlsSegment
  )
  if (instance)
    instance.payload = { ...instance.payload, mediaProgress: snapshot }
}

/** Restore only the bounded summary, without reading every segment file. */
export function restoreMediaProgress(task: DownloadTask): DownloadTask {
  if (!isMediaTask(task)) return task
  const payload = task.instances.find(
    (i) => i.phase === TaskInstancePhase.HlsSegment
  )?.payload.mediaProgress
  const parsed = MediaProgressSchema.safeParse(payload)
  if (parsed.success) {
    const { canPreview: _preview, ...snapshot } = parsed.data
    setMediaProgress(task, snapshot)
  } else {
    task.mediaProgress = undefined
    task.progress = 0
    task.totalBytes = 0
    task.sizeWhenDone = 0
  }
  if (task.status === TaskStatus.Completed) task.progress = 1
  return task
}
