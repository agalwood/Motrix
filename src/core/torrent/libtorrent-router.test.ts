import type { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import type {
  AddTorrentParams,
  EngineAdapter,
} from '@core/engine/engine-adapter'
import { describe, expect, it, vi } from 'vitest'
import { installLibtorrent, snapshotToStatus } from './libtorrent-router'
import type {
  LibtorrentSession,
  LibtorrentSnapshot,
} from './libtorrent-session'

function snapshot(
  overrides: Partial<LibtorrentSnapshot> = {}
): LibtorrentSnapshot {
  return {
    gid: 'a'.repeat(16),
    state: 'active',
    name: 'ubuntu.iso',
    info_hash: 'e4f19cf636409b72571766c2ae89c98fc21a109d',
    total: 1000,
    verified: 250,
    uploaded: 0,
    down_rate: 32000,
    up_rate: 0,
    peers: 4,
    seeds: 2,
    piece_length: 262144,
    has_metadata: true,
    metadata_only: false,
    torrent_path: '',
    save_path: 'D:/downloads',
    error: '',
    seeding: false,
    files: [
      {
        index: 0,
        path: 'ubuntu.iso',
        size: 1000,
        done: 250,
        selected: true,
      },
    ],
    peer_rows: [],
    ...overrides,
  }
}

function fakeSession(tasks: LibtorrentSnapshot[]): LibtorrentSession & {
  removed: string[]
} {
  return {
    removed: [],
    addMagnet: vi.fn(async () => undefined),
    addTorrent: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    remove: vi.fn(async (gid: string) => {
      fake.removed.push(gid)
    }),
    list: vi.fn(async () => tasks),
    stop: vi.fn(async () => undefined),
  }
}

const fake = { removed: [] as string[] }

describe('libtorrent router', () => {
  it('keeps an HTTP download on the inner adapter', async () => {
    const addTorrent = vi.fn(async () => 'aria')
    const createDownload = vi.fn(async () => 'http-gid')
    const inner = { addTorrent, createDownload } as unknown as EngineAdapter
    const rpc = { emitLocalNotification: vi.fn() } as unknown as Aria2RpcClient
    const routed = installLibtorrent({
      rpc,
      adapter: inner,
      session: fakeSession([]),
    })
    await expect(
      routed.adapter.createDownload({
        uris: ['https://example.test/file'],
        saveDir: 'D:/downloads',
      })
    ).resolves.toBe('http-gid')
    expect(createDownload).toHaveBeenCalledOnce()
  })

  it('sends a torrent to libtorrent and publishes its verified bytes', async () => {
    const session = fakeSession([snapshot()])
    const inner = {
      addTorrent: vi.fn(async () => 'aria'),
      getTaskStatus: vi.fn(async () => null),
    } as unknown as EngineAdapter
    const rpc = { emitLocalNotification: vi.fn() } as unknown as Aria2RpcClient
    const routed = installLibtorrent({ rpc, adapter: inner, session })
    const params: AddTorrentParams = {
      metadata: new Uint8Array([1, 2, 3]),
      saveDir: 'D:/state',
      outputRoot: 'D:/downloads',
      gid: 'b'.repeat(16),
      selectedFiles: [1],
      isPrivate: true,
    }
    await expect(routed.adapter.addTorrent(params)).resolves.toBe(
      'b'.repeat(16)
    )
    expect(inner.addTorrent).not.toHaveBeenCalled()
    expect(session.addTorrent).toHaveBeenCalledWith(
      expect.objectContaining({
        gid: 'b'.repeat(16),
        savePath: 'D:/downloads',
        selected: [0],
        privateTorrent: true,
      })
    )
    const status = await routed.adapter.getTaskStatus('a'.repeat(16))
    expect(status?.downloadedBytes).toBe(250)
    expect(status?.downloadSpeed).toBe(32000)
    expect(status?.connections).toBe(4)
  })

  it('emits metadata completion once and leaves HTTP fallback when libtorrent is absent', async () => {
    const ready = snapshot({
      metadata_only: true,
      total: 0,
      verified: 0,
      torrent_path: 'D:/meta/hash.torrent',
    })
    const session = fakeSession([ready])
    const inner = {
      createMagnetMetadata: vi.fn(async () => 'aria-meta'),
      addTorrent: vi.fn(async () => 'aria-torrent'),
    } as unknown as EngineAdapter
    const rpc = { emitLocalNotification: vi.fn() } as unknown as Aria2RpcClient
    const routed = installLibtorrent({ rpc, adapter: inner, session })
    await routed.adapter.createMagnetMetadata({
      owner: { id: 'task', instances: [] },
      uri: 'magnet:?xt=urn:btih:e4f19cf636409b72571766c2ae89c98fc21a109d&tr=udp://example.test:80/announce',
      metadataDir: 'D:/meta',
      gid: 'c'.repeat(16),
    })
    expect(session.addMagnet).toHaveBeenCalledWith(
      expect.objectContaining({
        gid: 'c'.repeat(16),
        metadataOnly: true,
        uri: expect.stringContaining(
          'https://tracker.opentrackr.org:443/announce'
        ),
      })
    )
    expect(session.addMagnet).toHaveBeenCalledWith(
      expect.objectContaining({
        uri: expect.not.stringContaining('udp://'),
      })
    )
    await expect(routed.statuses()).resolves.toEqual([])
    expect(rpc.emitLocalNotification).toHaveBeenCalledExactlyOnceWith(
      'aria2.onDownloadComplete',
      ready.gid
    )
    await routed.statuses()
    expect(rpc.emitLocalNotification).toHaveBeenCalledOnce()

    const fallback = installLibtorrent({
      rpc,
      adapter: inner,
      session: null,
    })
    await expect(
      fallback.adapter.addTorrent({
        metadata: new Uint8Array([1]),
        saveDir: 'D:/downloads',
      })
    ).resolves.toBe('aria-torrent')
  })

  it('maps a live snapshot into the poll shape', () => {
    expect(snapshotToStatus(snapshot())).toMatchObject({
      gid: 'a'.repeat(16),
      status: 'active',
      completedLength: '250',
      downloadSpeed: '32000',
      connections: '4',
    })
  })
})
