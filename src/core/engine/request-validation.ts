import path from 'node:path'
import { isDownloadFilename } from '@core/fs/finalize-path'
import {
  assertValidHttpHeaderLine,
  isValidHttpHeaderValue,
} from '@shared/lib/http-header-validation'

const RESERVED_TASK_PROXY_OPTIONS = new Set([
  'all-proxy',
  'all-proxy-user',
  'all-proxy-passwd',
  'http-proxy',
  'http-proxy-user',
  'http-proxy-passwd',
  'https-proxy',
  'https-proxy-user',
  'https-proxy-passwd',
  'ftp-proxy',
  'ftp-proxy-user',
  'ftp-proxy-passwd',
  'no-proxy',
  'proxy-method',
])

// Adapter overrides must not change paths, persistence or hook commands.
const RESERVED_ENGINE_SECURITY_OPTIONS = new Set([
  'dir',
  'out',
  'index-out',
  'save-session',
  'on-download-complete',
  'on-download-error',
  'on-download-start',
  'on-download-pause',
  'on-download-stop',
  'on-bt-download-complete',
])

export function assertSafeExtraEngineOption(
  key: string,
  value: string | string[]
): void {
  const lower = key.toLowerCase()
  if (RESERVED_TASK_PROXY_OPTIONS.has(lower)) {
    throw new TypeError(`Reserved engine proxy option: ${key}`)
  }
  if (RESERVED_ENGINE_SECURITY_OPTIONS.has(lower)) {
    throw new TypeError(`Reserved engine security option: ${key}`)
  }
  if (lower === 'header') {
    const lines = Array.isArray(value) ? value : [value]
    for (const line of lines) {
      assertValidHttpHeaderLine(line)
    }
  } else if (lower === 'referer' || lower === 'user-agent') {
    if (Array.isArray(value) || !isValidHttpHeaderValue(value)) {
      throw new TypeError(`Invalid engine HTTP option value: ${key}`)
    }
  }
}

export function assertSafeOutputFilename(
  saveDir: string,
  filename: string
): void {
  if (!isDownloadFilename(filename)) {
    throw new TypeError('Task output filename must be a single safe filename')
  }
  const resolvedDir = path.resolve(saveDir)
  const resolvedTarget = path.resolve(resolvedDir, filename)
  if (path.dirname(resolvedTarget) !== resolvedDir) {
    throw new TypeError('Task output filename escapes save directory')
  }
}
