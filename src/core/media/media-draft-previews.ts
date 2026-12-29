import { lookup } from 'node:dns'
import type { LookupFunction } from 'node:net'
import { BlockList, isIP } from 'node:net'
import { ProxyDispatchers } from '@core/proxy/proxy-dispatchers'
import { classifyMediaUrl } from '@shared/lib/media-url'
import {
  type MediaCatalog,
  type MediaInspectionFailure,
  mediaPreviewActionSchema,
} from '@shared/schemas/media-selection'
import { Agent, fetch } from 'undici'
import type { ShellYtdlpResolver } from './ytdlp/host-resolver'
import { MediaInspectionError } from './ytdlp/page-options'
import {
  canonicalPublicMediaUrl,
  isYtdlpAbort,
  YtdlpExecutionError,
} from './ytdlp/ytdlp-execution'

export function previewFailure(error: unknown): MediaInspectionFailure {
  if (error instanceof MediaInspectionError) return error.failure
  if (error instanceof YtdlpExecutionError) {
    if (error.reason === 'timeout') return 'timeout'
    if (error.reason === 'spawn-failed') return 'missing'
  }
  return 'failed'
}

const maxBytes = 256 * 1024
const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(address, prefix)
// DNS-based network tunnels use RFC 2544 addresses as synthetic routes.
const tunnelRoutes = new BlockList()
tunnelRoutes.addSubnet('198.18.0.0', 15)
const publicV6 = new BlockList()
publicV6.addSubnet('2000::', 3, 'ipv6')
function publicAddress(address: string) {
  return isIP(address) === 4
    ? !blocked.check(address, 'ipv4')
    : publicV6.check(address, 'ipv6')
}
const publicLookup: LookupFunction = (host, options, callback) => {
  lookup(host, { ...options, all: true }, (error, records) => {
    if (error) return callback(error, '', 0)
    if (
      !records.length ||
      records.some(
        (r) =>
          !publicAddress(r.address) &&
          !(r.family === 4 && tunnelRoutes.check(r.address, 'ipv4'))
      )
    )
      return callback(new Error('Unavailable image host'), '', 0)
    if (options.all) callback(null, records)
    else callback(null, records[0].address, records[0].family)
  })
}

async function fetchCover(
  source: URL,
  proxy: string | undefined,
  signal: AbortSignal
) {
  if (
    source.protocol !== 'https:' ||
    source.username ||
    source.password ||
    (source.port && source.port !== '443')
  )
    return null
  const host = source.hostname.replace(/^\[|\]$/g, '')
  if (
    isIP(host)
      ? !publicAddress(host)
      : !host.includes('.') ||
        /(?:^|\.)(?:localhost|local|internal)\.?$/i.test(host)
  )
    return null
  const routes = new ProxyDispatchers()
  const direct = new Agent({ connect: { lookup: publicLookup } })
  try {
    const res = await fetch(source, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      redirect: 'error',
      credentials: 'omit',
      dispatcher: proxy ? routes.forProxy(new URL(proxy), source) : direct,
    })
    if (
      !res.ok ||
      !res.body ||
      Number(res.headers.get('content-length')) > maxBytes
    )
      return null
    const parts: Uint8Array[] = []
    let size = 0
    for await (const part of res.body) {
      size += part.length
      if (size > maxBytes) return null
      parts.push(part)
    }
    const data = Buffer.concat(parts)
    let mime: string
    if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) mime = 'jpeg'
    else if (
      data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      mime = 'png'
    else if (
      data.toString('ascii', 0, 4) === 'RIFF' &&
      data.toString('ascii', 8, 12) === 'WEBP'
    )
      mime = 'webp'
    else return null
    return `data:image/${mime};base64,${data.toString('base64')}`
  } finally {
    await Promise.all([routes.destroy(), direct.destroy()])
  }
}

interface Preview {
  url: string
  taskProxy?: string
  controller: AbortController
  catalog?: MediaCatalog
  image?: { url: URL; proxy?: string }
  cover?: Promise<string | null>
  expires: number
  expiryTimer: ReturnType<typeof setTimeout>
}

/** Process-local metadata. A preview owns no download directory, task graph or deadline. */
export class MediaDraftPreviews {
  private readonly entries = new Map<string, Preview>()
  private readonly cancelled = new Map<string, number>()
  private readonly operations = new Set<Promise<unknown>>()
  constructor(private readonly tool: Pick<ShellYtdlpResolver, 'inspect'>) {}
  private remove(key: string) {
    const entry = this.entries.get(key)
    if (entry) {
      clearTimeout(entry.expiryTimer)
      entry.controller.abort()
    }
    this.entries.delete(key)
  }
  private track<T>(job: Promise<T>) {
    this.operations.add(job)
    return job.finally(() => this.operations.delete(job))
  }
  async handle(
    raw: unknown,
    owner: string,
    enabled: boolean,
    validateRoute?: (proxy: string | undefined) => void,
    autoDetect = true
  ) {
    const input = mediaPreviewActionSchema.parse(raw)
    if (input.action === 'reopen') throw new Error('Expected a draft preview')
    const key = JSON.stringify([owner, input.id])
    for (const [id, row] of this.entries)
      if (row.expires <= Date.now()) this.remove(id)
    for (const [id, expires] of this.cancelled)
      if (expires <= Date.now()) this.cancelled.delete(id)
    if (input.action === 'cancel') {
      // Separate HTTP requests can arrive in reverse order when the user edits quickly.
      if (!this.entries.has(key)) {
        if (this.cancelled.size >= 256)
          this.cancelled.delete(this.cancelled.keys().next().value as string)
        this.cancelled.set(key, Date.now() + 60_000)
      }
      this.remove(key)
      return null
    }
    if (this.cancelled.has(key)) throw new Error('Preview cancelled')
    if (
      !enabled ||
      (input.action === 'inspect' && !autoDetect && !input.explicit)
    ) {
      if (input.action === 'inspect' && input.includeFormats)
        return { failure: 'disabled' }
      throw new Error('Media extraction disabled')
    }
    if (input.action === 'cover') {
      const row = this.entries.get(key)
      if (!row?.catalog || !row.image) return null
      validateRoute?.(row.taskProxy)
      row.cover ??= this.track(
        fetchCover(row.image.url, row.image.proxy, row.controller.signal).catch(
          () => null
        )
      )
      const cover = await row.cover
      if (cover && !row.controller.signal.aborted) row.catalog.cover = cover
      return cover
    }
    if (input.action !== 'inspect') return null
    try {
      validateRoute?.(input.proxy)
    } catch (error) {
      if (input.includeFormats) return { failure: 'proxy' }
      throw error
    }
    const url = canonicalPublicMediaUrl(input.url)
    const kind = url && classifyMediaUrl(url)
    if (
      !url ||
      (kind !== 'video-page' && !(input.explicit && kind === 'unknown'))
    )
      throw new Error('Invalid media page')
    if (this.entries.has(key) || this.operations.size >= 8)
      throw new Error('Preview busy')
    if (this.entries.size >= 96)
      this.remove(this.entries.keys().next().value as string)
    const row: Preview = {
      url,
      taskProxy: input.proxy,
      controller: new AbortController(),
      expires: Date.now() + 15 * 60_000,
      expiryTimer: setTimeout(() => this.remove(key), 15 * 60_000).unref(),
    }
    this.entries.set(key, row)
    try {
      row.catalog = await this.track(
        this.tool.inspect(
          url,
          input.proxy,
          row.controller.signal,
          (value, proxy) => {
            const image = URL.parse(value)
            if (image) row.image = { url: image, proxy }
          }
        )
      )
      row.controller.signal.throwIfAborted()
      return row.catalog
    } catch (error) {
      if (this.entries.get(key) === row) this.remove(key)
      if (input.includeFormats && !isYtdlpAbort(error))
        return { failure: previewFailure(error) }
      throw error
    }
  }
  catalog(owner: string, id: string | undefined, url: string, proxy?: string) {
    if (!id) return undefined
    const row = this.entries.get(JSON.stringify([owner, id]))
    return row &&
      row.url === canonicalPublicMediaUrl(url) &&
      row.taskProxy === proxy &&
      row.expires > Date.now()
      ? row.catalog && { ...row.catalog }
      : undefined
  }
  async stop() {
    for (const key of this.entries.keys()) this.remove(key)
    this.cancelled.clear()
    await Promise.allSettled(this.operations)
  }
}
