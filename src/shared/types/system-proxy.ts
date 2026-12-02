export interface SystemProxyResult {
  protocol: 'http' | 'https' | 'socks5'
  host: string
  port: number
  user?: string
  password?: string
  bypass?: string[]
}

export type ProxyDiagnosticsResult =
  | { status: 'disabled' | 'invalid' }
  | {
      status: 'reachable' | 'unreachable' | 'requestFailed'
      ipv4: boolean
      ipv6: boolean
    }
