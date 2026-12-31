import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DEFAULT_ENGINE_SETTINGS } from '@core/settings/validators'
import {
  type Aria2Handle,
  bundledAria2Exists,
  canBindLoopbackTcp,
  connectAdapter,
  spawnAria2ForTest,
} from '@test-utils/aria2'
import { expect, it } from 'vitest'
import { Aria2ConfigBuilder } from './aria2-config-builder'

it.skipIf(!bundledAria2Exists() || !canBindLoopbackTcp())(
  'uses the configured download slots even with adaptive scheduling in aria2.conf',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'motrix-concurrency-'))
    const server = createServer((_req, res) => {
      // Hold each download open so a free slot cannot come from completion.
      res.writeHead(200, { 'Content-Length': 65536 })
      res.write(Buffer.alloc(1024))
    })
    let handle: Aria2Handle | undefined
    let disconnect: (() => void) | undefined
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('No HTTP port')

      // A constant one-slot curve avoids depending on aria2's speed sampling.
      await writeFile(
        path.join(root, 'aria2.conf'),
        'optimize-concurrent-downloads=1:0\n'
      )
      const args = new Aria2ConfigBuilder('', root).buildArgs(
        {
          ...DEFAULT_ENGINE_SETTINGS,
          maxConcurrentDownloads: 2,
          dhtEnabled: false,
        },
        false,
        null,
        { download: 0, upload: 0 },
        root
      )
      handle = await spawnAria2ForTest({
        baseDir: root,
        extraArgs: [
          '--no-conf=false',
          ...args.filter((arg) => !/^--rpc-(listen-port|secret)=/.test(arg)),
          '--bt-enable-lpd=false',
        ],
      })
      const wired = await connectAdapter(handle)
      disconnect = wired.disconnect
      for (let i = 0; i < 3; i++) {
        await wired.rpc.addUri([`http://127.0.0.1:${address.port}/${i}.bin`])
      }
      const stats = () => wired.rpc.getGlobalStat()
      await expect
        .poll(stats, { timeout: 5000 })
        .toMatchObject({ numActive: '2', numWaiting: '1' })
      await wired.rpc.changeGlobalOption({ 'max-concurrent-downloads': '3' })
      await expect
        .poll(stats, { timeout: 5000 })
        .toMatchObject({ numActive: '3', numWaiting: '0' })
    } finally {
      disconnect?.()
      await handle?.kill()
      server.close()
      server.closeAllConnections()
      await rm(root, { recursive: true, force: true })
    }
  },
  15_000
)
