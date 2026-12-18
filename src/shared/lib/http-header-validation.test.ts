import { describe, expect, it } from 'vitest'
import {
  assertValidHttpHeader,
  assertValidHttpHeaderLine,
  isValidHttpHeaderName,
  isValidHttpHeaderValue,
  MAX_HTTP_HEADER_VALUE_BYTES,
} from './http-header-validation'

describe('http-header-validation', () => {
  it('accepts valid RFC 9110 header names and values', () => {
    expect(isValidHttpHeaderName('X-Tenant-Id')).toBe(true)
    expect(isValidHttpHeaderName('Authorization')).toBe(true)
    expect(isValidHttpHeaderValue('Bearer token_123')).toBe(true)
    expect(isValidHttpHeaderValue('a\tb')).toBe(true)
    expect(isValidHttpHeaderValue('https://example.com/中文')).toBe(true)
    expect(() => assertValidHttpHeader('X-Tenant', 'acme')).not.toThrow()
    expect(() => assertValidHttpHeaderLine('X-Tenant: acme')).not.toThrow()
  })

  it.each([
    '',
    'Bad Name',
    'Bad:Name',
    'Bad\rName',
    'Bad\nName',
    'Bad\0Name',
    '中文',
  ])('rejects invalid header name: %j', (name) => {
    expect(isValidHttpHeaderName(name)).toBe(false)
    expect(() => assertValidHttpHeader(name, 'ok')).toThrow(TypeError)
  })

  it.each([
    'acme\r\nX-Injected: pwned',
    'acme\rX-Injected: pwned',
    'acme\nX-Injected: pwned',
    'acme\0null',
    'acme\x7fdel',
    'acme\u0085nextline',
    'acme\u2028linesep',
    'acme\u2029parasep',
    'lone-\uD800-surrogate',
    'a'.repeat(MAX_HTTP_HEADER_VALUE_BYTES + 1),
  ])('rejects unsafe header value: %j', (value) => {
    expect(isValidHttpHeaderValue(value)).toBe(false)
    expect(() => assertValidHttpHeader('X-Tenant', value)).toThrow(TypeError)
  })

  it('rejects malformed or injected header lines', () => {
    expect(() => assertValidHttpHeaderLine('no-colon')).toThrow(TypeError)
    expect(() =>
      assertValidHttpHeaderLine('X-Tenant: ok\r\nCookie: evil=1')
    ).toThrow(TypeError)
  })
})
