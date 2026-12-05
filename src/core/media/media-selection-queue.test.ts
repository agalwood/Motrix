import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { SecretStore } from '@core/plugin/capabilities/secret-store'
import type { PluginMediaPreview } from '@core/plugin/resolve-to-hls'
import { LibsodiumSecretStore } from '@core/plugin/secret-store-libsodium'
import { MotrixDatabase } from '@core/session/motrix-database'
import { taskPersistenceGraph } from '@core/session/session-manager'
import { TaskManager } from '@core/task/task-manager'
import type { TaskCreateRequest } from '@shared/schemas/add-task'
import { DEFAULT_MEDIA_SETTINGS } from '@shared/schemas/media-settings'
import { TaskStatus } from '@shared/types/task'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MediaSelectionQueue } from './media-selection-queue'
import { MediaSelectionRecords } from './media-selection-records'
import type { ShellYtdlpResolver } from './ytdlp/host-resolver'

const catalog = {
  title: 'Film',
  defaultHeight: 720,
  heights: [720, 360],
  subtitles: [
    {
      key: 'manual:en',
      language: 'en',
      name: 'English',
      automatic: false,
      ext: 'vtt' as const,
    },
  ],
}
let db: MotrixDatabase
let secrets: SecretStore
let dir: string
let queues: MediaSelectionQueue[] = []
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'motrix-picker-test-'))
  db = new MotrixDatabase(path.join(dir, 'motrix.db'))
  db.init()
  secrets = await LibsodiumSecretStore.create({ userDataDir: dir })
  vi.useFakeTimers()
})
afterEach(async () => {
  await Promise.all(queues.map((q) => q.stopAndDrain()))
  queues = []
  vi.useRealTimers()
  db.close()
  await rm(dir, { recursive: true, force: true })
})
function fixture(auto = true) {
  let owner = ''
  const tasks = new TaskManager()
  const deps = {
    userDataDir: dir,
    records: new MediaSelectionRecords(db, tasks, () => {}, secrets),
    tool: {
      inspect: vi.fn<ShellYtdlpResolver['inspect']>(async () => catalog),
      subtitles: vi.fn(async () => {}),
    },
    pluginPreview: undefined as PluginMediaPreview | undefined,
    settings: () => ({
      ...DEFAULT_MEDIA_SETTINGS,
      ytdlpEnabled: true,
      selectBeforeDownload: true,
      autoDownloadAfterSelectionTimeout: auto,
    }),
    task: (id: string) => tasks.getById(id),
    owner: () => owner,
    directory: async () => dir,
    create: vi.fn(async (req: TaskCreateRequest) => {
      if (req.type !== 'http' || !req.requestId) throw Error()
      const id = req.requestId,
        pending = tasks.getById(id)!
      const result = {
        ...pending,
        status: TaskStatus.Completed,
        finalPath: path.join(dir, 'Film.mkv'),
        instances: [
          { ...pending.instances[0], payload: { createRequestId: id } },
        ],
      }
      db.saveTaskWithInstances(taskPersistenceGraph(result, Date.now(), null))
      tasks.set(id, result)
      return { taskId: id, outcome: 'created' as const, gid: 'gid' }
    }),
    runTaskMutation: (_ids: readonly string[], op: () => Promise<void>) => op(),
    changed: () => {},
  }
  const start = () => {
    const queue = new MediaSelectionQueue(deps)
    queues.push(queue)
    queue.start()
    return queue
  }
  const prepare = async (q: MediaSelectionQueue, id = randomUUID()) => {
    await q.handle({
      action: 'prepare',
      requests: [
        {
          type: 'http',
          requestId: id,
          uris: ['https://youtu.be/test'],
          saveDir: dir,
        },
      ],
    })
    return id
  }
  return {
    deps,
    tasks,
    start,
    prepare,
    setOwner: (value: string) => {
      owner = value
    },
  }
}
describe('host-owned media selection', () => {
  it('keeps same-height named sources distinct through a deferred selection and rejects missing sources', async () => {
    const f = fixture(false)
    const url = 'https://plugin.example/episode.html'
    const pluginCatalog = {
      title: 'Episode',
      heights: [1080],
      defaultHeight: 1080,
      subtitles: [],
      sources: [
        { id: 'v1', label: 'Source V1', height: 1080 },
        { id: 'v2', label: 'Source V2', height: 1080 },
      ],
    }
    f.deps.pluginPreview = {
      supports: (value) => value === url,
      inspect: vi.fn(async () => pluginCatalog),
    }
    const q = f.start(),
      previewId = randomUUID(),
      id = randomUUID()
    await q.preview({ action: 'inspect', id: previewId, url, explicit: false })
    await q.handle({
      action: 'prepare',
      requests: [
        {
          type: 'http',
          requestId: id,
          uris: [url],
          parseAsVideo: true,
          saveDir: dir,
        },
      ],
      options: {
        [id]: {
          previewId,
          choice: { height: null, sourceId: 'v2', subtitles: [] },
          mode: 'later',
        },
      },
    })
    expect(await q.handle({ action: 'list', catalogId: id })).toMatchObject([
      { choice: { height: null, sourceId: 'v2' } },
    ])
    await expect(
      q.handle({
        action: 'confirm',
        id,
        choice: { height: null, sourceId: 'missing', subtitles: [] },
      })
    ).rejects.toThrow()
    expect(f.deps.create).not.toHaveBeenCalled()
    await q.handle({
      action: 'confirm',
      id,
      choice: { height: null, sourceId: 'v2', subtitles: [] },
    })
    await vi.advanceTimersByTimeAsync(5)
    expect(f.deps.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ mediaSourceId: 'v2' })
    )
    expect(f.deps.create.mock.calls[0][0]).not.toHaveProperty('mediaHeight')
    expect(f.deps.tool.inspect).not.toHaveBeenCalled()
  })

  it('uses plugin metadata and selected height with yt-dlp disabled, without creating a task during preview', async () => {
    const f = fixture(false)
    const settings = f.deps.settings()
    f.deps.settings = () => ({ ...settings, ytdlpEnabled: false })
    const url = 'https://plugin.example/episode.html'
    const pluginCatalog = {
      title: 'Episode',
      heights: [1080, 2160],
      defaultHeight: 1080,
      subtitles: [],
    }
    const inspect = vi.fn(async () => pluginCatalog)
    f.deps.pluginPreview = { supports: (value) => value === url, inspect }
    const q = f.start(),
      previewId = randomUUID(),
      id = randomUUID()
    await expect(
      q.preview({ action: 'supports', urls: [url, 'https://youtu.be/test'] })
    ).resolves.toEqual([url])
    expect(inspect).not.toHaveBeenCalled()
    await expect(
      q.preview({ action: 'inspect', id: previewId, url, explicit: false })
    ).resolves.toEqual(pluginCatalog)
    expect(f.tasks.getAll()).toHaveLength(0)
    expect(f.deps.tool.inspect).not.toHaveBeenCalled()
    await q.handle({
      action: 'prepare',
      requests: [
        {
          type: 'http',
          requestId: id,
          uris: [url],
          parseAsVideo: true,
          saveDir: dir,
        },
      ],
      options: {
        [id]: {
          previewId,
          choice: { height: 2160, subtitles: [] },
          mode: 'download',
        },
      },
    })
    await vi.advanceTimersByTimeAsync(5)
    expect(f.deps.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ mediaHeight: 2160, uris: [url] })
    )
    await expect(
      q.preview({
        action: 'inspect',
        id: randomUUID(),
        url: 'https://youtu.be/test',
        explicit: false,
      })
    ).rejects.toThrow('disabled')
  })

  it('rejects a plugin disabled after preview instead of falling back to yt-dlp', async () => {
    const f = fixture(false)
    f.deps.settings = () => ({ ...DEFAULT_MEDIA_SETTINGS, ytdlpEnabled: false })
    let enabled = true
    const url = 'https://plugin.example/episode.html'
    f.deps.pluginPreview = {
      supports: () => enabled,
      inspect: vi.fn(async () => ({
        title: 'Episode',
        heights: [1080],
        defaultHeight: 1080,
        subtitles: [],
      })),
    }
    const q = f.start(),
      previewId = randomUUID()
    await q.preview({ action: 'inspect', id: previewId, url, explicit: false })
    enabled = false
    await expect(
      q.handle({
        action: 'prepare',
        requests: [
          {
            type: 'http',
            requestId: randomUUID(),
            uris: [url],
            parseAsVideo: true,
            saveDir: dir,
          },
        ],
      })
    ).rejects.toThrow('disabled')
    expect(f.deps.tool.inspect).not.toHaveBeenCalled()
    expect(f.deps.create).not.toHaveBeenCalled()
  })

  it('previews without a task, transfers the trusted choices on defer, and never starts a draft deadline', async () => {
    const f = fixture(),
      q = f.start(),
      previewId = randomUUID(),
      id = randomUUID(),
      url = 'https://youtu.be/test'
    await q.preview({ action: 'inspect', id: previewId, url, explicit: false })
    await vi.advanceTimersByTimeAsync(65000)
    expect(db.getTask(id)).toBeNull()
    expect(f.tasks.getAll()).toHaveLength(0)
    expect(await q.handle({ action: 'list' })).toEqual([])
    const choice = { height: 360, subtitles: ['manual:en'] }
    await q.handle({
      action: 'prepare',
      requests: [{ type: 'http', requestId: id, uris: [url], saveDir: dir }],
      options: { [id]: { previewId, choice, mode: 'later' } },
    })
    await q.preview({ action: 'cancel', id: previewId })
    await vi.advanceTimersByTimeAsync(65000)
    expect(f.deps.tool.inspect).toHaveBeenCalledTimes(1)
    expect(f.deps.create).not.toHaveBeenCalled()
    expect(await q.handle({ action: 'list', catalogId: id })).toMatchObject([
      { id, phase: 'ready', choice, deadline: null },
    ])
    await q.handle({ action: 'confirm', id, choice })
    await vi.advanceTimersByTimeAsync(5)
    expect(f.deps.create).toHaveBeenCalledWith(
      expect.objectContaining({ mediaHeight: 360 })
    )
  })
  it('honors an edit cancellation delivered before the corresponding preview request', async () => {
    const f = fixture(),
      q = f.start(),
      id = randomUUID()
    await q.preview({ action: 'cancel', id })
    await expect(
      q.preview({
        action: 'inspect',
        id,
        url: 'https://youtu.be/test',
        explicit: false,
      })
    ).rejects.toThrow('cancelled')
    expect(f.deps.tool.inspect).not.toHaveBeenCalled()
    expect(f.tasks.getAll()).toEqual([])
  })

  it('lets only the preview owner cancel and aborts in-flight inspection', async () => {
    const f = fixture(),
      q = f.start(),
      id = randomUUID()
    let signal!: AbortSignal
    f.deps.tool.inspect.mockImplementationOnce(
      (_url, _proxy, s) =>
        new Promise((_resolve, reject) => {
          signal = s
          s.addEventListener('abort', () => reject(new Error('cancelled')))
        })
    )
    f.setOwner('first')
    const result = q.preview({
      action: 'inspect',
      id,
      url: 'https://youtu.be/test',
      explicit: false,
    })
    const rejected = expect(result).rejects.toThrow()
    f.setOwner('other')
    await q.preview({ action: 'cancel', id })
    expect(signal.aborted).toBe(false)
    f.setOwner('first')
    await q.preview({ action: 'cancel', id })
    await rejected
    expect(signal.aborted).toBe(true)
    expect(f.tasks.getAll()).toHaveLength(0)
  })
  it('seals request options across restart and upgrades legacy plaintext entries', async () => {
    const f = fixture(false),
      q = f.start(),
      id = randomUUID()
    const headers = [{ name: 'Authorization', value: 'test-only-header' }]
    const proxy = 'http://test-user:test-password@proxy.invalid'
    const request = {
      type: 'http' as const,
      requestId: id,
      uris: ['https://youtu.be/test'],
      saveDir: dir,
      headers,
      proxy,
    }
    await q.handle({ action: 'prepare', requests: [request] })
    await vi.advanceTimersByTimeAsync(5)
    const read = () =>
      (
        db.database
          .prepare(
            'SELECT selection_json AS value FROM media_selections WHERE id=?'
          )
          .get(id) as { value: string }
      ).value
    expect(read()).not.toMatch(/test-only-header|test-password/)
    const legacy = {
      ...JSON.parse(read()),
      request,
      protectedOptions: undefined,
    }
    await q.stopAndDrain()
    db.database
      .prepare('UPDATE media_selections SET selection_json=? WHERE id=?')
      .run(JSON.stringify(legacy), id)
    const migrated = f.start()
    await migrated.handle({ action: 'list' })
    expect(read()).not.toMatch(/test-only-header|test-password/)
    await migrated.stopAndDrain()
    const restored = f.start()
    await restored.handle({
      action: 'confirm',
      id,
      choice: { height: 360, subtitles: [] },
    })
    await vi.advanceTimersByTimeAsync(10)
    expect(f.deps.create).toHaveBeenCalledWith(
      expect.objectContaining({ headers, proxy })
    )
  })
  it('releases a running inspection when its task is removed', async () => {
    const f = fixture(false),
      q = f.start()
    const inspect = vi.fn(
      (_url: string, _proxy: unknown, signal: AbortSignal) =>
        new Promise<typeof catalog>((_resolve, reject) =>
          signal.addEventListener(
            'abort',
            () => reject(new Error('cancelled')),
            { once: true }
          )
        )
    )
    f.deps.tool.inspect.mockImplementation(inspect)
    const ids = await Promise.all(Array.from({ length: 4 }, () => f.prepare(q)))
    await vi.advanceTimersByTimeAsync(5)
    expect(inspect).toHaveBeenCalledTimes(3)
    q.discardTask(ids[0])
    await vi.advanceTimersByTimeAsync(5)
    expect(inspect.mock.calls[0][2].aborted).toBe(true)
    expect(inspect).toHaveBeenCalledTimes(4)
    expect(db.getTask(ids[0])).toBeNull()
  })
  it('keeps an unavailable default waiting and accepts an explicit height', async () => {
    const f = fixture(),
      q = f.start()
    f.deps.tool.inspect.mockResolvedValueOnce({
      ...catalog,
      defaultAvailable: false,
    })
    const id = await f.prepare(q)
    await q.handle({ action: 'defaults', ids: [id] })
    await vi.advanceTimersByTimeAsync(61_000)
    expect(f.deps.create).not.toHaveBeenCalled()
    await expect(
      q.handle({
        action: 'confirm',
        id,
        choice: { height: null, subtitles: [] },
      })
    ).rejects.toThrow('available')
    await q.handle({
      action: 'confirm',
      id,
      choice: { height: 360, subtitles: [] },
    })
    await vi.advanceTimersByTimeAsync(5)
    expect(f.deps.create).toHaveBeenCalledWith(
      expect.objectContaining({ mediaHeight: 360 })
    )
  })
  it('starts its 60 seconds only after inspection, survives restart and admits only one create', async () => {
    const f = fixture()
    let ready!: (v: typeof catalog) => void
    f.deps.tool.inspect.mockImplementationOnce(
      () =>
        new Promise((r) => {
          ready = r
        })
    )
    const q = f.start(),
      id = await f.prepare(q)
    await vi.advanceTimersByTimeAsync(75_000)
    expect(f.deps.create).not.toHaveBeenCalled()
    ready(catalog)
    await vi.advanceTimersByTimeAsync(1)
    expect(
      (await q.handle({ action: 'list', catalogId: id }))[0].deadline
    ).toBeGreaterThan(Date.now() + 59_900)
    expect(db.getTask(id)?.task.aggStatus).toBe(TaskStatus.MetadataReady)
    expect(db.getTask(id)?.instances[0].gid).toBeNull()
    expect(f.tasks.getById(id)?.name).toBe('Film')
    await q.stopAndDrain()
    const restarted = f.start()
    await vi.advanceTimersByTimeAsync(59_990)
    expect(f.deps.create).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(11)
    await restarted.handle({
      action: 'confirm',
      id,
      choice: { height: 360, subtitles: [] },
    })
    expect(f.deps.create).toHaveBeenCalledOnce()
    expect(f.deps.create).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: id })
    )
  })
  it('holds edited or deferred rows while the rest of a batch can use defaults', async () => {
    const f = fixture(),
      q = f.start(),
      a = await f.prepare(q),
      b = await f.prepare(q)
    await vi.advanceTimersByTimeAsync(5)
    await q.handle({ action: 'hold', ids: [a] })
    await q.handle({ action: 'defaults', ids: [b] })
    await vi.advanceTimersByTimeAsync(70_000)
    expect(f.deps.create).toHaveBeenCalledOnce()
    expect(await q.handle({ action: 'list' })).toMatchObject([
      { id: a, deadline: null, catalog: null },
    ])
    await expect(
      q.handle({
        action: 'confirm',
        id: a,
        choice: { height: 1080, subtitles: [] },
      })
    ).rejects.toThrow('available')
    await q.handle({
      action: 'confirm',
      id: a,
      choice: { height: 360, subtitles: [] },
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(f.deps.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ mediaHeight: 360, requestId: a })
    )
  })
  it('preserves a completed video and retries only its selected subtitle', async () => {
    const f = fixture(false),
      q = f.start(),
      id = await f.prepare(q)
    f.deps.tool.subtitles.mockRejectedValueOnce(new Error('unavailable'))
    await vi.advanceTimersByTimeAsync(80_000)
    expect(f.deps.create).not.toHaveBeenCalled()
    await q.handle({
      action: 'confirm',
      id,
      choice: { height: 360, subtitles: ['manual:en'] },
    })
    await vi.advanceTimersByTimeAsync(1100)
    expect(await q.handle({ action: 'list' })).toMatchObject([
      { phase: 'failed', reason: 'subtitles' },
    ])
    await q.handle({ action: 'retry', ids: [id] })
    await vi.advanceTimersByTimeAsync(1100)
    expect(await q.handle({ action: 'list' })).toEqual([])
    expect(f.deps.create).toHaveBeenCalledOnce()
    expect(f.deps.tool.subtitles).toHaveBeenCalledTimes(2)
  })
  it('removes the waiting task and its deadline together', async () => {
    const f = fixture(),
      q = f.start(),
      id = await f.prepare(q)
    await vi.advanceTimersByTimeAsync(5)
    q.discardTask(id)
    expect(db.getTask(id)).toBeNull()
    expect(f.tasks.getById(id)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(65_000)
    expect(f.deps.create).not.toHaveBeenCalled()
  })
  it('keeps choices and subtitle catalogs scoped to the authenticated owner', async () => {
    const f = fixture(false),
      q = f.start()
    f.setOwner('first')
    const id = await f.prepare(q)
    await vi.advanceTimersByTimeAsync(5)
    f.setOwner('second')
    expect(await q.handle({ action: 'list', catalogId: id })).toEqual([])
    await q.handle({ action: 'defaults', ids: [id] })
    f.setOwner('first')
    expect(await q.handle({ action: 'list', catalogId: id })).toMatchObject([
      { id, catalog },
    ])
    expect(f.deps.create).not.toHaveBeenCalled()
  })
})
