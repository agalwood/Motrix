import { setTimeout as delay } from 'node:timers/promises'
import { AppError, ErrorCode } from '@shared/errors'
import type { BtTransferSettings } from '@shared/schemas/bt-transfer-policy'
import {
  type DiscoveryEdit,
  magnetResolutionSchema,
  trackerReportSchema,
} from '@shared/schemas/magnet-resolution'
import { taskSchedulingSchema } from '@shared/schemas/task-scheduling'
import { torrentManifestResponseSchema } from '@shared/schemas/torrent-manifest'
import { z } from 'zod'
import { Aria2RpcClient } from '../aria2/aria2-rpc-client'
import type { JsonRpcProtocol } from '../aria2/json-rpc-protocol'
import type { WebSocketTransport } from '../aria2/web-socket-transport'
import type { BtStorageBinding, HttpOutput } from '../engine-adapter'
import { parseTaijiCapabilities } from './taiji-capabilities'

const versionSchema = z.object({
  version: z.string().regex(/^taiji\/\d+\.\d+\.\d+(?:[-+].*)?$/),
  enabledFeatures: z.array(z.string()),
})

const gidSchema = z.string().regex(/^[0-9a-f]{16}$/)
const startupPage = z.object({
  sessionId: z.string().regex(/^[0-9a-f]{32}$/),
  holdEnabled: z.boolean(),
  tasks: z.array(z.object({ gid: gidSchema, resume: z.boolean() })).max(256),
  nextAfter: gidSchema.nullable(),
})

// taiji.getMediaPreview: what of an HLS task is playable while it
// downloads. Null keys are absent values (a path only with `ready`,
// the product's path only with `finished`).
const mediaPreviewSchema = z.object({
  status: z.enum(['ready', 'pending', 'unsupported', 'finished']),
  reason: z.string().nullable(),
  playlist: z.string().nullable(),
  complete: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  totalDurationMs: z.number().int().nonnegative(),
  outputPath: z.string().nullable(),
  tracks: z.array(
    z.object({
      label: z.string(),
      kind: z.enum(['video', 'audio', 'subtitle']),
      segmentsListed: z.number().int().nonnegative(),
      segmentsDelivered: z.number().int().nonnegative(),
      segmentsTotal: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
    })
  ),
})

export type MediaPreview = z.infer<typeof mediaPreviewSchema>

// taiji.probeMedia: the opaque token the task add can present, how
// long the engine honors it, and the format tree it was built from.
const mediaProbeSchema = z.object({
  token: z.string().min(1),
  expiresIn: z.number().int().nonnegative(),
  url: z.string(),
  kind: z.string(),
  formats: z.array(z.record(z.string(), z.unknown())),
})

export type MediaProbe = z.infer<typeof mediaProbeSchema>

// taiji.addMedia options: the addUri request keys (header is an array
// of `Name: value` lines, serialized on the wire like addUri's) plus
// the structured cookie pass, which the engine validates itself.
export type TaijiMediaOptions = Record<string, string | readonly unknown[]>

// These belong to the Motrix aria2 fork, not the shared RPC contract.
// Reject locally, including in batches, instead of interpreting absence as
// success or sending recovery operations to a different persistence model.
const FORK_ONLY_METHODS = new Set([
  'getDownloadResultCount',
  'searchDownloadResult',
  'exportSession',
  'requeueDownloadResult',
  'getCheckpointStatus',
  'getHttpRetryStatusV1',
  'retryHttpDownloadV1',
  'inspectLegacyCheckpointV1',
  'addLegacyTorrentV1',
  'importLegacyCheckpointV1',
  'reconcileLegacyCheckpointV1',
])

/** Native taiji RPC; never enables the daemon's aria2 compatibility mode. */
export class TaijiRpcClient extends Aria2RpcClient {
  async getSchedulerPolicy(
    gid: string
  ): Promise<BtTransferSettings['scheduler']> {
    const { policy } = z
      .object({ policy: z.enum(['rarest_first', 'sequential', 'streaming']) })
      .parse(await this.call('taiji.getSchedulerPolicy', [gid]))
    return policy === 'rarest_first' ? 'rarest' : policy
  }

  async setSchedulerPolicy(
    gid: string,
    policy: 'rarest' | 'sequential'
  ): Promise<void> {
    z.literal('OK').parse(
      await this.call('taiji.setSchedulerPolicy', [
        gid,
        policy === 'rarest' ? 'rarest_first' : policy,
      ])
    )
  }

  async getDiskTier(
    gid: string
  ): Promise<Pick<BtTransferSettings, 'diskTier' | 'canResetDisk'>> {
    const { tier, automatic } = z
      .object({
        tier: z.enum(['throughput', 'ssd-protect', 'hdd-sequential']),
        automatic: z.boolean().optional(),
      })
      .parse(await this.call('taiji.getDiskTier', [gid]))
    return {
      diskTier: automatic
        ? 'auto'
        : tier === 'ssd-protect'
          ? 'ssd'
          : tier === 'hdd-sequential'
            ? 'hdd'
            : 'throughput',
      canResetDisk: automatic !== undefined,
    }
  }

  async setDiskTier(
    gid: string,
    diskTier: BtTransferSettings['diskTier']
  ): Promise<void> {
    const tier =
      diskTier === 'ssd'
        ? 'ssd-protect'
        : diskTier === 'hdd'
          ? 'hdd-sequential'
          : diskTier
    z.literal('OK').parse(await this.call('taiji.setDiskTier', [gid, tier]))
  }

  async setFilePriority(
    gid: string,
    pairs: { index: number; priority: number }[]
  ): Promise<void> {
    try {
      z.literal('OK').parse(
        await this.call('taiji.setFilePriority', [gid, pairs])
      )
    } finally {
      this.invalidateTaskMetadata(gid)
    }
  }

  async getNativeCapabilities() {
    return parseTaijiCapabilities(await this.call('taiji.getCapabilities', []))
  }

  async listStartupTasks(after?: string) {
    return startupPage.parse(
      await this.call('taiji.listStartupTasks', after ? [after] : [])
    )
  }

  async releaseStartupTasks(sessionId: string, gids: string[]): Promise<void> {
    z.literal('OK').parse(
      await this.call('taiji.releaseStartupTasks', [sessionId, gids])
    )
  }

  async discardStartupTask(sessionId: string, gid: string): Promise<void> {
    z.literal('OK').parse(
      await this.call('taiji.discardStartupTask', [sessionId, gid])
    )
  }

  async replaceUris(
    gid: string,
    previous: readonly string[],
    next: readonly string[]
  ): Promise<void> {
    // A successful pause may still be draining the HTTP driver. The
    // optimistic UI reports paused immediately, but editing the mirror
    // before the native confirmation can persist a running row on restart.
    const pause = this.pauseState.getPendingPause(gid)
    while (pause && pause.confirmedBy === undefined) {
      await this.tellStatus(gid, ['status'])
      if (pause.confirmedBy === undefined) await delay(50)
      if (this.pauseState.getPendingPause(gid) !== pause)
        throw new AppError(
          ErrorCode.EngineProtocolError,
          'task.sources.changed'
        )
    }

    try {
      const counts = z
        .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
        .parse(await this.call('taiji.changeUri', [gid, 1, previous, next, 0]))
      if (counts[0] !== previous.length || counts[1] !== next.length)
        throw new AppError(
          ErrorCode.EngineProtocolError,
          'task.sources.changed'
        )
    } finally {
      // A lost reply can still mean the source edit was applied.
      this.invalidateTaskMetadata(gid)
    }
  }

  invalidateFiles(gid: string): void {
    this.invalidateTaskMetadata(gid)
  }

  /** The native method bypasses the optimistic pause overlay used by UI polls. */
  storageState(gid: string) {
    return this.call<Awaited<ReturnType<this['tellStatus']>>>(
      'taiji.tellStatus',
      [gid, ['gid', 'status', 'infoHash', 'dir', 'scheduling']]
    )
  }

  async bindStorage(
    gid: string,
    binding: BtStorageBinding,
    preflight: boolean
  ) {
    try {
      z.literal('OK').parse(
        await this.call('taiji.moveStorage', [gid, { ...binding, preflight }])
      )
    } finally {
      this.invalidateTaskMetadata(gid)
    }
  }

  async renameFile(
    gid: string,
    oldPath: string,
    newPath: string
  ): Promise<void> {
    z.literal('OK').parse(
      await this.call('taiji.renameFile', [gid, oldPath, newPath])
    )
    this.invalidateTaskMetadata(gid)
  }

  async addTrackers(gid: string, urls: readonly string[]) {
    return z
      .object({ added: z.number().int().nonnegative(), removed: z.literal(0) })
      .parse(await this.call('taiji.addTracker', [gid, urls]))
  }

  async removeTrackers(gid: string, urls: readonly string[]) {
    return z
      .object({ removed: z.number().int().nonnegative(), added: z.literal(0) })
      .parse(await this.call('taiji.removeTracker', [gid, urls]))
  }

  constructor(
    transport: WebSocketTransport,
    protocol: JsonRpcProtocol,
    secret: string
  ) {
    super(transport, protocol, secret, 'taiji')
  }

  protected override wireMethod(method: string): string {
    const name = method.replace(/^(?:aria2|taiji)\./, '')
    if (FORK_ONLY_METHODS.has(name)) {
      throw new AppError(
        ErrorCode.EngineFeatureUnavailable,
        `taiji does not implement the legacy engine method ${name}`
      )
    }
    return super.wireMethod(method)
  }

  protected override wireParams(method: string, params: unknown[]): unknown[] {
    const name = method.replace(/^(?:aria2|taiji)\./, '')
    // The media entry points take their options at index 1 like
    // addUri, and serialize them the same way.
    const optionIndex =
      name === 'changeGlobalOption'
        ? 0
        : name === 'addUri' ||
            name === 'changeOption' ||
            name === 'addMedia' ||
            name === 'probeMedia'
          ? 1
          : name === 'addTorrent' || name === 'addUriWithCookies'
            ? 2
            : -1
    if (optionIndex < 0) return params
    const input = params[optionIndex]
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return params
    const options = { ...input } as Record<string, unknown>
    for (const [key, value] of Object.entries(options)) {
      if (!Array.isArray(value)) continue
      // The structured cookies of a media task stay an array.
      if (name === 'addMedia' && key === 'cookies') continue
      if (
        key !== 'header' ||
        !value.every((line) => typeof line === 'string' && !/[\r\n]/.test(line))
      )
        throw new TypeError('Unsupported native taiji option array')
      options[key] = value.join('\n')
    }

    if (name === 'addUri' && Array.isArray(params[0])) {
      const uris = params[0] as unknown[]
      if (uris.some((uri) => typeof uri === 'string' && /^magnet:/i.test(uri)))
        options['bt-save-metadata'] ??= 'true'
      else if (options['bt-metadata-only'] === 'true') {
        options['follow-torrent'] = 'false'
        options.out ??=
          typeof options.gid === 'string' && /^[a-f0-9]{16}$/i.test(options.gid)
            ? `${options.gid}.torrent`
            : 'metadata.torrent'
      }
    }
    const endpoint = options['all-proxy']
    if (
      typeof endpoint === 'string' &&
      endpoint &&
      ('all-proxy-user' in options || 'all-proxy-passwd' in options)
    ) {
      try {
        const proxy = new URL(endpoint)
        if (typeof options['all-proxy-user'] === 'string')
          proxy.username = options['all-proxy-user']
        if (typeof options['all-proxy-passwd'] === 'string')
          proxy.password = options['all-proxy-passwd']
        options['all-proxy'] = proxy.toString()
      } catch {
        throw new TypeError('Invalid taiji proxy configuration')
      }
    }
    delete options['all-proxy-user']
    delete options['all-proxy-passwd']
    const result = [...params]
    result[optionIndex] = options
    return result
  }

  protected override reconcileResult(
    method: string,
    params: unknown[],
    result: unknown,
    sequence: number
  ): unknown {
    if (
      method === 'taiji.confirmTorrentSelection' &&
      typeof params[0] === 'string' &&
      result === params[0]
    ) {
      this.invalidateTaskMetadata(params[0])
      // Confirmation also starts the task. Clear an earlier accepted pause
      // without sending another command or changing the native wire method.
      return super.reconcileResult('aria2.unpause', params, result, sequence)
    }
    return super.reconcileResult(method, params, result, sequence)
  }

  protected override wireResult(method: string, result: unknown): unknown {
    const name = method.replace(/^(?:aria2|taiji)\./, '')
    const normalizeStatus = (value: unknown): unknown => {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return value
      let row = value as Record<string, unknown>
      if ('scheduling' in row) {
        const parsed = taskSchedulingSchema.safeParse(row.scheduling)
        const terminal = ['complete', 'error', 'removed'].includes(
          String(row.status)
        )
        const scheduling = parsed.success && !terminal ? parsed.data : undefined
        row = { ...row, scheduling }
        if (scheduling && 'status' in row) {
          if (scheduling.paused) row.status = 'paused'
          // The payload of a parked seed is complete. Preserve the
          // seeding lifecycle while exposing its queue separately.
          else if (scheduling.waiting && scheduling.pool !== 'seed')
            row.status = 'waiting'
          else if (
            scheduling.pool === 'seed' &&
            scheduling.waiting &&
            row.status === 'seeding' &&
            'completedLength' in row &&
            'totalLength' in row
          )
            row.completedLength = row.totalLength
          // The compatibility completedLength during a check counts bytes
          // scanned, including bad pieces. It cannot replace payload progress.
          if (scheduling.pool === 'check' && 'completedLength' in row)
            row.completedLength = '0'
        }
      }
      // The shared polling model represents active seeds with a seeder flag.
      // Native taiji separates seed/check scheduling pools in its wire status.
      if (row.status === 'seeding')
        return { ...row, status: 'active', seeder: 'true' }
      if (row.status === 'checking') return { ...row, status: 'waiting' }
      return row
    }
    if (name === 'tellStatus') return normalizeStatus(result)
    if (
      ['tellActive', 'tellWaiting', 'tellStopped'].includes(name) &&
      Array.isArray(result)
    ) {
      return result.map(normalizeStatus)
    }
    return result
  }

  prepareBitTorrent(): Promise<'OK'> {
    return this.call('taiji.prepareBitTorrent', [])
  }

  override async getVersion() {
    const result = versionSchema.safeParse(await super.getVersion())
    if (!result.success) {
      throw new AppError(
        ErrorCode.EngineProtocolError,
        'The download engine did not identify itself as taiji'
      )
    }
    return result.data
  }

  notifyNetworkChange(): Promise<'OK'> {
    return this.call('taiji.notifyNetworkChange', [])
  }

  override onDownloadComplete(
    handler: (event: { gid: string }) => void
  ): () => void {
    const complete = super.onDownloadComplete(handler)
    const ready = this.addHandler('aria2.onHttpOutputReady', handler)
    return () => {
      complete()
      ready()
    }
  }

  onTorrentMetadataReady(
    handler: (event: { gid: string }) => void
  ): () => void {
    return this.addHandler('aria2.onTorrentMetadataReady', handler)
  }

  async getTrackerReports(gid: string) {
    const rows = z
      .array(
        z.object({
          servers: z.array(
            trackerReportSchema.omit({ url: true }).extend({ uri: z.string() })
          ),
        })
      )
      .parse(await this.call('taiji.getServers', [gid]))
    return rows.flatMap((row) =>
      row.servers.map(({ uri, status }) => ({ url: uri, status }))
    )
  }

  async setMagnetTrackers(input: DiscoveryEdit): Promise<void> {
    z.literal('OK').parse(
      await this.call('taiji.setMagnetTrackers', [
        input.engineGid,
        input.attemptId,
        input.trackerRevision,
        input.trackers,
      ])
    )
  }

  async getMagnetResolution(gid: string) {
    return magnetResolutionSchema.parse(
      await this.call('taiji.getMagnetResolution', [gid])
    )
  }

  async getTorrentMetadata(
    gid: string
  ): Promise<{ data: string; awaitingSelection: boolean }> {
    return z
      .object({ data: z.string().min(1), awaitingSelection: z.boolean() })
      .parse(await this.call('taiji.getTorrentMetadata', [gid]))
  }

  async getTorrentResult(gid: string) {
    const result = z
      .object({
        gid: gidSchema,
        infoHash: z
          .string()
          .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
          .nullable(),
        status: z.enum(['complete', 'error']),
        errorMessage: z.string().nullable(),
      })
      .nullable()
      .safeParse(await this.call('taiji.getTorrentResult', [gid]))
    if (
      !result.success ||
      (result.data && result.data.gid !== gid.toLowerCase())
    )
      throw new AppError(
        ErrorCode.EngineProtocolError,
        'Invalid native torrent result'
      )
    return result.data
  }

  async getTorrentManifest(gid: string) {
    const result = torrentManifestResponseSchema.safeParse(
      await this.call('taiji.getTorrentManifest', [gid])
    )
    if (!result.success)
      throw new AppError(
        ErrorCode.EngineProtocolError,
        'Invalid native torrent manifest',
        result.error
      )
    return result.data
  }

  async confirmTorrentSelection(
    gid: string,
    options: Record<string, string>
  ): Promise<string> {
    this.invalidateTaskMetadata(gid)
    try {
      return await this.call('taiji.confirmTorrentSelection', [gid, options])
    } finally {
      this.invalidateTaskMetadata(gid)
    }
  }

  async getHttpOutput(gid: string): Promise<HttpOutput> {
    const raw = await this.call('taiji.getHttpOutput', [gid])
    return z
      .object({
        state: z.enum(['downloading', 'ready', 'publishing', 'published']),
        hostControlled: z
          .enum(['true', 'false'])
          .transform((value) => value === 'true'),
        paused: z
          .enum(['true', 'false'])
          .transform((value) => value === 'true'),
        sourcePath: z.string().optional(),
        finalPath: z.string().optional(),
        length: z.coerce.number().int().nonnegative().optional(),
        error: z.string().optional(),
      })
      .parse(raw)
  }

  async getMediaPreview(gid: string): Promise<MediaPreview> {
    return mediaPreviewSchema.parse(
      await this.call('taiji.getMediaPreview', [gid])
    )
  }

  async addMedia(url: string, options: TaijiMediaOptions = {}) {
    return gidSchema.parse(await this.call('taiji.addMedia', [url, options]))
  }

  /** Probes accept the media request keys except retry settings. */
  async probeMedia(
    url: string,
    options: Record<string, string | string[]> = {}
  ) {
    return mediaProbeSchema.parse(
      await this.call('taiji.probeMedia', [url, options])
    )
  }

  /**
   * Edits a media task's request keys in the engine's memory with the
   * addMedia option shapes. The engine never stores these values, so this is
   * how a task restored after an engine restart is given its identity again,
   * before it is resumed.
   */
  async changeMediaOption(gid: string, options: TaijiMediaOptions) {
    z.literal('OK').parse(await this.call('taiji.changeOption', [gid, options]))
  }

  async finalizeHttpOutput(
    gid: string,
    action: 'publish' | 'external' | 'hold',
    path?: string
  ): Promise<void> {
    await this.call('taiji.finalizeHttp', [
      gid,
      { action, ...(path ? { path } : {}) },
    ])
  }

  forceRecheck(gid: string): Promise<string> {
    return this.call('taiji.forceRecheck', [gid])
  }
}
