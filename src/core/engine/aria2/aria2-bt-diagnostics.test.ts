import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { Aria2BtDiagnostics } from './aria2-bt-diagnostics'

it('distinguishes confirmed listeners, saved nodes, and unavailable observations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bt-diagnostics-'))
  try {
    const file = path.join(root, 'dht.dat')
    const snapshot = Buffer.alloc(2 * 56)
    snapshot.set([0xa1, 0xa2, 2, 0, 0, 0, 0, 3])
    snapshot.writeBigUInt64BE(1_800_000_000n, 8)
    snapshot.writeUInt32BE(1, 48)
    snapshot[56] = 6
    await writeFile(file, snapshot)
    const diagnostics = new Aria2BtDiagnostics()
    diagnostics.observe(
      '12/03 14:25:03 [NOTICE] IPv4 DHT: listening on UDP port 26711',
      'debug'
    )
    diagnostics.observe(
      '12/03 14:25:03 [ERROR] tracker request failed https://user:pass@example.org/private?token=x',
      'error'
    )
    const options = {
      'enable-dht': 'true',
      'dht-file-path': file,
      'enable-dht6': 'false',
      'dht-file-path6': path.join(root, 'missing.dat'),
    }
    const report = await diagnostics.report(options)
    expect(report.ipv4).toMatchObject({
      dhtEnabled: true,
      tcpPort: null,
      udpPort: 26711,
      savedRoutingTable: { nodeCount: 1, savedAt: 1_800_000_000_000 },
    })
    expect(report.ipv6).toMatchObject({
      dhtEnabled: false,
      udpPort: null,
      savedRoutingTable: null,
    })
    expect(report.recentDiagnostics).toEqual([
      '12/03 14:25:03 [ERROR] tracker request failed <url>',
    ])
    await writeFile(file, snapshot.subarray(0, 56))
    expect(
      (await diagnostics.report(options)).ipv4.savedRoutingTable
    ).toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
