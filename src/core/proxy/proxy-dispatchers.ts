import type { Socket } from 'node:net'
import { Agent, buildConnector, ProxyAgent, Socks5ProxyAgent } from 'undici'

/** Connection pools owned by one request or one media-tool installation. */
export class ProxyDispatchers {
  readonly direct = new Agent()
  private proxy?: ProxyAgent | Socks5ProxyAgent
  private readonly negotiatingSockets = new Set<Socket>()
  private closed = false

  forProxy(endpoint: URL, target: URL): ProxyAgent | Socks5ProxyAgent {
    if (
      endpoint.protocol === 'socks5:' &&
      endpoint.password &&
      !endpoint.username
    )
      throw new TypeError('SOCKS5 authentication requires a username')
    if (endpoint.protocol === 'socks5:' && target.hostname.startsWith('[')) {
      // Undici's SOCKS connector treats bracketed IPv6 targets as DNS names.
      throw new TypeError('Unsupported IPv6 SOCKS target')
    }
    if (this.proxy) return this.proxy
    if (endpoint.protocol !== 'socks5:') {
      this.proxy =
        !endpoint.username && endpoint.password
          ? new ProxyAgent({
              uri: endpoint.origin,
              token: `Basic ${Buffer.from(`:${decodeURIComponent(endpoint.password)}`).toString('base64')}`,
            })
          : new ProxyAgent(endpoint.toString())
      return this.proxy
    }
    const baseConnect = buildConnector({})
    const connect: typeof baseConnect = (options, callback) => {
      const hostname = options.hostname.replace(/^\[|\]$/g, '')
      return baseConnect(
        { ...options, hostname, host: hostname },
        (error, socket) => {
          if (error || !socket) {
            callback(error ?? new Error('Missing proxy socket'), null)
            return
          }
          if (this.closed) {
            socket.destroy()
            callback(
              new DOMException('Proxy connection closed', 'AbortError'),
              null
            )
            return
          }
          // Undici takes ownership only after the SOCKS handshake completes.
          this.negotiatingSockets.add(socket)
          socket.once('close', () => this.negotiatingSockets.delete(socket))
          callback(null, socket)
        }
      )
    }
    this.proxy = new Socks5ProxyAgent(endpoint, { connect })
    return this.proxy
  }

  async destroy(): Promise<void> {
    this.closed = true
    for (const socket of this.negotiatingSockets) socket.destroy()
    await Promise.allSettled([this.direct.destroy(), this.proxy?.destroy()])
  }
}
