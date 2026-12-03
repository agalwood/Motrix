import { open } from 'node:fs/promises'
import type { BitTorrentEngineDiagnostics } from '@shared/types/engine'

export class Aria2BtDiagnostics {
  private readonly listeners: Partial<
    Record<`${'IPv4' | 'IPv6'} ${'TCP' | 'UDP'}`, number>
  > = {}
  private readonly diagnostics: string[] = []

  observe(data: string, level: string): void {
    const listener =
      /\[NOTICE\] (IPv[46]) (?:DHT|BitTorrent): listening on (TCP|UDP) port (\d{1,5})\b/.exec(
        data
      )
    if (listener) {
      const key = `${listener[1]} ${listener[2]}` as keyof typeof this.listeners
      const port = Number(listener[3])
      if (port > 0 && port <= 65535) this.listeners[key] = port
    }
    if (
      (level === 'warn' || level === 'error') &&
      /\b(?:DHT|tracker|handshake|TCP port|UDP port|name resolution)\b/i.test(
        data
      )
    ) {
      this.diagnostics.push(
        data
          .replace(/(?:https?|udp|ftp):\/\/[^\s"'<>]+/gi, '<url>')
          .slice(0, 420)
      )
      if (this.diagnostics.length > 6) this.diagnostics.shift()
    }
  }

  async report(
    options: Record<string, string>
  ): Promise<BitTorrentEngineDiagnostics> {
    const bool = (value: string | undefined) =>
      value === 'true' ? true : value === 'false' ? false : null
    const family = async (version: 'IPv4' | 'IPv6', suffix: '' | '6') => {
      const dhtEnabled = bool(options[`enable-dht${suffix}`])
      return {
        dhtEnabled,
        bootstrap: options[`dht-entry-point${suffix}`] || null,
        tcpPort: this.listeners[`${version} TCP`] ?? null,
        udpPort: this.listeners[`${version} UDP`] ?? null,
        savedRoutingTable: dhtEnabled
          ? await readAria2RoutingTable(options[`dht-file-path${suffix}`])
          : null,
      }
    }
    const [ipv4, ipv6] = await Promise.all([
      family('IPv4', ''),
      family('IPv6', '6'),
    ])
    return {
      ipv4,
      ipv6,
      peerExchangeEnabled: bool(options['enable-peer-exchange']),
      localDiscoveryEnabled: bool(options['bt-enable-lpd']),
      recentDiagnostics: [...this.diagnostics],
    }
  }
}

// aria2 routing tables use a 56-byte header and 56-byte node records in
// versions 2 and 3. The table can be absent until the engine first saves it.
async function readAria2RoutingTable(filePath: string | undefined) {
  if (!filePath) return null
  try {
    const file = await open(filePath, 'r')
    try {
      const header = Buffer.alloc(56)
      const { bytesRead } = await file.read(header, 0, header.length, 0)
      if (
        bytesRead !== header.length ||
        header.subarray(0, 7).toString('hex') !== 'a1a20200000000'
      )
        return null
      const version = header[7]
      if (version !== 2 && version !== 3) return null
      const nodeCount = header.readUInt32BE(48)
      if ((await file.stat()).size !== (1 + nodeCount) * 56) return null
      const savedAt =
        (version === 3
          ? Number(header.readBigUInt64BE(8))
          : header.readUInt32BE(8)) * 1000
      return Number.isSafeInteger(savedAt) && savedAt > 0
        ? { nodeCount, savedAt }
        : null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}
