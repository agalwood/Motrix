// 跨层 HTTP Header 语法与控制字符校验原语（不依赖 Node API，供 shared/core/renderer 共用）。

const UTF8_ENCODER = new TextEncoder()

export const MAX_HTTP_HEADER_NAME_BYTES = 256
export const MAX_HTTP_HEADER_VALUE_BYTES = 16_384

// RFC 9110 field-name (token = 1*tchar)
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

// 禁止 C0 控制字符（含 CR/LF/NUL，但保留水平制表符 \t）、DEL 以及 Unicode 行分隔符
// biome-ignore lint/suspicious/noControlCharactersInRegex: 明确拦截 HTTP 头部控制字符与 CRLF 注入
const FORBIDDEN_HEADER_VALUE_RE = /[\x00-\x08\x0A-\x1F\x7F\u0085\u2028\u2029]/u

/** 校验 HTTP Header 名称是否符合 RFC 9110 token 规范且未超长。 */
export function isValidHttpHeaderName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_HTTP_HEADER_NAME_BYTES) {
    return false
  }
  return HTTP_HEADER_NAME_RE.test(name)
}

/** 校验 HTTP Header 值不包含 CR/LF/NUL/控制字符、孤立代理对及行分隔符。 */
export function isValidHttpHeaderValue(value: string): boolean {
  if (!value.isWellFormed()) return false
  if (FORBIDDEN_HEADER_VALUE_RE.test(value)) return false
  return UTF8_ENCODER.encode(value).byteLength <= MAX_HTTP_HEADER_VALUE_BYTES
}

/** 断言单个 HTTP Header 的名称和值均安全，否则抛出 TypeError。 */
export function assertValidHttpHeader(name: string, value: string): void {
  if (!isValidHttpHeaderName(name)) {
    throw new TypeError(`Invalid HTTP header name: ${name}`)
  }
  if (!isValidHttpHeaderValue(value)) {
    throw new TypeError(`Invalid HTTP header value for ${name}`)
  }
}

/** 断言形如 `Name: Value` 的完整请求头行不包含注入字符且格式合法。 */
export function assertValidHttpHeaderLine(line: string): void {
  const separator = line.indexOf(':')
  if (separator <= 0) {
    throw new TypeError('Invalid HTTP header line')
  }
  const name = line.slice(0, separator)
  const rawValue = line.slice(separator + 1)
  const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue
  assertValidHttpHeader(name, value)
}
