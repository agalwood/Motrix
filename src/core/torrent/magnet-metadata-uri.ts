/**
 * Rebuild a magnet URI for metadata-only fetch.
 *
 * Native `tr=` lists are often UDP-first. On paths where UDP/DHT is blocked
 * (common with TUN), aria2 walks announce tiers slowly and never reaches a
 * working HTTPS tracker before the app timeout. Keep only HTTP(S) native
 * trackers here; supplemental HTTPS bootstrap is applied separately.
 */
export function magnetUriForMetadataFetch(uri: string): string {
  let parsed: URL
  try {
    parsed = new URL(uri)
  } catch {
    return uri
  }
  if (parsed.protocol !== 'magnet:') return uri

  const httpTrackers = parsed.searchParams
    .getAll('tr')
    .map((value) => value.trim())
    .filter((value) => {
      try {
        const tracker = new URL(value)
        return tracker.protocol === 'http:' || tracker.protocol === 'https:'
      } catch {
        return false
      }
    })

  parsed.searchParams.delete('tr')
  for (const tracker of httpTrackers) {
    parsed.searchParams.append('tr', tracker)
  }
  return parsed.toString()
}

export function isHttpTrackerUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
