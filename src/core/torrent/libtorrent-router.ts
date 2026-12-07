import { randomBytes } from 'node:crypto'
import type { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import { translateRawToTask } from '@core/engine/aria2/translate'
import type { Aria2TaskStatus } from '@core/engine/aria2/types'
import type {
  AddTorrentParams,
  CreateDownloadParams,
  EngineAdapter,
  MagnetMetadataDownloadParams,
} from '@core/engine/engine-adapter'
import { getLogger } from '@core/logger'
import { MAGNET_METADATA_BOOTSTRAP_TRACKERS } from '@core/tracker/task-tracker-service'
import type { TaskPeer } from '@shared/types/peer'
import type { TaskFile } from '@shared/types/task'
import {
  type LibtorrentSession,
  type LibtorrentSnapshot,
  probeLibtorrentSession,
} from './libtorrent-session'
import { magnetUriForMetadataFetch } from './magnet-metadata-uri'

const log = getLogger('libtorrent-router')

type Fallback<T> = () => Promise<T>

function reservedGid(gid: string | undefined): string {
  return gid && gid.length > 0 ? gid : randomBytes(8).toString('hex')
}

function magnetForLibtorrent(uri: string): string {
  const filtered = magnetUriForMetadataFetch(uri)
  let parsed: URL
  try {
    parsed = new URL(filtered)
  } catch {
    return filtered
  }
  const xt = parsed.searchParams.get('xt')
  if (!xt) return filtered
  const trackers = new Set(parsed.searchParams.getAll('tr'))
  for (const tracker of MAGNET_METADATA_BOOTSTRAP_TRACKERS)
    trackers.add(tracker)
  return `magnet:?xt=${xt}${[...trackers].map((tracker) => `&tr=${tracker}`).join('')}`
}

function isMagnet(params: CreateDownloadParams): boolean {
  return params.uris.some((uri) => uri.toLowerCase().startsWith('magnet:'))
}

export function snapshotToStatus(task: LibtorrentSnapshot): Aria2TaskStatus {
  const first = task.files[0]
  return {
    gid: task.gid,
    status: task.state,
    totalLength: String(task.total),
    completedLength: String(task.verified),
    uploadLength: String(task.uploaded),
    downloadSpeed: String(task.down_rate),
    uploadSpeed: String(task.up_rate),
    connections: String(task.peers),
    numSeeders: String(task.seeds),
    seeder: task.seeding ? 'true' : 'false',
    pieceLength: String(task.piece_length),
    numPieces: '0',
    dir: task.save_path,
    infoHash: task.info_hash || undefined,
    errorMessage: task.error || undefined,
    bittorrent: {
      announceList: [],
      mode: task.files.length > 1 ? 'multi' : 'single',
      info: { name: task.has_metadata ? task.name : '' },
    },
    fileMetadata: {
      fileCount: task.files.length,
      uris: [],
      selectedFiles: task.files
        .filter((file) => file.selected)
        .map((file) => file.index),
      firstFile: first
        ? { path: first.path, uris: [] }
        : task.name
          ? { path: task.name, uris: [] }
          : undefined,
    },
  }
}

function filesOf(task: LibtorrentSnapshot): TaskFile[] {
  if (task.files.length > 0) {
    return task.files.map((file) => ({
      index: file.index,
      path: file.path,
      size: file.size,
      completedBytes: file.done,
      selected: file.selected,
    }))
  }
  if (!task.has_metadata) return []
  return [
    {
      index: 0,
      path: task.name,
      size: task.total,
      completedBytes: task.verified,
      selected: true,
    },
  ]
}

function peersOf(task: LibtorrentSnapshot): TaskPeer[] {
  return task.peer_rows.map((peer) => ({
    id: `${peer.ip}:${peer.port}`,
    ip: peer.ip,
    port: peer.port,
    client: null,
    clientVersion: null,
    progress: peer.progress,
    downSpeed: peer.down_speed,
    upSpeed: peer.up_speed,
    seeder: peer.progress >= 1,
    amChoking: false,
    peerChoking: false,
  }))
}

export class LibtorrentBridge {
  private session: LibtorrentSession | null | undefined
  private probe: Promise<LibtorrentSession | null> | null = null
  private readonly owned = new Set<string>()
  private readonly notified = new Set<string>()
  private readonly latest = new Map<string, LibtorrentSnapshot>()

  constructor(
    private readonly rpc: Pick<Aria2RpcClient, 'emitLocalNotification'>,
    session?: LibtorrentSession | null
  ) {
    if (session !== undefined) this.session = session
  }

  owns(gid: string): boolean {
    return this.owned.has(gid)
  }

  async statuses(): Promise<Aria2TaskStatus[]> {
    const tasks = await this.refresh()
    return tasks
      .filter((task) => !(task.metadata_only && task.torrent_path))
      .map(snapshotToStatus)
  }

  async status(gid: string): Promise<Aria2TaskStatus | null> {
    await this.refresh()
    const task = this.latest.get(gid)
    return task ? snapshotToStatus(task) : null
  }

  files(gid: string): TaskFile[] {
    const task = this.latest.get(gid)
    return task ? filesOf(task) : []
  }

  peers(gid: string): TaskPeer[] {
    const task = this.latest.get(gid)
    return task ? peersOf(task) : []
  }

  async addMagnet(
    input: {
      gid?: string
      uri: string
      savePath: string
      metadataOnly: boolean
      pause?: boolean
      dlLimit?: number
      ulLimit?: number
    },
    fallback: Fallback<string>
  ): Promise<string> {
    const session = await this.ensure()
    if (!session) return fallback()
    const gid = reservedGid(input.gid)
    await session.addMagnet({
      gid,
      uri: magnetForLibtorrent(input.uri),
      savePath: input.savePath,
      metadataOnly: input.metadataOnly,
      pause: input.pause,
      dlLimit: input.dlLimit,
      ulLimit: input.ulLimit,
    })
    this.owned.add(gid)
    return gid
  }

  async addTorrent(
    params: AddTorrentParams,
    fallback: Fallback<string>
  ): Promise<string> {
    const session = await this.ensure()
    if (!session) return fallback()
    const gid = reservedGid(params.gid)
    await session.addTorrent({
      gid,
      metadata: params.metadata,
      savePath: params.outputRoot ?? params.saveDir,
      pause: params.pause,
      dlLimit: params.dlLimit,
      ulLimit: params.ulLimit,
      selected: params.selectedFiles?.map((index) => index - 1),
      renamed: params.outputFilePaths?.map((file) => ({
        index: file.fileIndex,
        path: file.relativePath,
      })),
      privateTorrent: params.isPrivate === true,
    })
    this.owned.add(gid)
    return gid
  }

  async pause(gid: string, fallback: Fallback<void>): Promise<void> {
    if (!this.owned.has(gid)) return fallback()
    await this.session?.pause(gid)
  }

  async resume(gid: string, fallback: Fallback<void>): Promise<void> {
    if (!this.owned.has(gid)) return fallback()
    await this.session?.resume(gid)
  }

  async remove(gid: string, fallback: Fallback<void>): Promise<void> {
    if (!this.owned.has(gid)) return fallback()
    await this.drop(gid)
  }

  async drop(gid: string): Promise<void> {
    if (!this.owned.has(gid) && !this.latest.has(gid)) return
    this.owned.delete(gid)
    this.latest.delete(gid)
    try {
      await this.session?.remove(gid)
    } catch (error) {
      log.warn({ err: error, gid }, 'libtorrent remove failed')
    }
  }

  async stop(): Promise<void> {
    const session = this.session
    this.session = null
    this.owned.clear()
    this.latest.clear()
    await session?.stop()
  }

  private async ensure(): Promise<LibtorrentSession | null> {
    if (this.session !== undefined) return this.session
    if (!this.probe) {
      this.probe = probeLibtorrentSession().then((session) => {
        this.session = session
        return session
      })
    }
    return this.probe
  }

  private async refresh(): Promise<LibtorrentSnapshot[]> {
    const session = this.session
    if (!session) return []
    let tasks: LibtorrentSnapshot[]
    try {
      tasks = await session.list()
    } catch (error) {
      log.warn({ err: error }, 'libtorrent status poll failed')
      return [...this.latest.values()]
    }
    this.latest.clear()
    for (const task of tasks) {
      this.latest.set(task.gid, task)
      this.owned.add(task.gid)
      if (
        task.metadata_only &&
        task.torrent_path &&
        !this.notified.has(task.gid)
      ) {
        this.notified.add(task.gid)
        this.rpc.emitLocalNotification('aria2.onDownloadComplete', task.gid)
        void this.drop(task.gid)
      }
    }
    return tasks
  }
}

const ROUTED = new Set([
  'addTorrent',
  'createMagnetMetadata',
  'createDownload',
  'pauseTask',
  'resumeTask',
  'removeTask',
  'forceRemoveTask',
  'getTaskStatus',
  'getTaskFiles',
  'getTaskPeers',
  'listActiveAndWaiting',
  'dispose',
])

const RPC_ROUTED = new Set(['forceRemove', 'remove', 'removeDownloadResult'])

export function installLibtorrent<T extends EngineAdapter>(input: {
  rpc: Aria2RpcClient
  adapter: T
  session?: LibtorrentSession | null
}): {
  rpc: Aria2RpcClient
  adapter: T
  statuses: () => Promise<Aria2TaskStatus[]>
} {
  const bridge = new LibtorrentBridge(input.rpc, input.session)
  const adapter = new Proxy(input.adapter, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (
        typeof prop !== 'string' ||
        !ROUTED.has(prop) ||
        typeof value !== 'function'
      ) {
        return typeof value === 'function' ? value.bind(target) : value
      }
      const call = value.bind(target) as (...args: never[]) => Promise<never>
      if (prop === 'addTorrent') {
        return (params: AddTorrentParams) =>
          bridge.addTorrent(params, () => call(params as never))
      }
      if (prop === 'createMagnetMetadata') {
        return (params: MagnetMetadataDownloadParams) =>
          bridge.addMagnet(
            {
              gid: params.gid,
              uri: params.uri,
              savePath: params.metadataDir,
              metadataOnly: true,
            },
            () => call(params as never)
          )
      }
      if (prop === 'createDownload') {
        return (params: CreateDownloadParams) => {
          if (!isMagnet(params)) return call(params as never)
          return bridge.addMagnet(
            {
              gid: params.gid,
              uri: params.uris[0] ?? '',
              savePath: params.saveDir,
              metadataOnly: false,
              pause: params.pause,
              dlLimit: params.dlLimit,
              ulLimit: params.ulLimit,
            },
            () => call(params as never)
          )
        }
      }
      if (prop === 'pauseTask') {
        return (gid: string) => bridge.pause(gid, () => call(gid as never))
      }
      if (prop === 'resumeTask') {
        return (gid: string) => bridge.resume(gid, () => call(gid as never))
      }
      if (prop === 'removeTask' || prop === 'forceRemoveTask') {
        return (gid: string) => bridge.remove(gid, () => call(gid as never))
      }
      if (prop === 'getTaskStatus') {
        return async (gid: string) => {
          const raw = await bridge.status(gid)
          return raw ? translateRawToTask(raw) : call(gid as never)
        }
      }
      if (prop === 'getTaskFiles') {
        return async (gid: string) =>
          bridge.owns(gid) ? bridge.files(gid) : call(gid as never)
      }
      if (prop === 'getTaskPeers') {
        return async (gid: string) =>
          bridge.owns(gid) ? bridge.peers(gid) : call(gid as never)
      }
      if (prop === 'listActiveAndWaiting') {
        return async () => {
          const inner = (await call()) as Array<{
            gid: string
            infoHash?: string
          }>
          const extra = await bridge.statuses()
          const seen = new Set(inner.map((entry) => entry.gid))
          return [
            ...inner,
            ...extra
              .filter((entry) => !seen.has(entry.gid))
              .map((entry) => ({ gid: entry.gid, infoHash: entry.infoHash })),
          ]
        }
      }
      return async () => {
        await bridge.stop()
        return call()
      }
    },
  })
  const rpc = new Proxy(input.rpc, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (
        typeof prop !== 'string' ||
        !RPC_ROUTED.has(prop) ||
        typeof value !== 'function'
      ) {
        return typeof value === 'function' ? value.bind(target) : value
      }
      const call = value.bind(target) as (gid: string) => Promise<unknown>
      return async (gid: string) => {
        await bridge.drop(gid)
        return call(gid)
      }
    },
  })
  return { rpc, adapter, statuses: () => bridge.statuses() }
}
