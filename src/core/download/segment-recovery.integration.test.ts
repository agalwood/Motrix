import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { SegmentPlan } from '@core/media/segment-plan'
import {
  bundledAria2Exists,
  canBindLoopbackTcp,
  connectAdapter,
  spawnAria2ForTest,
} from '@test-utils/aria2'
import { expect, it, vi } from 'vitest'
import { Aria2SegmentClient } from './aria2-segment-client'
import { SegmentDownloader } from './segment-downloader'

it.skipIf(!bundledAria2Exists() || !canBindLoopbackTcp())(
  'refreshes a rejected track once and assembles verified chunks through real aria2',
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'motrix-segment-'))
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/stale')) {
        res.writeHead(403, { 'Content-Length': 0 })
        res.end()
      } else if (req.url?.startsWith('/ignored')) {
        res.end('abcdef')
      } else res.end(req.url === '/fresh/0' ? 'abc' : 'def')
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string')
      throw Error('Test HTTP server failed')
    const origin = `http://127.0.0.1:${address.port}`
    let engine: Awaited<ReturnType<typeof spawnAria2ForTest>> | undefined
    let conn: Awaited<ReturnType<typeof connectAdapter>> | undefined
    let dl: SegmentDownloader | undefined
    try {
      engine = await spawnAria2ForTest({ baseDir: dir })
      conn = await connectAdapter(engine)
      const client = new Aria2SegmentClient(conn.rpc, conn.adapter)
      const refresh = vi.fn(async () => plan('fresh'))
      function plan(kind: string): SegmentPlan {
        return {
          container: 'single',
          isComplete: true,
          segments: [0, 1].map((index) => ({
            index,
            url: `${origin}/${kind}/${index}`,
            expectedBytes: 3,
          })),
          httpChunks: { headers: {}, refresh },
        }
      }
      dl = new SegmentDownloader({ aria2: client, tmpDir: dir })
      const result = await dl.run(plan('stale'), {}, () => {})
      expect(refresh).toHaveBeenCalledOnce()
      expect(
        (
          await Promise.all(
            result.partPaths.map((file) => readFile(file, 'utf8'))
          )
        ).join('')
      ).toBe('abcdef')
      await expect(dl.run(plan('ignored'), {}, () => {})).rejects.toThrow(
        'unexpected chunk length'
      )
    } finally {
      await dl?.cancel()
      conn?.disconnect()
      await engine?.kill()
      server.closeAllConnections()
      server.close()
      await rm(dir, { force: true, recursive: true })
    }
  },
  30000
)
