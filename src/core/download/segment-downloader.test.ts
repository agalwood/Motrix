import path from 'node:path'
import type { SegmentPlan } from '@core/media/segment-plan'
import { describe, expect, it } from 'vitest'
import type {
  PollScheduler,
  SegmentAria2,
  SegmentFileProgress,
  SegmentProgress,
} from './segment-downloader'
import { SegmentDownloader } from './segment-downloader'

// A poll scheduler that swallows the callback: polls NEVER auto-fire. Tests
// that don't exercise byte polling use this so no real timer is created and
// the onProgress stream stays deterministic (only segment completions report).
const neverSchedule: PollScheduler = () => () => {}

// A poll scheduler the test drives by hand: it captures the poll callback so a
// test can await a single tick deterministically (no fake/real timers needed).
function makeManualScheduler() {
  let captured: (() => void | Promise<void>) | null = null
  const scheduler: PollScheduler = (cb) => {
    captured = cb
    return () => {
      captured = null
    }
  }
  return {
    scheduler,
    tick: async () => {
      await captured?.()
    },
  }
}

// ---------------------------------------------------------------------------
// Fake aria2 client — deterministic, event-driven
// ---------------------------------------------------------------------------

interface FakeAddUriCall {
  uris: string[]
  opts: {
    wholeStream?: boolean
    streamBytes?: number
    connections?: number
    dir: string
    out: string
    header?: string[]
    'max-tries'?: number
    'retry-wait'?: number
  }
}

interface FakeForceRemoveCall {
  gid: string
}

function makeFakeAria2(opts?: {
  addUriDelay?: (gid: string) => Promise<void>
}) {
  const addUriCalls: FakeAddUriCall[] = []
  const forceRemoveCalls: FakeForceRemoveCall[] = []
  const removeDownloadResultCalls: string[] = []
  const bytes = new Map<
    string,
    { status?: string; completedLength: number; totalLength: number }
  >()
  let completeCb: ((gid: string) => void) | null = null
  let errorCb: ((gid: string) => void) | null = null
  let nextGidN = 1

  const aria2: SegmentAria2 = {
    addUri(uris, addOpts) {
      const gid = `gid${nextGidN++}`
      addUriCalls.push({ uris, opts: addOpts })
      const delay = opts?.addUriDelay?.(gid) ?? Promise.resolve()
      return delay.then(() => gid)
    },
    forceRemove(gid) {
      forceRemoveCalls.push({ gid })
      return Promise.resolve()
    },
    removeDownloadResult(gid) {
      removeDownloadResultCalls.push(gid)
      return Promise.resolve()
    },
    tellStatus(gid) {
      return Promise.resolve(bytes.get(gid) ?? null)
    },
    onComplete(cb) {
      completeCb = cb
    },
    onError(cb) {
      errorCb = cb
    },
  }

  return {
    aria2,
    get addUriCalls() {
      return addUriCalls
    },
    get forceRemoveCalls() {
      return forceRemoveCalls
    },
    get removeDownloadResultCalls() {
      return removeDownloadResultCalls
    },
    /** Set the byte counts aria2 would report for a gid on the next poll. */
    setBytes(
      gid: string,
      completedLength: number,
      totalLength: number,
      status?: string
    ) {
      bytes.set(gid, {
        ...(status !== undefined ? { status } : {}),
        completedLength,
        totalLength,
      })
    },
    fireComplete(gid: string) {
      if (!completeCb) throw new Error('onComplete callback not registered')
      completeCb(gid)
    },
    fireError(gid: string) {
      if (!errorCb) throw new Error('onError callback not registered')
      errorCb(gid)
    },
  }
}

// ---------------------------------------------------------------------------
// Helper: build a minimal SegmentPlan
// ---------------------------------------------------------------------------

function makePlan(opts: {
  init?: { url: string; byteRange?: { offset: number; length: number } }
  segments: Array<{
    url: string
    byteRange?: { offset: number; length: number }
  }>
}): SegmentPlan {
  return {
    container: 'mpegts',
    isComplete: true,
    init: opts.init,
    segments: opts.segments.map((s, i) => ({
      url: s.url,
      index: i,
      byteRange: s.byteRange,
    })),
  }
}

const TMP = '/tmp/test-seg'

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SegmentDownloader', () => {
  it('counts init and active fractions, rolls back retries and keeps totals unknown until every size is known', async () => {
    const fake = makeFakeAria2()
    const clock = makeManualScheduler()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      concurrency: 2,
      pollScheduler: clock.scheduler,
    })
    const updates: SegmentProgress[] = []
    const run = dl
      .run(
        makePlan({
          init: { url: 'https://cdn/init' },
          segments: [{ url: 'https://cdn/1' }, { url: 'https://cdn/2' }],
        }),
        {},
        (p) => updates.push(p)
      )
      .catch(() => {})
    await new Promise((resolve) => setImmediate(resolve))
    fake.setBytes('gid1', 50, 100)
    fake.setBytes('gid2', 700, 0)
    await clock.tick()
    expect(updates.at(-1)).toMatchObject({
      fraction: 0.5 / 3,
      completedParts: 0,
      totalParts: 3,
      totalBytes: 0,
    })
    fake.fireError('gid1')
    await new Promise((resolve) => setImmediate(resolve))
    expect(updates.at(-1)?.fraction).toBe(0)
    fake.setBytes('gid3', 100, 100)
    await clock.tick()
    expect(updates.at(-1)?.fraction).toBeLessThan(1 / 3)
    fake.fireComplete('gid3')
    await new Promise((resolve) => setImmediate(resolve))
    expect(updates.at(-1)?.fraction).toBe(1 / 3)
    fake.setBytes('gid2', 700, 700)
    fake.setBytes('gid4', 25, 50)
    await clock.tick()
    expect(updates.at(-1)?.totalBytes).toBe(850)
    fake.fireComplete('gid2')
    await new Promise((resolve) => setImmediate(resolve))
    expect(updates.at(-1)?.fraction).toBeCloseTo(2.5 / 3)
    await dl.cancel()
    await run
  })

  it('serializes polls and discards a response for a job completed during the request', async () => {
    const fake = makeFakeAria2()
    const clock = makeManualScheduler()
    const response = Promise.withResolvers<{
      completedLength: number
      totalLength: number
    }>()
    let requests = 0
    fake.aria2.tellStatus = async () => {
      requests++
      return response.promise
    }
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      concurrency: 1,
      pollScheduler: clock.scheduler,
    })
    const updates: SegmentProgress[] = []
    const run = dl
      .run(
        makePlan({
          segments: [{ url: 'https://cdn/1' }, { url: 'https://cdn/2' }],
        }),
        {},
        (p) => updates.push(p)
      )
      .catch(() => {})
    await new Promise((resolve) => setImmediate(resolve))
    const first = clock.tick()
    await clock.tick()
    expect(requests).toBe(1)
    fake.fireComplete('gid1')
    response.resolve({ completedLength: 50, totalLength: 100 })
    await first
    await new Promise((resolve) => setImmediate(resolve))
    expect(updates.at(-1)).toMatchObject({
      fraction: 0.5,
      completedParts: 1,
      downloadedBytes: 100,
    })
    await dl.cancel()
    await run
  })

  it('knows the full byte-range denominator before queued jobs begin', async () => {
    const fake = makeFakeAria2()
    const clock = makeManualScheduler()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      concurrency: 1,
      pollScheduler: clock.scheduler,
    })
    const updates: SegmentProgress[] = []
    const run = dl
      .run(
        makePlan({
          segments: [
            { url: 'https://cdn/1', byteRange: { offset: 0, length: 100 } },
            { url: 'https://cdn/2', byteRange: { offset: 100, length: 300 } },
          ],
        }),
        {},
        (p) => updates.push(p)
      )
      .catch(() => {})
    await new Promise((resolve) => setImmediate(resolve))
    fake.setBytes('gid1', 50, 100)
    await clock.tick()
    expect(updates.at(-1)).toMatchObject({
      fraction: 0.25,
      totalBytes: 400,
      downloadedBytes: 50,
    })
    await dl.cancel()
    await run
  })

  it('reports file progress by plan index across polling, retries and out-of-order completion', async () => {
    const fake = makeFakeAria2()
    const clock = makeManualScheduler()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      concurrency: 2,
      pollScheduler: clock.scheduler,
    })
    const updates = new Map<number, SegmentFileProgress>()
    const run = dl.run(
      makePlan({
        init: { url: 'https://cdn.example/init.mp4' },
        segments: [
          { url: 'https://cdn.example/1.m4s' },
          { url: 'https://cdn.example/2.m4s' },
        ],
      }),
      {},
      () => {},
      (p) => updates.set(p.index, p)
    )
    await new Promise((resolve) => setImmediate(resolve))
    fake.setBytes('gid1', 5, 10)
    fake.setBytes('gid2', 0, 0)
    await clock.tick()
    expect(updates.get(0)).toMatchObject({
      downloadedBytes: 5,
      totalBytes: 10,
      completed: false,
    })
    expect(updates.has(2)).toBe(false)

    fake.fireError('gid1')
    await new Promise((resolve) => setImmediate(resolve))
    expect(updates.get(0)).toMatchObject({
      downloadedBytes: 0,
      completed: false,
    })
    // The terminal size must replace a prior poll's unknown length.
    fake.setBytes('gid2', 25, 25)
    fake.fireComplete('gid2')
    await new Promise((resolve) => setImmediate(resolve))
    expect(updates.get(1)).toMatchObject({
      downloadedBytes: 25,
      totalBytes: 25,
      completed: true,
    })
    fake.setBytes('gid3', 10, 10)
    fake.fireComplete('gid3')
    // A completed transfer with unavailable lengths is still complete.
    fake.fireComplete('gid4')
    await run
    expect(updates.get(0)).toMatchObject({
      downloadedBytes: 10,
      completed: true,
    })
    expect(updates.get(2)).toMatchObject({ totalBytes: 0, completed: true })
  })

  it.each([undefined, 3])(
    'retains the task limit %s on retry without automatic tuning',
    async (connections) => {
      const fake = makeFakeAria2()
      const dl = new SegmentDownloader({
        aria2: fake.aria2,
        tmpDir: TMP,
        pollScheduler: neverSchedule,
      })
      const plan = makePlan({
        segments: [{ url: 'https://cdn.example/video.mp4' }],
      })
      plan.container = 'single'
      plan.streamBytes = 6291456
      plan.connections = connections
      const run = dl.run(plan, {}, () => {})
      await new Promise((resolve) => setImmediate(resolve))
      expect(fake.addUriCalls[0].opts.wholeStream).toBe(true)
      expect(fake.addUriCalls[0].opts.connections).toBe(connections)
      expect(fake.addUriCalls[0].opts.streamBytes).toBe(6291456)
      fake.fireError('gid1')
      await new Promise((resolve) => setImmediate(resolve))
      expect(fake.addUriCalls[1].opts.wholeStream).toBe(true)
      expect(fake.addUriCalls[1].opts.connections).toBe(connections)
      expect(fake.addUriCalls[1].opts.streamBytes).toBeUndefined()
      fake.fireComplete('gid2')
      await run
    }
  )

  it('(a) submits exactly one addUri per part — uris array length is always 1', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
        { url: 'https://cdn.example/seg2.ts' },
      ],
    })

    const runPromise = dl.run(plan, {}, () => {})

    // Wait one tick for all addUri calls to be queued
    await new Promise((resolve) => setImmediate(resolve))

    // Each call's uris array must have exactly 1 element
    for (const call of fake.addUriCalls) {
      expect(call.uris).toHaveLength(1)
      expect(call.opts.wholeStream).not.toBe(true)
    }
    expect(fake.addUriCalls).toHaveLength(3)

    // Fire completions for all gids
    fake.fireComplete('gid1')
    fake.fireComplete('gid2')
    fake.fireComplete('gid3')

    await runPromise
  })

  it('(b) out names are zero-padded and ordered (init at 000000, segments follow)', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      init: { url: 'https://cdn.example/init.mp4' },
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
      ],
    })

    const runPromise = dl.run(plan, {}, () => {})
    await new Promise((resolve) => setImmediate(resolve))

    const outs = fake.addUriCalls.map((c) => c.opts.out)
    // init is job index 0, segments are job indices 1 and 2
    expect(outs[0]).toBe('000000.seg')
    expect(outs[1]).toBe('000001.seg')
    expect(outs[2]).toBe('000002.seg')

    fake.fireComplete('gid1')
    fake.fireComplete('gid2')
    fake.fireComplete('gid3')

    await runPromise
  })

  it('(c) progress fraction reaches 1.0 when all parts complete', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
      ],
    })

    const fractions: number[] = []
    const runPromise = dl.run(plan, {}, (p) => fractions.push(p.fraction))
    await new Promise((resolve) => setImmediate(resolve))

    fake.fireComplete('gid1')
    fake.fireComplete('gid2')

    await runPromise

    expect(fractions[fractions.length - 1]).toBe(1)
    expect(fractions[0]).toBeCloseTo(0.5)
  })

  it('(d) a part with byteRange produces a Range header entry', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [
        {
          url: 'https://cdn.example/media.ts',
          byteRange: { offset: 100, length: 500 },
        },
      ],
    })

    const runPromise = dl.run(plan, {}, () => {})
    await new Promise((resolve) => setImmediate(resolve))

    // bytes=100-599  (offset + length - 1 = 100 + 500 - 1 = 599)
    const headers = fake.addUriCalls[0].opts.header ?? []
    const rangeHeader = headers.find((h) => h.startsWith('Range:'))
    expect(rangeHeader).toBe('Range: bytes=100-599')

    fake.fireComplete('gid1')
    await runPromise
  })

  it('(d2) replayed request headers are included as Name: value strings', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [{ url: 'https://cdn.example/seg.ts' }],
    })

    const runPromise = dl.run(
      plan,
      { Referer: 'https://www.example.com', Cookie: 'sid=abc' },
      () => {}
    )
    await new Promise((resolve) => setImmediate(resolve))

    const headers = fake.addUriCalls[0].opts.header ?? []
    expect(headers).toContain('Referer: https://www.example.com')
    expect(headers).toContain('Cookie: sid=abc')

    fake.fireComplete('gid1')
    await runPromise
  })

  it('(e) onError triggers a retry and rejects after the cap', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [{ url: 'https://cdn.example/bad.ts' }],
    })

    // Attach catch early so the rejection is never "unhandled"
    let caught: Error | null = null
    const runPromise = dl
      .run(plan, {}, () => {})
      .catch((err) => {
        caught = err
      })

    await new Promise((resolve) => setImmediate(resolve))

    // Exhaust retries — each error triggers a re-add (3 retries = 4 total addUri calls)
    // gid1 = first attempt, gid2/3/4 = retries
    fake.fireError('gid1')
    await new Promise((resolve) => setImmediate(resolve))
    fake.fireError('gid2')
    await new Promise((resolve) => setImmediate(resolve))
    fake.fireError('gid3')
    await new Promise((resolve) => setImmediate(resolve))
    fake.fireError('gid4')
    await new Promise((resolve) => setImmediate(resolve))

    await runPromise
    // 1 initial + 3 retries = 4 total addUri calls
    expect(fake.addUriCalls).toHaveLength(4)
    expect(fake.removeDownloadResultCalls).toEqual([
      'gid1',
      'gid2',
      'gid3',
      'gid4',
    ])
    expect(caught).toBeInstanceOf(Error)
  })

  it('(f) cancel() forceRemoves all tracked gids', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
        { url: 'https://cdn.example/seg2.ts' },
      ],
    })

    const runPromise = dl.run(plan, {}, () => {}).catch(() => {})
    await new Promise((resolve) => setImmediate(resolve))

    // While downloads are in-flight, cancel
    await dl.cancel()

    // All 3 gids should be forceRemoved
    const removedGids = fake.forceRemoveCalls.map((c) => c.gid).sort()
    expect(removedGids).toEqual(['gid1', 'gid2', 'gid3'])

    await runPromise
  })

  it('purges every completed gid before the run resolves', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const runPromise = dl.run(
      makePlan({
        segments: [
          { url: 'https://cdn.example/seg0.ts' },
          { url: 'https://cdn.example/seg1.ts' },
        ],
      }),
      {},
      () => {}
    )
    await new Promise((resolve) => setImmediate(resolve))

    fake.fireComplete('gid1')
    fake.fireComplete('gid2')
    await runPromise

    expect(fake.removeDownloadResultCalls).toEqual(['gid1', 'gid2'])
  })

  it('(g) resolves partPaths in index order with initPath separate', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      init: { url: 'https://cdn.example/init.mp4' },
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
        { url: 'https://cdn.example/seg2.ts' },
      ],
    })

    const runPromise = dl.run(plan, {}, () => {})
    await new Promise((resolve) => setImmediate(resolve))

    fake.fireComplete('gid1')
    fake.fireComplete('gid2')
    fake.fireComplete('gid3')
    fake.fireComplete('gid4')

    const result = await runPromise

    // initPath is the init file (job index 0)
    expect(result.initPath).toBe(path.join(TMP, '000000.seg'))
    // partPaths are segments in plan index order (job indices 1,2,3)
    expect(result.partPaths).toEqual([
      path.join(TMP, '000001.seg'),
      path.join(TMP, '000002.seg'),
      path.join(TMP, '000003.seg'),
    ])
  })

  it('(g2) no init: initPath is undefined and partPaths ordered', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
      ],
    })

    const runPromise = dl.run(plan, {}, () => {})
    await new Promise((resolve) => setImmediate(resolve))

    fake.fireComplete('gid1')
    fake.fireComplete('gid2')

    const result = await runPromise

    expect(result.initPath).toBeUndefined()
    expect(result.partPaths).toEqual([
      path.join(TMP, '000000.seg'),
      path.join(TMP, '000001.seg'),
    ])
  })

  it('aria2 max-tries and retry-wait options are passed to addUri', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [{ url: 'https://cdn.example/seg.ts' }],
    })

    const runPromise = dl.run(plan, {}, () => {})
    await new Promise((resolve) => setImmediate(resolve))

    expect(fake.addUriCalls[0].opts['max-tries']).toBe(5)
    expect(fake.addUriCalls[0].opts['retry-wait']).toBe(3)

    fake.fireComplete('gid1')
    await runPromise
  })

  it('concurrency semaphore limits simultaneous addUri calls', async () => {
    const fake = makeFakeAria2()
    // Limit to 2 concurrent
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      concurrency: 2,
      pollScheduler: neverSchedule,
    })
    // 5 segments but concurrency is 2
    const plan = makePlan({
      segments: Array.from({ length: 5 }, (_, i) => ({
        url: `https://cdn.example/seg${i}.ts`,
      })),
    })

    const runPromise = dl.run(plan, {}, () => {}).catch(() => {})

    // After first tick, only 2 addUriCalls should have been made
    await new Promise((resolve) => setImmediate(resolve))
    expect(fake.addUriCalls.length).toBeLessThanOrEqual(2)

    // Complete them to allow more to flow
    fake.fireComplete('gid1')
    fake.fireComplete('gid2')
    await new Promise((resolve) => setImmediate(resolve))
    fake.fireComplete('gid3')
    fake.fireComplete('gid4')
    await new Promise((resolve) => setImmediate(resolve))
    fake.fireComplete('gid5')
    await new Promise((resolve) => setImmediate(resolve))

    await runPromise
  })

  it('(h) reports summed byte counts polled from tellStatus, retaining finished segments', async () => {
    const fake = makeFakeAria2()
    const manual = makeManualScheduler()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: manual.scheduler,
    })
    const plan = makePlan({
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
      ],
    })

    const reports: Array<{
      fraction: number
      downloadedBytes: number
      totalBytes: number
    }> = []
    const runPromise = dl.run(plan, {}, (p) => reports.push(p))
    // Let both addUri calls resolve so their gids are tracked.
    await new Promise((resolve) => setImmediate(resolve))

    // aria2 reports partial progress for both in-flight segments.
    fake.setBytes('gid1', 300, 1000)
    fake.setBytes('gid2', 200, 500)
    await manual.tick()

    const afterPoll = reports[reports.length - 1]
    expect(afterPoll.downloadedBytes).toBe(500) // 300 + 200
    expect(afterPoll.totalBytes).toBe(1500) // 1000 + 500

    // seg0 finishes: its last-seen total (1000) is retained as a finished
    // segment; the total must never shrink when a segment leaves the active set.
    fake.fireComplete('gid1')
    await new Promise((resolve) => setImmediate(resolve))
    const afterComplete = reports[reports.length - 1]
    expect(afterComplete.totalBytes).toBe(1500) // 1000 finished + 500 active
    expect(afterComplete.downloadedBytes).toBe(1200) // 1000 finished + 200 live

    // A fresh poll picks up gid2's updated live bytes.
    fake.setBytes('gid2', 500, 500)
    await manual.tick()
    expect(reports[reports.length - 1].downloadedBytes).toBe(1500) // 1000 + 500

    fake.fireComplete('gid2')
    const result = await runPromise
    const final = reports[reports.length - 1]
    expect(final.downloadedBytes).toBe(1500)
    expect(final.totalBytes).toBe(1500)
    expect(final.fraction).toBe(1)
    expect(result.partPaths).toHaveLength(2)
  })

  it('(h2) still counts a segment that completes before any poll observed it', async () => {
    const fake = makeFakeAria2()
    // neverSchedule = no poll ever fires, so the ONLY chance to learn each
    // segment's size is a final tellStatus at completion. This is the real
    // 700ms-first-tick gap: a fast/small segment (or the last batch) can go
    // addUri → onComplete before the interval's first tick.
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
      ],
    })

    const reports: Array<{
      fraction: number
      downloadedBytes: number
      totalBytes: number
    }> = []
    const runPromise = dl.run(plan, {}, (p) => reports.push(p))
    await new Promise((resolve) => setImmediate(resolve))

    // aria2 knows each segment's final size, but NO poll observed it.
    fake.setBytes('gid1', 1000, 1000)
    fake.setBytes('gid2', 500, 500)
    fake.fireComplete('gid1')
    fake.fireComplete('gid2')

    const result = await runPromise
    const final = reports[reports.length - 1]
    // Must NOT be 0 B — that is exactly the reported "size always 0 B" bug for
    // a fully downloaded (single-segment) media task.
    expect(final.downloadedBytes).toBe(1500)
    expect(final.totalBytes).toBe(1500)
    expect(result.partPaths).toHaveLength(2)
  })

  it('(i) getActiveGids exposes the in-flight segment gids', async () => {
    const fake = makeFakeAria2()
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [
        { url: 'https://cdn.example/seg0.ts' },
        { url: 'https://cdn.example/seg1.ts' },
      ],
    })

    const runPromise = dl.run(plan, {}, () => {})
    await new Promise((resolve) => setImmediate(resolve))

    expect(dl.getActiveGids().slice().sort()).toEqual(['gid1', 'gid2'])

    fake.fireComplete('gid1')
    expect(dl.getActiveGids()).toEqual(['gid2'])

    fake.fireComplete('gid2')
    await runPromise
    expect(dl.getActiveGids()).toEqual([])
  })

  it('(j) clears the poll timer on every exit path (resolve / reject / cancel)', async () => {
    // resolve path
    {
      const fake = makeFakeAria2()
      let stopped = false
      const scheduler: PollScheduler = () => () => {
        stopped = true
      }
      const dl = new SegmentDownloader({
        aria2: fake.aria2,
        tmpDir: TMP,
        pollScheduler: scheduler,
      })
      const run = dl.run(makePlan({ segments: [{ url: 'a' }] }), {}, () => {})
      await new Promise((r) => setImmediate(r))
      fake.fireComplete('gid1')
      await run
      expect(stopped).toBe(true)
    }
    // cancel path
    {
      const fake = makeFakeAria2()
      let stopped = false
      const scheduler: PollScheduler = () => () => {
        stopped = true
      }
      const dl = new SegmentDownloader({
        aria2: fake.aria2,
        tmpDir: TMP,
        pollScheduler: scheduler,
      })
      const run = dl.run(makePlan({ segments: [{ url: 'a' }] }), {}, () => {})
      await new Promise((r) => setImmediate(r))
      await dl.cancel()
      await run.catch(() => {})
      expect(stopped).toBe(true)
    }
  })

  it('cancel() during retry: resolved gid is immediately forceRemoved, not tracked', async () => {
    const delayPromises: { resolve: (() => void) | null } = { resolve: null }
    const fake = makeFakeAria2({
      addUriDelay: () => {
        return new Promise<void>((resolve) => {
          delayPromises.resolve = resolve
        })
      },
    })
    const dl = new SegmentDownloader({
      aria2: fake.aria2,
      tmpDir: TMP,
      pollScheduler: neverSchedule,
    })
    const plan = makePlan({
      segments: [{ url: 'https://cdn.example/seg0.ts' }],
    })

    const runPromise = dl.run(plan, {}, () => {}).catch(() => {})
    // addUri is pending (resolve not called yet)
    await new Promise((resolve) => setImmediate(resolve))

    // Cancel while addUri promise is still pending
    const cancelPromise = dl.cancel()

    // Now resolve the addUri promise — the gid should be forceRemoved
    if (delayPromises.resolve) {
      delayPromises.resolve()
    }
    await cancelPromise

    // Verify: the returned gid was forceRemoved, not added to activeGids/activeJobs
    expect(fake.forceRemoveCalls).toHaveLength(1)
    expect(fake.forceRemoveCalls[0].gid).toBe('gid1')

    await runPromise
  })

  describe('getActiveConnectionCount', () => {
    const settle = () => new Promise((resolve) => setImmediate(resolve))

    function start(segments: number, delay?: (gid: string) => Promise<void>) {
      const fake = makeFakeAria2({ addUriDelay: delay })
      const reported: Array<number | undefined> = []
      const clock = makeManualScheduler()
      // null = the status check fails; {} = no `connections` field.
      const counts = new Map<string, number | null | undefined>()
      fake.aria2.tellStatus = async (gid) => {
        const connections = counts.get(gid)
        if (connections === null) return null
        return { completedLength: 1, totalLength: 10, connections }
      }
      const dl = new SegmentDownloader({
        aria2: fake.aria2,
        tmpDir: TMP,
        pollScheduler: clock.scheduler,
      })
      const run = dl
        .run(
          makePlan({
            segments: Array.from({ length: segments }, (_, i) => ({
              url: `https://cdn/${i}`,
            })),
          }),
          {},
          () => reported.push(dl.getActiveConnectionCount())
        )
        .catch(() => {})
      return { fake, dl, run, counts, reported, tick: clock.tick }
    }

    it('does not publish partial counts while submitting a segment or retrying it', async () => {
      const gate = Promise.withResolvers<void>()
      const { dl, run, fake, tick, counts, reported } = start(
        2,
        async (gid) => {
          if (gid === 'gid2') await gate.promise
        }
      )
      await settle()
      counts.set('gid1', 8)
      await tick()
      expect(reported).toEqual([undefined])
      gate.resolve()
      await settle()
      counts.set('gid2', 10)
      await tick()
      expect(reported.at(-1)).toBe(18)
      fake.fireError('gid2')
      await settle()
      expect(reported.at(-1)).toBeUndefined()
      counts.set('gid3', 4)
      await tick()
      expect(reported.at(-1)).toBe(12)
      await dl.cancel()
      await run
    })

    it('requires every active segment to report before displaying a total', async () => {
      const { dl, run, counts, tick } = start(2)
      await settle()
      expect(dl.getActiveConnectionCount()).toBeUndefined()
      counts.set('gid1', 0)
      await tick()
      expect(dl.getActiveConnectionCount()).toBeUndefined()
      counts.set('gid2', 0)
      await tick()
      expect(dl.getActiveConnectionCount()).toBe(0)
      counts.set('gid1', 8)
      counts.set('gid2', 10)
      await tick()
      expect(dl.getActiveConnectionCount()).toBe(18)
      counts.set('gid2', null)
      await tick()
      expect(dl.getActiveConnectionCount()).toBeUndefined()
      await dl.cancel()
      await run
    })

    it.each([
      ['a failed status check', null],
      ['a missing connections field', undefined],
    ])('drops the old count after %s', async (_label, next) => {
      const { dl, run, counts, tick } = start(1)
      await settle()
      counts.set('gid1', 8)
      await tick()
      counts.set('gid1', next)
      await tick()
      expect(dl.getActiveConnectionCount()).toBeUndefined()
      await dl.cancel()
      await run
    })

    it('forgets counts on complete, retry, permanent failure and cancel', async () => {
      const { fake, dl, run, counts, tick } = start(2)
      await settle()
      counts.set('gid1', 8)
      counts.set('gid2', 10)
      await tick()
      fake.fireComplete('gid1')
      await settle()
      expect(dl.getActiveConnectionCount()).toBe(10)
      // gid3 is the retry of gid2's segment and starts as unknown.
      fake.fireError('gid2')
      await settle()
      expect(dl.getActiveConnectionCount()).toBeUndefined()
      for (const gid of ['gid3', 'gid4', 'gid5']) {
        counts.set(gid, 4)
        await tick()
        fake.fireError(gid)
        await settle()
      }
      await run
      expect(dl.getActiveConnectionCount()).toBe(0)

      const second = start(1)
      await settle()
      second.counts.set('gid1', 8)
      await second.tick()
      await second.dl.cancel()
      await second.run
      expect(second.dl.getActiveConnectionCount()).toBe(0)
    })
  })

  describe('poll reconciliation for missed aria2 events', () => {
    it('reconciles a completed segment when onDownloadComplete is missed', async () => {
      const fake = makeFakeAria2()
      const { scheduler, tick } = makeManualScheduler()
      const dl = new SegmentDownloader({
        aria2: fake.aria2,
        tmpDir: '/tmp/seg-reconcile',
        concurrency: 2,
        pollScheduler: scheduler,
      })
      const progress: SegmentProgress[] = []
      const fileProgress: SegmentFileProgress[] = []
      const plan: SegmentPlan = {
        container: 'mpegts',
        isComplete: true,
        segments: [
          { url: 'https://cdn.example/seg0.ts', index: 0 },
          { url: 'https://cdn.example/seg1.ts', index: 1 },
        ],
      }

      const runPromise = dl.run(
        plan,
        {},
        (p) => progress.push(p),
        (fp) => fileProgress.push(fp)
      )
      await Promise.resolve()
      await Promise.resolve()

      // gid1 completes via normal event; gid2 finishes in aria2 but its
      // onDownloadComplete notification is never delivered.
      fake.setBytes('gid1', 1000, 1000, 'active')
      fake.setBytes('gid2', 2000, 2000, 'complete')
      fake.fireComplete('gid1')
      await tick()

      const result = await Promise.race([
        runPromise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(new Error('timed out waiting for reconciled completion')),
            200
          )
        ),
      ])

      expect(result.partPaths).toEqual([
        '/tmp/seg-reconcile/000000.seg',
        '/tmp/seg-reconcile/000001.seg',
      ])
      expect(progress.at(-1)).toMatchObject({
        fraction: 1,
        completedParts: 2,
        totalParts: 2,
        downloadedBytes: 3000,
        totalBytes: 3000,
      })
      expect(fileProgress).toContainEqual({
        index: 1,
        downloadedBytes: 2000,
        totalBytes: 2000,
        completed: true,
      })
      expect(fake.removeDownloadResultCalls).toContain('gid2')

      // A late duplicate completion event after reconciliation is a no-op.
      fake.fireComplete('gid2')
    })

    it('reconciles a failed segment when onDownloadError is missed and retries it', async () => {
      const fake = makeFakeAria2()
      const { scheduler, tick } = makeManualScheduler()
      const dl = new SegmentDownloader({
        aria2: fake.aria2,
        tmpDir: '/tmp/seg-reconcile-err',
        concurrency: 1,
        pollScheduler: scheduler,
      })
      const plan: SegmentPlan = {
        container: 'mpegts',
        isComplete: true,
        segments: [{ url: 'https://cdn.example/seg0.ts', index: 0 }],
      }

      const runPromise = dl.run(plan, {}, () => {})
      await Promise.resolve()
      await Promise.resolve()

      // gid1 fails in aria2 without firing onDownloadError.
      fake.setBytes('gid1', 500, 1000, 'error')
      await tick()
      // Allow retry submission to settle, then complete the retried gid2.
      await new Promise((r) => setTimeout(r, 10))
      expect(fake.addUriCalls).toHaveLength(2)
      fake.setBytes('gid2', 1000, 1000, 'complete')
      await tick()

      const result = await Promise.race([
        runPromise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('timed out waiting for reconciled retry')),
            200
          )
        ),
      ])
      expect(result.partPaths).toEqual(['/tmp/seg-reconcile-err/000000.seg'])
    })
  })
})
