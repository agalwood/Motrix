import { getServers } from 'node:dns'
import { networkInterfaces } from 'node:os'
import { getLogger } from '@core/logger'

const log = getLogger('aria2')

// A TUN interface can appear while the physical interface stays up. Include
// every non-loopback address and retain resolver order (it denotes priority).
export function dnsNetworkSignature(route?: string): string | null {
  try {
    const addresses = Object.entries(networkInterfaces())
      .flatMap(([name, entries]) =>
        (entries ?? [])
          .filter((entry) => !entry.internal)
          .map((entry) => [name, entry.cidr ?? entry.address, entry.family])
      )
      .map((address) => JSON.stringify(address))
      .sort()
    return JSON.stringify([addresses, getServers(), route])
  } catch {
    // Interface enumeration may fail briefly while the OS replaces a route.
    return null
  }
}

/** One instance per RPC connection. The fork flushes its process-wide DNS
 * cache when async-dns is submitted, even when the effective value is unchanged. */
export class Aria2NetworkDns {
  private network: string | null
  private pending: Promise<void> | null = null
  private revision = 0
  private connected = true

  constructor(
    private readonly readNetwork: () => string | null,
    private readonly readOptions: () => Promise<Record<string, string>>,
    private readonly writeOption: (value: string) => Promise<unknown>
  ) {
    this.network = readNetwork()
  }

  resolverChanging(): void {
    this.revision++
  }

  disconnect(): void {
    this.connected = false
  }

  refresh(): Promise<void> | null {
    const network = this.readNetwork()
    if (network === null) return this.pending
    if (!this.pending && network === this.network) return null
    const refresh = (this.pending ?? Promise.resolve())
      .then(async () => {
        if (!this.connected || network === this.network) return
        const revision = this.revision
        const options = await this.readOptions()
        if (!this.connected || revision !== this.revision) return
        const value = options['async-dns']
        if (value === 'true' || value === 'false') await this.writeOption(value)
        if (revision === this.revision) this.network = network
      })
      .catch(() => {
        // Keep the previous snapshot so the next request retries. Optional DNS
        // maintenance must not prevent downloading with a compatible engine.
        log.warn('could not refresh aria2 DNS cache after network change')
      })
      .finally(() => {
        if (this.pending === refresh) this.pending = null
      })
    this.pending = refresh
    return refresh
  }
}
