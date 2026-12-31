import type { QueueSchedule } from '../schemas/download-queue'

/** A schedule occurrence: running from `start` (inclusive) to `end` (exclusive). */
export interface ScheduleWindow {
  start: number
  end: number
}

// Every value is derived from the current local wall clock, so sleep, clock
// changes and DST need no bookkeeping. A wall-clock time skipped by a DST
// spring-forward resolves one hour later; a repeated one uses its first pass.
function at(day: Date, time: string, dayOffset = 0): number {
  const [hours, minutes] = time.split(':').map(Number)
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate() + dayOffset,
    hours,
    minutes
  ).getTime()
}

function minutes(time: string): number {
  const [hours, rest] = time.split(':').map(Number)
  return hours * 60 + rest
}

function windowStartingOn(
  schedule: QueueSchedule,
  day: Date
): ScheduleWindow | null {
  if (schedule.kind === 'weekly' && !schedule.days.includes(day.getDay()))
    return null
  const start = at(day, schedule.startTime)
  const end = at(
    day,
    schedule.stopTime,
    schedule.stopTime < schedule.startTime ? 1 : 0
  )
  if (end > start) return { start, end }
  // A spring-forward gap moved the start past the stop: keep the duration.
  const length = minutes(schedule.stopTime) - minutes(schedule.startTime)
  return length > 0 ? { start, end: start + length * 60_000 } : null
}

function windowsAround(
  schedule: QueueSchedule,
  now: number,
  daysBack: number,
  daysAhead: number
): ScheduleWindow[] {
  const days: Date[] = []
  if (schedule.kind === 'once') {
    if (!schedule.date) return []
    const [y, m, d] = schedule.date.split('-').map(Number)
    days.push(new Date(y, m - 1, d))
  } else {
    const today = new Date(now)
    for (let offset = -daysBack; offset <= daysAhead; offset++) {
      days.push(
        new Date(
          today.getFullYear(),
          today.getMonth(),
          today.getDate() + offset
        )
      )
    }
  }
  return days.flatMap((day) => windowStartingOn(schedule, day) ?? [])
}

export function currentWindow(
  schedule: QueueSchedule,
  now: number
): ScheduleWindow | null {
  return (
    windowsAround(schedule, now, 1, 0).find(
      (w) => w.start <= now && now < w.end
    ) ?? null
  )
}

export function nextWindowStart(
  schedule: QueueSchedule,
  now: number
): number | null {
  return (
    windowsAround(schedule, now, 0, 8).find((w) => w.start > now)?.start ?? null
  )
}

/** Whether any scheduled stop fell in `(since, now]`. */
export function stoppedSince(
  schedule: QueueSchedule,
  since: number,
  now: number
): boolean {
  return windowsAround(schedule, now, 8, 0).some(
    (w) => w.end > since && w.end <= now
  )
}
