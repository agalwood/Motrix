const downloadHosts = new Set([
  'api.github.com',
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
])

/** Transport failure is retryable; it is not evidence of an invalid signature. */
export class ReleaseDownloadUnavailableError extends Error {
  constructor(
    cause?: unknown,
    readonly status?: number,
    readonly responseUrl?: string
  ) {
    super('Release download unavailable', { cause })
  }
}

export async function downloadGithubReleaseAsset(
  url: string,
  limit: number,
  fetcher: typeof fetch,
  signal: AbortSignal,
  onProgress?: (received: number, total: number) => void
) {
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const location = new URL(url)
    if (
      location.protocol !== 'https:' ||
      location.port ||
      location.username ||
      location.password ||
      !downloadHosts.has(location.hostname)
    ) {
      throw new Error('Untrusted Release download location')
    }
    let response: Response
    try {
      response = await fetcher(url, {
        signal,
        redirect: 'manual',
        credentials: 'omit',
      })
    } catch (error) {
      throw new ReleaseDownloadUnavailableError(error)
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!next) throw new Error('Missing download redirect')
      url = new URL(next, url).href
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new ReleaseDownloadUnavailableError(
        undefined,
        response.status,
        location.origin + location.pathname
      )
    }
    if (
      !response.body ||
      Number(response.headers.get('content-length')) > limit
    ) {
      await response.body?.cancel().catch(() => {})
      throw new Error('Release download failed or exceeds limits')
    }
    const chunks: Uint8Array[] = []
    let size = 0
    let lastEmit = 0
    const header = response.headers.get('content-length')
    const total = header && /^\d+$/.test(header) ? Number(header) : 0
    const reader = response.body.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read().catch((error) => {
          throw new ReleaseDownloadUnavailableError(error)
        })
        if (done) break
        size += value.length
        if (size > limit) throw new Error('Release download exceeds limits')
        chunks.push(value)
        if (Date.now() - lastEmit >= 250) {
          lastEmit = Date.now()
          onProgress?.(size, total)
        }
      }
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* Preserve the primary failure. */
      }
    }
    onProgress?.(size, total || size)
    return Buffer.concat(chunks, size)
  }
  throw new Error('Too many release redirects')
}
