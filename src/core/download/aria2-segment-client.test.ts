import type { EnginePerformanceProfile } from '@shared/constants/engine-performance-profiles'
import { describe, expect, it, vi } from 'vitest'
import { Aria2SegmentClient } from './aria2-segment-client'
import { SegmentDownloader } from './segment-downloader'

interface Aria2Event {
  gid: string
}

function makeFakeRpc() {
  let completeHandler: ((e: Aria2Event) => void) | null = null
  let errorHandler: ((e: Aria2Event) => void) | null = null
  const addUriCalls: {
    uris: string[]
    options: Record<string, string | string[]>
  }[] = []
  const forceRemoveCalls: string[] = []
  const removeDownloadResultCalls: string[] = []

  const tellStatusCalls: { gid: string; keys?: string[] }[] = []
  let tellStatusImpl: (
    gid: string,
    keys?: string[]
  ) => Promise<{
    status?: string
    completedLength?: string
    totalLength?: string
    connections?: string
    downloadSpeed?: string
  }> = () => Promise.resolve({ completedLength: '0', totalLength: '0' })

  return {
    rpc: {
      addUri: vi.fn(
        (uris: string[], options: Record<string, string | string[]>) => {
          addUriCalls.push({ uris, options })
          return Promise.resolve('gid-1')
        }
      ),
      forceRemoveTask: vi.fn((gid: string) => {
        forceRemoveCalls.push(gid)
        return Promise.resolve()
      }),
      removeDownloadResult: vi.fn((gid: string) => {
        removeDownloadResultCalls.push(gid)
        return Promise.resolve()
      }),
      tellStatus: vi.fn((gid: string, keys?: string[]) => {
        tellStatusCalls.push({ gid, keys })
        return tellStatusImpl(gid, keys)
      }),
      onDownloadComplete: vi.fn((handler: (e: Aria2Event) => void) => {
        completeHandler = handler
      }),
      onDownloadError: vi.fn((handler: (e: Aria2Event) => void) => {
        errorHandler = handler
      }),
    },
    fireComplete: (gid: string) => completeHandler?.({ gid }),
    fireError: (gid: string) => errorHandler?.({ gid }),
    setTellStatus: (
      impl: (
        gid: string,
        keys?: string[]
      ) => Promise<{
        completedLength?: string
        totalLength?: string
        connections?: string
        downloadSpeed?: string
      }>
    ) => {
      tellStatusImpl = impl
    },
    addUriCalls,
    forceRemoveCalls,
    removeDownloadResultCalls,
    tellStatusCalls,
  }
}

describe('Aria2SegmentClient', () => {
  it('fan-out: two onComplete subscribers both receive the gid', () => {
    const { rpc, fireComplete } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    client.onComplete(cb1)
    client.onComplete(cb2)
    fireComplete('gid-99')
    expect(cb1).toHaveBeenCalledWith('gid-99')
    expect(cb2).toHaveBeenCalledWith('gid-99')
  })

  it('fan-out: two onError subscribers both receive the gid', () => {
    const { rpc, fireError } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    client.onError(cb1)
    client.onError(cb2)
    fireError('gid-99')
    expect(cb1).toHaveBeenCalledWith('gid-99')
    expect(cb2).toHaveBeenCalledWith('gid-99')
  })

  it('addUri forwards uris and maps opts to string aria2 options', async () => {
    const { rpc, addUriCalls } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    const gid = await client.addUri(['http://example.com/seg.ts'], {
      dir: '/tmp/media',
      out: '000001.seg',
      header: ['Cookie: foo=bar'],
      'max-tries': 5,
      'retry-wait': 3,
    })
    expect(gid).toBe('gid-1')
    expect(addUriCalls).toHaveLength(1)
    const { uris, options } = addUriCalls[0]
    expect(uris).toEqual(['http://example.com/seg.ts'])
    expect(options.dir).toBe('/tmp/media')
    expect(options.out).toBe('000001.seg')
    expect(options.header).toEqual(['Cookie: foo=bar'])
    expect(options['max-tries']).toBe('5')
    expect(options['retry-wait']).toBe('3')
    expect(options.continue).toBe('false')
  })

  it('forceRemove stops the gid and purges its durable result', async () => {
    const { rpc, forceRemoveCalls, removeDownloadResultCalls } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    await client.forceRemove('gid-42')
    expect(forceRemoveCalls).toEqual(['gid-42'])
    expect(removeDownloadResultCalls).toEqual(['gid-42'])
  })

  // C2: isSegmentGid tracking
  it('isSegmentGid returns true after addUri, false before', async () => {
    const { rpc } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    expect(client.isSegmentGid('gid-1')).toBe(false)
    await client.addUri(['http://cdn/seg.ts'], { dir: '/tmp', out: 'seg.ts' })
    expect(client.isSegmentGid('gid-1')).toBe(true)
  })

  it('isSegmentGid returns false after forceRemove', async () => {
    const { rpc } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    await client.addUri(['http://cdn/seg.ts'], { dir: '/tmp', out: 'seg.ts' })
    expect(client.isSegmentGid('gid-1')).toBe(true)
    await client.forceRemove('gid-1')
    expect(client.isSegmentGid('gid-1')).toBe(false)
  })

  it('keeps isSegmentGid true while rpc.forceRemove is pending (no remove-race window)', async () => {
    let resolveRemove: () => void = () => {}
    const rpc = {
      addUri: async () => 'gid-1',
      forceRemoveTask: () =>
        new Promise<void>((r) => {
          resolveRemove = r
        }),
      removeDownloadResult: async () => {},
      tellStatus: async () => ({ completedLength: '0', totalLength: '0' }),
      onDownloadComplete: () => {},
      onDownloadError: () => {},
    }
    const client = new Aria2SegmentClient(rpc, rpc)
    await client.addUri(['http://cdn/seg.ts'], { dir: '/tmp', out: 'seg.ts' })
    expect(client.isSegmentGid('gid-1')).toBe(true)
    const p = client.forceRemove('gid-1')
    // While aria2 has NOT yet dropped the download, the gid must stay in the
    // skip-set — else the poll loop mints a phantom segment task.
    expect(client.isSegmentGid('gid-1')).toBe(true)
    resolveRemove()
    await p
    expect(client.isSegmentGid('gid-1')).toBe(false)
  })

  it('overrides inherited endpoint, bypass and credentials for an explicit media task proxy', async () => {
    const { rpc, addUriCalls } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    await client.addUri(['https://cdn.example/part'], {
      dir: '/tmp',
      out: 'part',
      taskProxy: 'http://proxy.example:8080',
    })
    expect(addUriCalls[0].options).toMatchObject({
      'http-proxy': 'http://proxy.example:8080/',
      'https-proxy': 'http://proxy.example:8080/',
      'no-proxy': '',
      'https-proxy-user': '',
      'all-proxy-passwd': '',
    })
  })

  it('keeps a completed gid owned until its durable result is purged', async () => {
    const { rpc, fireComplete } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    await client.addUri(['http://cdn/seg.ts'], { dir: '/tmp', out: 'seg.ts' })
    expect(client.isSegmentGid('gid-1')).toBe(true)
    fireComplete('gid-1')
    expect(client.isSegmentGid('gid-1')).toBe(true)
    await client.removeDownloadResult('gid-1')
    expect(client.isSegmentGid('gid-1')).toBe(false)
  })

  it('keeps an errored gid owned until its durable result is purged', async () => {
    const { rpc, fireError } = makeFakeRpc()
    const client = new Aria2SegmentClient(rpc, rpc)
    await client.addUri(['http://cdn/seg.ts'], { dir: '/tmp', out: 'seg.ts' })
    expect(client.isSegmentGid('gid-1')).toBe(true)
    fireError('gid-1')
    expect(client.isSegmentGid('gid-1')).toBe(true)
    await client.removeDownloadResult('gid-1')
    expect(client.isSegmentGid('gid-1')).toBe(false)
  })

  // Byte-progress seam (Bug A): tellStatus delegates to the RPC, requesting
  // only the two length fields, and parses aria2's string values to numbers.
  it('tellStatus parses aria2 string lengths to numbers', async () => {
    const { rpc, setTellStatus, tellStatusCalls } = makeFakeRpc()
    setTellStatus(async () => ({
      completedLength: '1024',
      totalLength: '4096',
      downloadSpeed: '2048',
    }))
    const client = new Aria2SegmentClient(rpc, rpc)

    const result = await client.tellStatus('gid-7')

    expect(result).toEqual({
      completedLength: 1024,
      totalLength: 4096,
      downloadSpeed: 2048,
    })
    // Request status and transfer counters.
    expect(tellStatusCalls).toEqual([
      {
        gid: 'gid-7',
        keys: [
          'status',
          'completedLength',
          'totalLength',
          'connections',
          'downloadSpeed',
        ],
      },
    ])
  })

  it('tellStatus forwards aria2 terminal status for poll reconciliation', async () => {
    const { rpc, setTellStatus } = makeFakeRpc()
    setTellStatus(async () => ({
      status: 'complete',
      completedLength: '4096',
      totalLength: '4096',
    }))
    const client = new Aria2SegmentClient(rpc, rpc)

    const result = await client.tellStatus('gid-8')

    expect(result).toEqual({
      status: 'complete',
      completedLength: 4096,
      totalLength: 4096,
    })
  })

  it.each([
    ['0', 0],
    ['12', 12],
    ['', undefined],
    ['-1', undefined],
    ['2.5', undefined],
    ['9007199254740992', undefined],
  ] as const)('parses a connection count of %j', async (raw, expected) => {
    const { rpc, setTellStatus } = makeFakeRpc()
    setTellStatus(async () => ({
      completedLength: '1',
      totalLength: '2',
      connections: raw,
    }))
    const result = await new Aria2SegmentClient(rpc, rpc).tellStatus('gid')
    expect(result?.connections).toBe(expected)
    expect(result?.completedLength).toBe(1)
  })

  it('tellStatus returns null when the RPC rejects (unknown gid / error)', async () => {
    const { rpc, setTellStatus } = makeFakeRpc()
    setTellStatus(async () => {
      throw new Error('GID not found')
    })
    const client = new Aria2SegmentClient(rpc, rpc)

    const result = await client.tellStatus('gid-gone')

    expect(result).toBeNull()
  })

  it('tellStatus returns null when a length field is missing / non-numeric', async () => {
    const { rpc, setTellStatus } = makeFakeRpc()
    setTellStatus(async () => ({ totalLength: '4096' }))
    const client = new Aria2SegmentClient(rpc, rpc)

    const result = await client.tellStatus('gid-partial')

    expect(result).toBeNull()
  })
})

describe('Aria2SegmentClient split options', () => {
  const MIB = 1024 * 1024

  async function optionsFor(
    profile: EnginePerformanceProfile,
    running: () => Promise<Record<string, string>>,
    header?: string[]
  ) {
    const { rpc, addUriCalls } = makeFakeRpc()
    const client = new Aria2SegmentClient(
      { ...rpc, getGlobalOption: running },
      rpc,
      () => profile
    )
    await client.addUri(['https://example.com/a.seg'], {
      dir: '/tmp/x',
      out: 'a.seg',
      wholeStream: true,
      streamBytes: 6 * MIB,
      header,
    })
    return addUriCalls[0]?.options
  }

  const engineUses = (bytes: number) => (): Promise<Record<string, string>> =>
    Promise.resolve({
      'min-split-size': String(bytes),
      split: '16',
      'max-connection-per-server': '64',
    })

  it('lowers the split size on the Auto profile', async () => {
    const options = await optionsFor('auto', engineUses(4 * MIB))
    expect(options?.['min-split-size']).toBe('1M')
    expect(options?.split).toBe('4')
  })

  it.each([
    { connections: 1, header: undefined, expected: '1' },
    { connections: 3, header: undefined, expected: '3' },
    { connections: 3, header: ['rAnGe: bytes=10-19'], expected: '1' },
  ])(
    'respects task overrides and fixed ranges on Auto: %j',
    async ({ connections, header, expected }) => {
      const { rpc, addUriCalls } = makeFakeRpc()
      const getGlobalOption = vi.fn(engineUses(4 * MIB))
      const client = new Aria2SegmentClient(
        { ...rpc, getGlobalOption },
        rpc,
        () => 'auto'
      )
      await client.addUri(['https://example.com/video'], {
        dir: '/tmp',
        out: 'video',
        wholeStream: true,
        streamBytes: 6 * MIB,
        connections,
        header,
      })
      expect(getGlobalOption).not.toHaveBeenCalled()
      expect(addUriCalls[0].options).toMatchObject({
        split: expected,
        'max-connection-per-server': expected,
      })
      expect(addUriCalls[0].options['min-split-size']).toBeUndefined()
    }
  )

  it('never raises the running connection or split limit', async () => {
    const options = await optionsFor('auto', async () => ({
      'min-split-size': String(4 * MIB),
      split: '2',
      'max-connection-per-server': '3',
    }))
    expect(options?.split).toBe('2')
  })

  it('keeps parallel playlist fragments single-connection without polling global options', async () => {
    const { rpc, addUriCalls } = makeFakeRpc()
    const getGlobalOption = vi.fn(engineUses(4 * MIB))
    const client = new Aria2SegmentClient(
      { ...rpc, getGlobalOption },
      rpc,
      () => 'auto'
    )
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        client.addUri([`https://cdn.example/${i}`], {
          dir: '/tmp/x',
          out: String(i),
        })
      )
    )
    expect(getGlobalOption).not.toHaveBeenCalled()
    for (const { options } of addUriCalls) {
      expect(options.split).toBe('1')
      expect(options['max-connection-per-server']).toBe('1')
      expect(options['min-split-size']).toBeUndefined()
    }
  })

  it.each([undefined, 0, MIB, 64 * MIB])(
    'inherits engine tuning for a whole stream of %s bytes',
    async (streamBytes) => {
      const { rpc, addUriCalls } = makeFakeRpc()
      const getGlobalOption = vi.fn(engineUses(4 * MIB))
      const client = new Aria2SegmentClient(
        { ...rpc, getGlobalOption },
        rpc,
        () => 'auto'
      )
      await client.addUri(['https://cdn.example/large'], {
        dir: '/tmp/x',
        out: 'large',
        wholeStream: true,
        streamBytes,
      })
      expect(getGlobalOption).not.toHaveBeenCalled()
      expect(addUriCalls[0].options.split).toBeUndefined()
      expect(addUriCalls[0].options['min-split-size']).toBeUndefined()
    }
  )

  it('reserves the first stream before polling and releases it independently of durable cleanup', async () => {
    const { rpc, addUriCalls, fireComplete } = makeFakeRpc()
    const gate = Promise.withResolvers<Record<string, string>>()
    const getGlobalOption = vi
      .fn(engineUses(4 * MIB))
      .mockReturnValueOnce(gate.promise)
    rpc.addUri.mockImplementation(async (uris, options) => {
      addUriCalls.push({ uris, options })
      return options.out as string
    })
    const client = new Aria2SegmentClient(
      { ...rpc, getGlobalOption },
      rpc,
      () => 'auto'
    )
    const add = (name: string) =>
      client.addUri([`https://cdn.example/${name}`], {
        dir: '/tmp/x',
        out: name,
        wholeStream: true,
        streamBytes: 6 * MIB,
      })
    const video = add('video')
    const audio = add('audio')
    gate.resolve(await engineUses(4 * MIB)())
    await Promise.all([video, audio])
    expect(getGlobalOption).toHaveBeenCalledOnce()
    const splits = (name: string) =>
      addUriCalls.find((c) => c.options.out === name)?.options.split
    expect(splits('video')).toBe('4')
    expect(splits('audio')).toBe('1')
    fireComplete('audio')
    await add('third')
    expect(splits('third')).toBe('1')
    fireComplete('video')
    rpc.removeDownloadResult.mockRejectedValueOnce(new Error('busy'))
    await expect(client.removeDownloadResult('video')).rejects.toThrow('busy')
    expect(client.isSegmentGid('video')).toBe(true)
    await add('next')
    expect(splits('next')).toBe('4')
    await client.removeDownloadResult('video')
    await add('last')
    expect(splits('last')).toBe('1')
  })

  it('cancels a pending split decision and reports sampled connections on the next run', async () => {
    const { rpc, addUriCalls, setTellStatus, fireComplete } = makeFakeRpc()
    const gate = Promise.withResolvers<Record<string, string>>()
    const getGlobalOption = vi
      .fn(engineUses(4 * MIB))
      .mockReturnValueOnce(gate.promise)
    const client = new Aria2SegmentClient(
      { ...rpc, getGlobalOption },
      rpc,
      () => 'auto'
    )
    let poll!: () => void | Promise<void>
    const makeDownloader = () =>
      new SegmentDownloader({
        aria2: client,
        tmpDir: '/tmp/x',
        pollScheduler: (cb) => {
          poll = cb
          return () => {}
        },
      })
    const run = (downloader: SegmentDownloader) =>
      downloader.run(
        {
          container: 'single',
          isComplete: true,
          streamBytes: 6 * MIB,
          segments: [{ url: 'https://cdn.example/video', index: 0 }],
        },
        {},
        () => {}
      )
    const first = makeDownloader()
    const cancelled = expect(run(first)).rejects.toThrow('cancelled')
    expect(getGlobalOption).toHaveBeenCalledOnce()
    expect(first.getActiveConnectionCount()).toBeUndefined()
    await first.cancel()
    await cancelled
    gate.resolve(await engineUses(4 * MIB)())
    expect(addUriCalls).toHaveLength(0)

    const downloader = makeDownloader()
    const next = run(downloader)
    await new Promise((resolve) => setImmediate(resolve))
    expect(addUriCalls[0].options.split).toBe('4')
    expect(downloader.getActiveConnectionCount()).toBeUndefined()
    setTellStatus(async () => ({
      completedLength: '10',
      totalLength: '100',
      connections: '2',
    }))
    await poll()
    expect(downloader.getActiveConnectionCount()).toBe(2)
    fireComplete('gid-1')
    await next
    expect(downloader.getActiveConnectionCount()).toBe(0)
  })

  it('stops waiting for a stalled options call and uses the engine defaults', async () => {
    vi.useFakeTimers()
    try {
      const pending = optionsFor('auto', () => new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(1000)
      const options = await pending
      expect(options?.['min-split-size']).toBeUndefined()
      expect(options?.split).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases an origin when submission fails', async () => {
    const { rpc, addUriCalls } = makeFakeRpc()
    const client = new Aria2SegmentClient(
      { ...rpc, getGlobalOption: engineUses(4 * MIB) },
      rpc,
      () => 'auto'
    )
    rpc.addUri.mockRejectedValueOnce(new Error('disconnected'))
    const add = () =>
      client.addUri(['https://cdn.example/video'], {
        dir: '/tmp/x',
        out: 'video',
        wholeStream: true,
        streamBytes: 6 * MIB,
      })
    await expect(add()).rejects.toThrow('disconnected')
    await add()
    expect(addUriCalls[0].options.split).toBe('4')
  })

  it.each(['', '0', '-1', 'invalid'])(
    'ignores an invalid running minimum of %j',
    async (size) => {
      const options = await optionsFor('auto', async () => ({
        'min-split-size': size,
        split: '16',
        'max-connection-per-server': '64',
      }))
      expect(options?.['min-split-size']).toBeUndefined()
    }
  )

  it.each(['balanced', 'high', 'maximum', 'custom'] as const)(
    'keeps the configured split settings on the %s profile',
    async (profile) => {
      const options = await optionsFor(profile, engineUses(4 * MIB))
      expect(options?.['min-split-size']).toBeUndefined()
      expect(options?.split).toBeUndefined()
    }
  )

  it('keeps the larger split size Auto picks for HDD and network drives', async () => {
    const options = await optionsFor('auto', engineUses(20 * MIB))
    expect(options?.['min-split-size']).toBeUndefined()
  })

  it('leaves the split size alone when the engine cannot be read', async () => {
    const options = await optionsFor('auto', () =>
      Promise.reject(new Error('rpc down'))
    )
    expect(options?.['min-split-size']).toBeUndefined()
  })

  it.each(['auto', 'maximum', 'custom'] as const)(
    'does not split a byte-range segment on the %s profile',
    async (profile) => {
      const options = await optionsFor(profile, engineUses(4 * MIB), [
        'Referer: https://example.com/',
        'Range: bytes=0-99',
      ])
      expect(options?.split).toBe('1')
      expect(options?.['min-split-size']).toBeUndefined()
    }
  )
})
