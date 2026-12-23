// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  bundledAria2Exists,
  canBindLoopbackTcp,
  connectAdapter,
  spawnAria2ForTest,
} from '@test-utils/aria2'
import { describe, expect, it, vi } from 'vitest'
import { Aria2SegmentClient } from './aria2-segment-client'

const MIB = 1024 * 1024
const BODY = Buffer.alloc(12 * MIB)
for (let i = 0; i < BODY.length; i += 4) BODY.writeUInt32LE(i, i)

/** Serves BODY with Range support, slowly enough for connections to overlap. */
async function startServer() {
  const stats = { requests: 0, live: 0, peak: 0 }
  const server = createServer((req, res) => {
    const size = Number(req.url?.slice(1))
    const range = /^bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Number(range[2]) : size - 1
    stats.requests++
    stats.peak = Math.max(stats.peak, ++stats.live)
    res.writeHead(range ? 206 : 200, {
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    })
    let offset = start
    const timer = setInterval(() => {
      const next = Math.min(offset + 256 * 1024, end + 1)
      res.write(BODY.subarray(offset, next))
      offset = next
      if (offset > end) {
        clearInterval(timer)
        res.end()
      }
    }, 20)
    res.on('close', () => {
      clearInterval(timer)
      stats.live--
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    stats,
    url: (size: number) => `http://127.0.0.1:${port}/${size}`,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function download(options: {
  engineMinSplitSize: number
  profile: 'auto' | 'custom' | 'maximum'
  size: number
  header?: string[]
}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'motrix-segment-split-'))
  const server = await startServer()
  const aria2 = await spawnAria2ForTest({
    baseDir: dir,
    extraArgs: [
      // Motrix does not preallocate files under 64 MiB (extra/aria2.conf).
      '--file-allocation=none',
      '--split=16',
      '--max-connection-per-server=64',
      `--min-split-size=${options.engineMinSplitSize}`,
    ],
  })
  const { rpc, disconnect } = await connectAdapter(aria2)
  try {
    const client = new Aria2SegmentClient(
      rpc,
      {
        forceRemoveTask: async (gid) => {
          await rpc.forceRemove(gid)
        },
        removeDownloadResult: async (gid) => {
          await rpc.removeDownloadResult(gid)
        },
      },
      () => options.profile
    )
    const gid = await client.addUri([server.url(options.size)], {
      dir,
      out: 'segment',
      header: options.header,
    })
    // A byte-range download ends in an aria2 error both with and without this
    // change, so wait for it to stop instead of for success.
    await vi.waitFor(
      async () => {
        const { status } = await rpc.tellStatus(gid, ['status'])
        expect(['complete', 'error']).toContain(status)
      },
      { timeout: 15_000, interval: 50 }
    )
    return { ...server.stats, file: await readFile(path.join(dir, 'segment')) }
  } finally {
    disconnect()
    await aria2.kill()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

describe.skipIf(!bundledAria2Exists() || !canBindLoopbackTcp())(
  'segment split options with the released aria2 binary',
  () => {
    it('uses more connections for a small segment on Auto', async () => {
      const result = await download({
        engineMinSplitSize: 4 * MIB,
        profile: 'auto',
        size: 6 * MIB,
      })
      expect(result.peak).toBeGreaterThan(1)
      expect(result.file.equals(BODY.subarray(0, 6 * MIB))).toBe(true)
    }, 30_000)

    it.each([
      ['custom', 4 * MIB],
      ['auto', 20 * MIB],
    ] as const)(
      'keeps one connection on %s when the engine split size is %i',
      async (profile, engineMinSplitSize) => {
        const result = await download({
          engineMinSplitSize,
          profile,
          size: 6 * MIB,
        })
        expect(result.peak).toBe(1)
      },
      30_000
    )

    it('writes only the requested bytes for a byte-range segment', async () => {
      // The Maximum profile runs the engine with a 1 MiB split size.
      const result = await download({
        engineMinSplitSize: MIB,
        profile: 'maximum',
        size: 12 * MIB,
        header: [`Range: bytes=${2 * MIB}-${8 * MIB - 1}`],
      })
      expect(result.peak).toBe(1)
      expect(result.file.equals(BODY.subarray(2 * MIB, 8 * MIB))).toBe(true)
    }, 30_000)
  }
)
