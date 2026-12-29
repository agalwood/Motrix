import { describe, expect, it } from 'vitest'
import { formatRelativeTime } from './relative-time'

// Local noon keeps each adjacent-day case on a different calendar date.
const NOW = new Date(2026, 11, 25, 12).getTime()
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const ago = (ms: number) => formatRelativeTime(NOW - ms, NOW, 'en')
const ahead = (ms: number) => formatRelativeTime(NOW + ms, NOW, 'en')

describe('formatRelativeTime', () => {
  it('renders an em dash for missing or invalid timestamps', () => {
    expect(formatRelativeTime(null, NOW, 'en')).toBe('—')
    expect(formatRelativeTime(0, NOW, 'en')).toBe('—')
    expect(formatRelativeTime(Number.NaN, NOW, 'en')).toBe('—')
  })

  it('uses seconds, minutes, hours and days', () => {
    expect(ago(30 * SECOND)).toBe('now')
    expect(ago(5 * MINUTE)).toBe('5 min. ago')
    expect(ago(3 * HOUR)).toBe('3 hr. ago')
    expect(ago(3 * DAY)).toBe('3 days ago')
    expect(ahead(5 * MINUTE)).toBe('in 5 min.')
  })

  it('moves to the next unit when rounding reaches it', () => {
    expect(ago(59 * MINUTE + 40 * SECOND)).toBe('1 hr. ago')
    expect(ahead(59 * MINUTE + 40 * SECOND)).toBe('in 1 hr.')
    expect(ago(23 * HOUR + 40 * MINUTE)).toBe('yesterday')
    expect(ahead(23 * HOUR + 40 * MINUTE)).toBe('tomorrow')
  })

  it('keeps the smaller unit while the rounded value is still below it', () => {
    expect(ago(59 * MINUTE + 20 * SECOND)).toBe('59 min. ago')
    expect(ago(23 * HOUR + 20 * MINUTE)).toBe('23 hr. ago')
  })

  it.each([
    [MINUTE - 1, 'now', 'now'],
    [MINUTE, '1 min. ago', 'in 1 min.'],
    [HOUR - 30 * SECOND - 1, '59 min. ago', 'in 59 min.'],
    [HOUR - 30 * SECOND, '1 hr. ago', 'in 1 hr.'],
    [DAY - 30 * MINUTE - 1, '23 hr. ago', 'in 23 hr.'],
    [DAY - 30 * MINUTE, 'yesterday', 'tomorrow'],
    [36 * HOUR, '2 days ago', 'in 2 days'],
  ] as const)(
    'rounds both directions consistently at %i ms',
    (ms, past, future) => {
      expect(ago(ms)).toBe(past)
      expect(ahead(ms)).toBe(future)
    }
  )

  it.each(['en', 'zh-CN'])(
    'avoids adjacent-day words for a same-day interval in %s',
    (locale) => {
      const start = new Date(2026, 11, 25, 0, 10).getTime()
      const end = new Date(2026, 11, 25, 23, 50).getTime()
      const numeric = new Intl.RelativeTimeFormat(locale, {
        style: 'short',
        numeric: 'always',
      })
      expect(formatRelativeTime(start, end, locale)).toBe(
        numeric.format(-1, 'day')
      )
      expect(formatRelativeTime(end, start, locale)).toBe(
        numeric.format(1, 'day')
      )
    }
  )

  it('keeps a rounded day numeric when the interval crosses two midnights', () => {
    const start = new Date(2026, 11, 24, 23, 50).getTime()
    const end = new Date(2026, 11, 26, 0, 10).getTime()
    expect(formatRelativeTime(start, end, 'en')).toBe('1 day ago')
    expect(formatRelativeTime(end, start, 'en')).toBe('in 1 day')
  })
})
