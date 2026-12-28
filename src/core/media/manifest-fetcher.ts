import { cancelResponseBody, fetchSource } from './fetch-source'

const DEFAULT_MAX = 5 * 1024 * 1024

interface ManifestOptions {
  headers?: Record<string, string>
  fetchImpl?: typeof fetch
  maxBytes?: number
  signal?: AbortSignal
}

export async function fetchManifest(
  url: string,
  opts: ManifestOptions = {}
): Promise<string> {
  return (await fetchManifestDocument(url, opts)).text
}

export async function fetchManifestDocument(
  url: string,
  opts: ManifestOptions = {}
) {
  const res = await fetchSource(url, opts)
  if (!res.ok) {
    await cancelResponseBody(res)
    throw new Error(`manifest fetch failed: HTTP ${res.status}`)
  }
  const max = opts.maxBytes ?? DEFAULT_MAX
  const reader = res.body?.getReader()
  const base = res.url || url
  if (!reader) return { url: base, text: '' }
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) throw new Error('manifest too large')
      text += decoder.decode(value, { stream: true })
    }
    return { url: base, text: text + decoder.decode() }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
