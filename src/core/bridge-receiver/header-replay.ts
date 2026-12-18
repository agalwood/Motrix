import {
  isValidHttpHeaderName,
  isValidHttpHeaderValue,
} from '@shared/lib/http-header-validation'

/**
 * Hop-by-hop and protocol-controlled headers. We strip these before
 * passing headers to aria2 (--header) or our own fetcher. Cookies travel
 * via the `cookies` array and are reconstructed into a single Cookie
 * header at request time; `Host` and `Content-Length` are computed by
 * the HTTP library; the rest are connection-level.
 *
 * Mirrors the list from ② spec §4.1.
 */
const DENYLIST = new Set([
  'cookie',
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
])

/** 检查所有待回放请求头的名称与值是否符合 HTTP 语法且无 CRLF/控制字符。 */
export function hasUnsafeReplayHeaders(
  headers: Record<string, string>
): boolean {
  for (const [key, value] of Object.entries(headers)) {
    if (!isValidHttpHeaderName(key) || !isValidHttpHeaderValue(value)) {
      return true
    }
  }
  return false
}

export function stripHopByHopHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (DENYLIST.has(key.toLowerCase())) continue
    // 纵深防御：同时剔除非法头部名称或含 CR/LF/控制字符的头部值
    if (!isValidHttpHeaderName(key) || !isValidHttpHeaderValue(value)) continue
    out[key] = value
  }
  return out
}

/** Only public negotiation headers can follow a page URL to a different origin.
 * Unknown user-supplied headers may carry site-specific API keys. */
export function mediaRequestHeaders(
  pageUrl: string,
  streamUrl: string,
  supplied: Record<string, string>,
  resolved?: Record<string, string>
): Record<string, string> {
  const sameOrigin = new URL(pageUrl).origin === new URL(streamUrl).origin
  const fromPage = sameOrigin
    ? supplied
    : Object.fromEntries(
        Object.entries(supplied).filter(([key]) =>
          /^(accept|accept-language|user-agent)$/i.test(key)
        )
      )
  return { ...stripHopByHopHeaders(resolved ?? {}), ...fromPage }
}
