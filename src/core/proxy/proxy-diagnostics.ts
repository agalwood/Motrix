import { createConnection } from 'node:net'
import { DirectResourceValidatorService } from '@core/task/direct-resource-validator'
import type { ProxySettings } from '@shared/types/settings'
import type { ProxyDiagnosticsResult } from '@shared/types/system-proxy'
import { normalizeProxyUrl } from './aria2-proxy-routing'
import { proxyToUrl } from './serializers'

const TEST_URL = 'https://example.com/'
const TCP_TIMEOUT_MS = 2500
const PROXY_TIMEOUT_MS = 5000

export async function diagnoseConfiguredProxy(
  settings: ProxySettings
): Promise<ProxyDiagnosticsResult> {
  if (!settings.enabled) return { status: 'disabled' }

  let proxy: URL | null
  try {
    proxy = normalizeProxyUrl(proxyToUrl(settings))
  } catch {
    return { status: 'invalid' }
  }
  if (!proxy) return { status: 'invalid' }

  const host = proxy.hostname.replace(/^\[|\]$/g, '')
  const [ipv4, ipv6] = await Promise.all([
    testTcp(host, settings.port, 4),
    testTcp(host, settings.port, 6),
  ])
  if (!ipv4 && !ipv6) return { status: 'unreachable', ipv4, ipv6 }

  // Use the download metadata client's HTTP/SOCKS implementation; its timeout
  // also tears down stalled negotiation sockets. Ignore the bypass list here
  // so a successful test necessarily exercised the proxy endpoint.
  const service = new DirectResourceValidatorService(
    undefined,
    PROXY_TIMEOUT_MS
  )
  try {
    const metadata = await service.probe(TEST_URL, { proxy: proxy.toString() })
    return { status: metadata ? 'reachable' : 'requestFailed', ipv4, ipv6 }
  } catch {
    // Neither the credentials nor upstream error strings cross IPC or logs.
    return { status: 'requestFailed', ipv4, ipv6 }
  }
}

function testTcp(host: string, port: number, family: 4 | 6): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({
      host,
      port,
      family,
      autoSelectFamily: false,
    })
    const finish = (connected: boolean) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(connected)
    }
    const timer = setTimeout(() => finish(false), TCP_TIMEOUT_MS)
    socket.once('connect', () => finish(socket.remoteFamily === `IPv${family}`))
    socket.once('error', () => finish(false))
  })
}
