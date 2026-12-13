import { setTimeout as delay } from 'node:timers/promises'
import { AppError, ErrorCode } from '@shared/errors'
import { magnetResolutionSchema } from '@shared/schemas/magnet-resolution'
import { torrentManifestResponseSchema } from '@shared/schemas/torrent-manifest'
import { z } from 'zod'
import { Aria2RpcClient } from '../aria2/aria2-rpc-client'
import type { JsonRpcProtocol } from '../aria2/json-rpc-protocol'
import type { WebSocketTransport } from '../aria2/web-socket-transport'
import type { HttpOutput } from '../engine-adapter'
import { parseTaijiCapabilities } from './taiji-capabilities'

const versionSchema = z.object({
  version: z.string().regex(/^taiji\/\d+\.\d+\.\d+(?:[-+].*)?$/),
  enabledFeatures: z.array(z.string()),
})

const startupGid = z.string().regex(/^[0-9a-f]{16}$/)
const startupPage = z.object({
  sessionId: z.string().regex(/^[0-9a-f]{32}$/),
  holdEnabled: z.boolean(),
  tasks: z.array(z.object({ gid: startupGid, resume: z.boolean() })).max(256),
  nextAfter: startupGid.nullable(),
})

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
    const optionIndex =
      name === 'changeGlobalOption'
        ? 0
        : name === 'addUri' || name === 'changeOption'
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
      const row = value as Record<string, unknown>
      // The shared polling model represents active seeds with a seeder flag.
      // Native taiji separates seed/check scheduling pools in its wire status.
      if (row.status === 'seeding')
        return { ...row, status: 'active', seeder: 'true' }
      if (row.status === 'checking') return { ...row, status: 'waiting' }
      return value
    }
    if (name === 'tellStatus') return normalizeStatus(result)
    if (
      ['tellActive', 'tellWaiting', 'tellStopped'].includes(name) &&
      Array.isArray(result)
    ) {
      return result.map(normalizeStatus)
    }
    if (name === 'getGlobalStat' && result && typeof result === 'object') {
      const stats = result as Record<string, unknown>
      const counts = ['numActive', 'numSeeding', 'numChecking'].map((key) =>
        Number(stats[key] ?? 0)
      )
      if (counts.every((value) => Number.isSafeInteger(value) && value >= 0)) {
        return {
          ...stats,
          numActive: String(counts.reduce((sum, count) => sum + count, 0)),
        }
      }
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
