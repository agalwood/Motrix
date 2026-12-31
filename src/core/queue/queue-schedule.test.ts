import {
  currentWindow,
  nextWindowStart,
  stoppedSince,
} from '@shared/lib/queue-schedule'
import { queueScheduleSchema } from '@shared/schemas/download-queue'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const daily = (startTime: string, stopTime: string) =>
  queueScheduleSchema.parse({
    enabled: true,
    kind: 'weekly',
    days: [0, 1, 2, 3, 4, 5, 6],
    startTime,
    stopTime,
  })
const at = (day: number, h: number, m = 0, month = 0) =>
  new Date(2026, month, day, h, m).getTime()

describe('queue schedule', () => {
  let zone: string | undefined
  beforeAll(() => {
    zone = process.env.TZ
    process.env.TZ = 'America/New_York'
  })
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  it('keeps a window whose start falls in the spring-forward gap', () => {
    // 2026-03-08 02:00-03:00 does not exist in New York.
    const window = currentWindow(daily('02:30', '03:00'), at(8, 3, 45, 2))
    expect(window && window.end - window.start).toBe(30 * 60_000)
  })

  it('includes the start instant and excludes the stop instant', () => {
    const schedule = daily('01:00', '07:00')
    expect(currentWindow(schedule, at(5, 0, 59))).toBeNull()
    expect(currentWindow(schedule, at(5, 1))?.end).toBe(at(5, 7))
    expect(currentWindow(schedule, at(5, 7))).toBeNull()
    expect(nextWindowStart(schedule, at(5, 3))).toBe(at(6, 1))
  })

  it('crosses midnight and attributes it to the start day', () => {
    // 2026-01-05 is a Monday.
    const mondays = { ...daily('22:00', '02:00'), days: [1] }
    expect(currentWindow(mondays, at(6, 1))?.start).toBe(at(5, 22))
    expect(currentWindow(mondays, at(6, 23))).toBeNull()
    expect(nextWindowStart(mondays, at(6, 3))).toBe(at(12, 22))
  })

  it('runs a one-time schedule exactly once', () => {
    const once = queueScheduleSchema.parse({
      enabled: true,
      kind: 'once',
      date: '2026-01-05',
      startTime: '10:00',
      stopTime: '11:00',
    })
    expect(currentWindow(once, at(5, 10, 30))).not.toBeNull()
    expect(currentWindow(once, at(6, 10, 30))).toBeNull()
    expect(nextWindowStart(once, at(5, 9))).toBe(at(5, 10))
    expect(nextWindowStart(once, at(5, 10))).toBeNull()
  })

  it('reports a stop that happened while nothing was watching', () => {
    const schedule = daily('01:00', '07:00')
    expect(stoppedSince(schedule, at(5, 8), at(5, 9))).toBe(false)
    expect(stoppedSince(schedule, at(5, 8), at(9, 12))).toBe(true)
  })

  it('handles DST spring-forward and fall-back', () => {
    // US 2026: 02:00 does not exist on 8 March; 01:00 repeats on 1 November.
    const spring = currentWindow(daily('02:30', '04:00'), at(8, 3, 45, 2))
    expect(new Date(spring?.start ?? 0).getHours()).toBe(3)
    const fall = currentWindow(daily('00:30', '03:00'), at(1, 2, 0, 10))
    expect(((fall?.end ?? 0) - (fall?.start ?? 0)) / 3_600_000).toBe(3.5)
  })

  it('rejects unusable schedules', () => {
    for (const bad of [
      { kind: 'weekly', days: [], startTime: '01:00', stopTime: '02:00' },
      { kind: 'once', startTime: '01:00', stopTime: '02:00' },
      {
        kind: 'once',
        date: '2026-02-30',
        startTime: '01:00',
        stopTime: '02:00',
      },
      { kind: 'weekly', days: [1], startTime: '01:00', stopTime: '01:00' },
      { kind: 'weekly', days: [1], startTime: '24:00', stopTime: '01:00' },
    ])
      expect(
        queueScheduleSchema.safeParse({ enabled: true, ...bad }).success
      ).toBe(false)
  })
})
