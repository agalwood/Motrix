const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function roundedDuration(ms: number): [number, Intl.RelativeTimeFormatUnit] {
  if (ms < MINUTE) return [0, 'second']
  const minutes = Math.round(ms / MINUTE)
  if (minutes < 60) return [minutes, 'minute']
  const hours = Math.round(ms / HOUR)
  if (hours < 24) return [hours, 'hour']
  return [Math.round(ms / DAY), 'day']
}

function localDay(timestamp: number): number {
  const date = new Date(timestamp)
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY
}

/** Coarse elapsed time for dashboard tiles and notifications. */
export function formatRelativeTime(
  timestamp: number | null,
  now: number,
  locale: string
): string {
  if (timestamp === null || !Number.isFinite(timestamp) || timestamp <= 0) {
    return '—'
  }

  // Round the magnitude first so half units carry equally in both directions.
  const delta = timestamp - now
  const [magnitude, unit] = roundedDuration(Math.abs(delta))
  const value = delta < 0 ? -magnitude : magnitude
  // Only allow words like “yesterday” when the local dates agree with the
  // rounded duration. A 24-hour span may cross zero or two midnights.
  const useDayWord =
    unit !== 'day' || localDay(timestamp) - localDay(now) === value
  return new Intl.RelativeTimeFormat(locale, {
    numeric: useDayWord ? 'auto' : 'always',
    style: 'short',
  }).format(value, unit)
}
