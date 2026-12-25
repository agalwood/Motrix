import { describe, expect, it } from 'vitest'
import { formatRelativeTime } from './relative-time'

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0)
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
})
