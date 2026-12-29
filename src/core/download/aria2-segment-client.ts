import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { admitDownloadSources } from '@core/task/source-admission'
import type { SegmentAria2 } from './segment-downloader'

interface Aria2Event {
  gid: string
}

interface Aria2Rpc {
  addUri(
    uris: string[],
    options: Record<string, string | string[]>
  ): Promise<string>
  // aria2 returns every numeric field as a string (JSON-RPC convention). We
  // only need byte counts and transfer rate, so pass an explicit key filter to keep the
  // response small. Typed structurally (not via Aria2RawStatus) so this file
  // stays free of engine/aria2 internal types.
  tellStatus(
    gid: string,
    keys?: string[]
  ): Promise<{
    completedLength?: string
    totalLength?: string
    downloadSpeed?: string
    errorCode?: string
    errorMessage?: string
  }>
  onDownloadComplete(handler: (event: Aria2Event) => void): void
  onDownloadError(handler: (event: Aria2Event) => void): void
}

interface SegmentResultLifecycle {
  forceRemoveTask(gid: string): Promise<void>
  removeDownloadResult(gid: string): Promise<void>
}

// Also cover stale snapshots and the interval before addUri resolves.
export function isMediaDirectory(root: string, dir: string): boolean {
  if (!dir) return false
  const relative = path.relative(root, path.resolve(dir))
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  )
}

export class Aria2SegmentClient implements SegmentAria2 {
  private readonly rpc: Aria2Rpc
  private readonly resultLifecycle: SegmentResultLifecycle
  private readonly completeCallbacks = new Set<(gid: string) => void>()
  private readonly errorCallbacks = new Set<(gid: string) => void>()
  private readonly retired = new Map<string, number>()
  private readonly active = new Set<string>()
  private readonly submitting = new Map<string, 'complete' | 'error' | null>()

  constructor(rpc: Aria2Rpc, resultLifecycle: SegmentResultLifecycle) {
    this.rpc = rpc
    this.resultLifecycle = resultLifecycle
    rpc.onDownloadComplete(({ gid }) => this.notify(gid, 'complete'))
    rpc.onDownloadError(({ gid }) => this.notify(gid, 'error'))
  }

  private notify(gid: string, kind: 'complete' | 'error') {
    // A cached response can finish before addUri's RPC reply. Defer that
    // notification until the caller has registered the returned GID.
    if (this.submitting.has(gid)) {
      this.submitting.set(gid, kind)
      return
    }
    const handlers =
      kind === 'complete' ? this.completeCallbacks : this.errorCallbacks
    for (const cb of handlers) cb(gid)
  }

  /** Returns true while this gid is still owned by the segment lifecycle. */
  isSegmentGid(gid: string): boolean {
    return this.active.has(gid)
  }

  // Terminal RPC notifications can arrive after durable eviction. Retain
  // only a bounded grace window for poll filtering, never for cancellation.
  skipPolling(gid: string): boolean {
    return this.active.has(gid) || (this.retired.get(gid) ?? 0) > Date.now()
  }

  onComplete(cb: (gid: string) => void, signal?: AbortSignal) {
    this.completeCallbacks.add(cb)
    signal?.addEventListener('abort', () => this.completeCallbacks.delete(cb), {
      once: true,
    })
  }

  onError(cb: (gid: string) => void, signal?: AbortSignal) {
    this.errorCallbacks.add(cb)
    signal?.addEventListener('abort', () => this.errorCallbacks.delete(cb), {
      once: true,
    })
  }

  async failureReason(gid: string): Promise<string | undefined> {
    const status = await this.rpc.tellStatus(gid, ['errorCode', 'errorMessage'])
    const code = status.errorCode
    // Only protocol codes may escape. Raw errors can contain signed URLs.
    const http = /\bstatus=(\d{3})\b/.exec(status.errorMessage ?? '')?.[1]
    if (http) return `HTTP ${http}`
    if (code === '8') return 'Invalid range (aria2 8)'
    return code && /^[1-9]\d{0,2}$/.test(code) ? `aria2 ${code}` : undefined
  }

  async addUri(
    uris: string[],
    opts: {
      dir: string
      out: string
      header?: string[]
      taskProxy?: string
      'max-tries'?: number
      'retry-wait'?: number
    }
  ): Promise<string> {
    uris = admitDownloadSources(uris, 'engine', ['http', 'https']).map(
      (source) => source.requestUrl
    )
    const options: Record<string, string | string[]> = {
      continue: 'false',
      'allow-overwrite': 'false',
      'auto-file-renaming': 'false',
      // Jobs are already scheduled in parallel. Never split an individual
      // chunk into extra range requests or treat a stale part as resumable.
      split: '1',
      'max-connection-per-server': '1',
      dir: opts.dir,
      out: opts.out,
    }
    if (opts.taskProxy) {
      const endpoint = new URL(opts.taskProxy)
      if (
        endpoint.protocol !== 'http:' ||
        endpoint.username ||
        endpoint.password
      )
        throw new Error('Invalid media task proxy')
      for (const scope of ['all', 'http', 'https']) {
        options[`${scope}-proxy`] = endpoint.href
        options[`${scope}-proxy-user`] = ''
        options[`${scope}-proxy-passwd`] = ''
      }
      options['no-proxy'] = ''
    }
    if (opts.header !== undefined) {
      options.header = opts.header
    }
    if (opts['max-tries'] !== undefined) {
      options['max-tries'] = String(opts['max-tries'])
    }
    if (opts['retry-wait'] !== undefined) {
      options['retry-wait'] = String(opts['retry-wait'])
    }
    // Register ownership before aria2 can publish the first notification.
    const requested = randomBytes(8).toString('hex')
    this.active.add(requested)
    this.submitting.set(requested, null)
    try {
      const gid = await this.rpc.addUri(uris, { ...options, gid: requested })
      if (gid !== requested) this.active.delete(requested)
      this.active.add(gid)
      const early = this.submitting.get(gid)
      if (early)
        setImmediate(() => {
          if (this.active.has(gid)) this.notify(gid, early)
        })
      return gid
    } catch (err) {
      this.active.delete(requested)
      throw err
    } finally {
      this.submitting.delete(requested)
    }
  }

  /**
   * In-progress byte counts for a single segment gid. Delegates to
   * aria2.tellStatus, requesting the length and speed fields, and parses the
   * string values to numbers. Returns null on any RPC error, on an unknown
   * gid, or when a field is absent / non-numeric — callers treat null as "no
   * byte info for this gid this tick" and simply skip it.
   */
  async tellStatus(gid: string): Promise<{
    completedLength: number
    totalLength: number
    downloadSpeed?: number
  } | null> {
    try {
      const raw = await this.rpc.tellStatus(gid, [
        'completedLength',
        'totalLength',
        'downloadSpeed',
      ])
      const completedLength = Number(raw.completedLength)
      const totalLength = Number(raw.totalLength)
      if (!Number.isFinite(completedLength) || !Number.isFinite(totalLength)) {
        return null
      }
      const speed = Number(raw.downloadSpeed)
      return {
        completedLength,
        totalLength,
        ...(Number.isFinite(speed) && speed >= 0
          ? { downloadSpeed: speed }
          : {}),
      }
    } catch {
      return null
    }
  }

  async forceRemove(gid: string): Promise<void> {
    // Removing a live task only moves it into aria2's stopped-result store.
    // Purge that result as a second, mandatory step so SQLite persistence
    // cannot restore this ephemeral segment on the next process launch.
    let stopError: unknown
    try {
      await this.resultLifecycle.forceRemoveTask(gid)
    } catch (err) {
      stopError = err
    }

    try {
      await this.removeDownloadResult(gid)
    } catch (purgeError) {
      if (stopError !== undefined) {
        throw new AggregateError(
          [stopError, purgeError],
          `Failed to stop and purge segment ${gid}`
        )
      }
      throw purgeError
    }
  }

  async removeDownloadResult(gid: string): Promise<void> {
    // Keep the gid in the poll-loop skip set until durable deletion succeeds.
    // If deletion fails, startup reconciliation gets another chance without
    // exposing the row as a standalone task in the meantime.
    await this.resultLifecycle.removeDownloadResult(gid)
    if (this.active.delete(gid)) {
      if (this.retired.size >= 2048)
        this.retired.delete(this.retired.keys().next().value as string)
      this.retired.set(gid, Date.now() + 15000)
    }
  }
}
