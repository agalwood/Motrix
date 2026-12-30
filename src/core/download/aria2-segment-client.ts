import { admitDownloadSources } from '@core/task/source-admission'
import {
  ENGINE_PERFORMANCE_PROFILES,
  type EnginePerformanceProfile,
} from '@shared/constants/engine-performance-profiles'
import type { SegmentAria2 } from './segment-downloader'

// Limit speculative splits on a standalone stream. Playlist segments
// already run concurrently in SegmentDownloader.
const MAX_AUTO_SPLITS = 4
const MIB = 1024 * 1024
const MAX_SMALL_STREAM_BYTES =
  MAX_AUTO_SPLITS * ENGINE_PERFORMANCE_PROFILES.auto.minSplitSize
const SINGLE_CONNECTION = { split: '1', 'max-connection-per-server': '1' }

interface Aria2Event {
  gid: string
}

interface Aria2Rpc {
  addUri(
    uris: string[],
    options: Record<string, string | string[]>
  ): Promise<string>
  // aria2 returns transfer counters as strings. Request just those fields.
  tellStatus(
    gid: string,
    keys?: string[]
  ): Promise<{
    completedLength?: string
    totalLength?: string
    connections?: string
    downloadSpeed?: string
  }>
  getGlobalOption?(): Promise<Record<string, string>>
  onDownloadComplete(handler: (event: Aria2Event) => void): void
  onDownloadError(handler: (event: Aria2Event) => void): void
}

interface SegmentResultLifecycle {
  forceRemoveTask(gid: string): Promise<void>
  removeDownloadResult(gid: string): Promise<void>
  getCheckpointStatus?(outputPath: string): Promise<'present' | 'absent' | null>
}

export class Aria2SegmentClient implements SegmentAria2 {
  private readonly rpc: Aria2Rpc
  private readonly resultLifecycle: SegmentResultLifecycle
  private readonly completeCallbacks: Array<(gid: string) => void> = []
  private readonly errorCallbacks: Array<(gid: string) => void> = []
  // Only the GID using extra splits owns a reservation. The reservation
  // exists before addUri resolves so parallel audio/video cannot both claim it.
  private readonly active = new Map<string, string | undefined>()
  private readonly splitOrigins = new Set<string>()
  private readonly getPerformanceProfile: () => EnginePerformanceProfile

  constructor(
    rpc: Aria2Rpc,
    resultLifecycle: SegmentResultLifecycle,
    // Without a profile the split size is never lowered.
    getPerformanceProfile: () => EnginePerformanceProfile = () => 'custom'
  ) {
    this.getPerformanceProfile = getPerformanceProfile
    this.rpc = rpc
    this.resultLifecycle = resultLifecycle
    rpc.onDownloadComplete((event) => {
      this.releaseOrigin(event.gid)
      for (const cb of this.completeCallbacks) {
        cb(event.gid)
      }
    })
    rpc.onDownloadError((event) => {
      this.releaseOrigin(event.gid)
      for (const cb of this.errorCallbacks) {
        cb(event.gid)
      }
    })
  }

  /** Returns true while this gid is still owned by the segment lifecycle. */
  isSegmentGid(gid: string): boolean {
    return this.active.has(gid)
  }

  onComplete(cb: (gid: string) => void): void {
    this.completeCallbacks.push(cb)
  }

  onError(cb: (gid: string) => void): void {
    this.errorCallbacks.push(cb)
  }

  async addUri(
    uris: string[],
    opts: Parameters<SegmentAria2['addUri']>[1]
  ): Promise<string> {
    uris = admitDownloadSources(uris, 'engine', ['http', 'https']).map(
      (source) => source.requestUrl
    )
    const options: Record<string, string | string[]> = {
      continue: 'false',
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
    opts.signal?.throwIfAborted()
    const fixedRange = opts.header?.some((line) => /^range:/i.test(line))
    const auto = this.getPerformanceProfile() === 'auto'
    const size = opts.streamBytes
    let reservation: string | undefined
    try {
      if (fixedRange || (auto && !opts.wholeStream)) {
        // The caller's Range is repeated on every subrequest. Playlist
        // fragments already have their own concurrency policy.
        Object.assign(options, SINGLE_CONNECTION)
      } else if (opts.connections !== undefined) {
        options.split = String(opts.connections)
        options['max-connection-per-server'] = String(opts.connections)
      } else if (
        auto &&
        uris.length === 1 &&
        size !== undefined &&
        Number.isSafeInteger(size) &&
        size >= 2 * MIB &&
        size <= MAX_SMALL_STREAM_BYTES
      ) {
        const origin = new URL(uris[0]).origin
        if (this.splitOrigins.has(origin)) {
          Object.assign(options, SINGLE_CONNECTION)
        } else {
          this.splitOrigins.add(origin)
          reservation = origin
          const splits = await this.autoSplits(opts.signal)
          opts.signal?.throwIfAborted()
          if (splits && this.getPerformanceProfile() === 'auto') {
            options.split = String(splits)
            options['min-split-size'] = '1M'
          } else {
            this.splitOrigins.delete(origin)
            reservation = undefined
          }
        }
      }
      const gid = await this.rpc.addUri(uris, options)
      this.active.set(gid, reservation)
      return gid
    } catch (error) {
      if (reservation) this.splitOrigins.delete(reservation)
      throw error
    }
  }

  private releaseOrigin(gid: string): void {
    const origin = this.active.get(gid)
    if (origin) {
      this.splitOrigins.delete(origin)
      // Keep filtering the GID until its durable entry is gone. A late
      // purge must not release the reservation of a newer stream.
      this.active.set(gid, undefined)
    }
  }

  private async autoSplits(signal?: AbortSignal): Promise<number | undefined> {
    if (!this.rpc.getGlobalOption) return
    // Tuning is optional. Do not hold up cancellation or wait for the full
    // RPC timeout if the engine is busy.
    const stop = Promise.withResolvers<undefined>()
    const skip = () => stop.resolve(undefined)
    const timer = setTimeout(skip, 1_000)
    signal?.addEventListener('abort', skip, { once: true })
    let running: Record<string, string> | undefined
    try {
      running = await Promise.race([this.rpc.getGlobalOption(), stop.promise])
    } catch {
      return
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', skip)
    }
    if (!running) return
    const min = Number(running['min-split-size'])
    if (
      !Number.isSafeInteger(min) ||
      min <= MIB ||
      min > ENGINE_PERFORMANCE_PROFILES.auto.minSplitSize
    )
      return
    const split = Number(running.split)
    const perServer = Number(running['max-connection-per-server'])
    if (!Number.isSafeInteger(split) || !Number.isSafeInteger(perServer)) return
    const limit = Math.min(MAX_AUTO_SPLITS, split, perServer)
    return limit > 1 ? limit : undefined
  }

  // RPC and length failures invalidate the sample. Speed and connection
  // count are independent optional metrics.
  async tellStatus(gid: string): Promise<{
    completedLength: number
    totalLength: number
    connections?: number
    downloadSpeed?: number
  } | null> {
    try {
      const raw = await this.rpc.tellStatus(gid, [
        'completedLength',
        'totalLength',
        'connections',
        'downloadSpeed',
      ])
      const completedLength = Number(raw.completedLength)
      const totalLength = Number(raw.totalLength)
      if (!Number.isFinite(completedLength) || !Number.isFinite(totalLength)) {
        return null
      }
      const connections =
        typeof raw.connections === 'string' && /^\d+$/.test(raw.connections)
          ? Number(raw.connections)
          : Number.NaN
      const speed = Number(raw.downloadSpeed)
      return {
        completedLength,
        totalLength,
        ...(Number.isSafeInteger(connections) ? { connections } : {}),
        ...(Number.isFinite(speed) && speed >= 0
          ? { downloadSpeed: speed }
          : {}),
      }
    } catch {
      return null
    }
  }

  /** Whether the engine holds saved progress for this output file (null = cannot tell). */
  async getCheckpointStatus(
    outputPath: string
  ): Promise<'present' | 'absent' | null> {
    return (
      (await this.resultLifecycle.getCheckpointStatus?.(outputPath)) ?? null
    )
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
    this.releaseOrigin(gid)
    this.active.delete(gid)
  }
}
