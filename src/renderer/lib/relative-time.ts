/**
 * Coarse relative-time formatter (seconds/minutes/hours/days) — good enough
 * for a task row or a notification-center row. Shared by `TasksTile`
 * (dashboard "Failed"/"Recent" rows) and `NotificationsPage`, which
 * previously carried near-identical copies of this function. An invalid or
 * non-positive timestamp renders as an em dash instead of a nonsensical
 * "in -12345 years"-style string.
 */
export function formatRelativeTime(
  timestamp: number | null,
  now: number,
  locale: string
): string {
  if (timestamp === null || !Number.isFinite(timestamp) || timestamp <= 0) {
    return '—'
  }

  const deltaMs = timestamp - now
  const absoluteMs = Math.abs(deltaMs)
  const formatter = new Intl.RelativeTimeFormat(locale, {
    numeric: 'auto',
    style: 'short',
  })

  if (absoluteMs < 60_000) return formatter.format(0, 'second')
  // Pick the unit from the rounded value: 59.6 minutes rounds to 60, which
  // must read "1 hour", not "60 minutes" (likewise 23.6 hours is "1 day").
  const minutes = Math.round(deltaMs / 60_000)
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute')
  const hours = Math.round(deltaMs / 3_600_000)
  if (Math.abs(hours) < 24) return formatter.format(hours, 'hour')
  return formatter.format(Math.round(deltaMs / 86_400_000), 'day')
}
