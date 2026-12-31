import type { QueueSchedule } from '@shared/schemas/download-queue'
import type { TFunction } from 'i18next'

/** Short weekday names indexed like `Date.getDay()` (0 = Sunday). */
export function weekdayNames(locale: string): string[] {
  const format = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    timeZone: 'UTC',
  })
  // 2023-01-01 was a Sunday.
  return Array.from({ length: 7 }, (_, day) =>
    format.format(Date.UTC(2023, 0, 1 + day))
  )
}

export function formatBoundary(at: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(at)
}

export function scheduleSummary(
  schedule: QueueSchedule,
  t: TFunction,
  locale: string
): string {
  const names = weekdayNames(locale)
  const days = [...schedule.days].sort()
  const when =
    schedule.kind === 'once'
      ? (schedule.date ?? '')
      : days.length === 7
        ? t('queues.schedule.everyDay')
        : days.join() === '1,2,3,4,5'
          ? t('queues.schedule.weekdays')
          : new Intl.ListFormat(locale, {
              type: 'unit',
              style: 'short',
            }).format(days.map((day) => names[day]))
  return `${schedule.startTime}–${schedule.stopTime} · ${when}`
}
