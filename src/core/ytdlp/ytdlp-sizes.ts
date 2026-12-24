import type { ClientRequest } from 'node:http'
import https from 'node:https'
import { type Choice, isDirectStream, type YtdlpFormat } from './ytdlp-choices'

const SIZE_TIMEOUT_MS = 5000
const MAX_HOPS = 2

// Asks YouTube's server for the real size of one stream (a 1-byte range request).
// Only https googlevideo.com addresses are contacted.
function streamSize(f: YtdlpFormat): Promise<number | undefined> {
  return new Promise((resolve) => {
    let finished = false
    let hops = 0
    let req: ClientRequest | undefined
    const done = (value: number | undefined) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      req?.destroy()
      done(undefined)
    }, SIZE_TIMEOUT_MS)

    const go = (target: string) => {
      if (finished) return
      let u: URL
      try {
        u = new URL(target)
      } catch {
        return done(undefined)
      }
      if (
        u.protocol !== 'https:' ||
        !/(^|\.)googlevideo\.com$/i.test(u.hostname)
      )
        return done(undefined)
      const headers = {
        'User-Agent': f.http_headers?.['User-Agent'] ?? 'Mozilla/5.0',
        Range: 'bytes=0-0',
      }
      req = https.request(u, { method: 'GET', headers }, (res) => {
        const location = res.headers.location
        const range = /\/(\d+)\s*$/.exec(
          String(res.headers['content-range'] ?? '')
        )
        const length =
          res.statusCode === 200
            ? Number(res.headers['content-length'])
            : Number.NaN
        const status = res.statusCode ?? 0
        res.destroy()
        if (status >= 300 && status < 400 && location && hops++ < MAX_HOPS) {
          let next: string
          try {
            next = new URL(location, u).href
          } catch {
            return done(undefined)
          }
          return go(next)
        }
        const total = range ? Number(range[1]) : length
        done(Number.isFinite(total) && total > 1e5 ? total : undefined)
      })
      req.on('error', () => done(undefined))
      req.end()
    }
    go(f.url ?? '')
  })
}

/** Replaces estimated sizes with exact ones where every stream size is known. */
export async function refineSizes(choices: Choice[]): Promise<Choice[]> {
  const missing = new Map<string, YtdlpFormat>()
  for (const choice of choices) {
    for (const f of choice.streams ?? []) {
      if (
        f.filesize == null &&
        f.url &&
        f.format_id &&
        isDirectStream(f) &&
        !missing.has(f.format_id)
      )
        missing.set(f.format_id, f)
    }
  }
  const sizes = new Map<string, number>()
  await Promise.all(
    [...missing.values()].map(async (f) => {
      const n = await streamSize(f)
      if (n && f.format_id) sizes.set(f.format_id, n)
    })
  )
  return choices.map((choice) => {
    if (!choice.streams?.length) return choice
    let total = 0
    for (const f of choice.streams) {
      const n = f.filesize ?? (f.format_id ? sizes.get(f.format_id) : undefined)
      if (!n) return choice
      total += n
    }
    return { ...choice, row: { ...choice.row, size: total, sizeExact: true } }
  })
}
