import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { SecretStore } from '@core/plugin/capabilities/secret-store'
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
  defaultFormatKey: 'd'.repeat(64),
  formats: [
    { kind: 'video' as const, key: 'd'.repeat(64), ext: 'mp4', height: 720 },
    { kind: 'video' as const, key: 'e'.repeat(64), ext: 'mp4', height: 360 },
  ],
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
  // Initialize the real secret store before switching to fake timers.
  await secrets.encrypt('fixture')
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
          {
            ...pending.instances[0],
            payload: {
              createRequestId: id,
              mediaReplay: pending.instances[0].payload.mediaReplay,
            },
          },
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
describe('saved media transfers', () => {
  async function transfer() {
    const f = fixture(),
      q = f.start(),
      id = randomUUID()
    const url =
      'https://www.youtube.com/watch?v=Fixture&list=room%2Bday&t=85#chapter'
    await q.handle({
      action: 'prepare',
      requests: [
        {
          type: 'http',
          requestId: id,
          uris: [url],
          saveDir: dir,
          filename: 'picked.mp4',
          headers: [{ name: 'X-Test', value: 'header-secret' }],
        },
      ],
      options: {
        [id]: {
          mode: 'download',
          choice: {
            formatKey: catalog.formats[1].key,
            height: 360,
            subtitles: [],
          },
        },
      },
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(f.deps.create).toHaveBeenCalledOnce()
    const task = f.tasks.getById(id)!
    task.finalName = 'picked.mp4'
    return { f, q, id, task, url }
  }

  it('retains the original page privately after the selection has gone, including across restarts', async () => {
    const { f, q, id, task, url } = await transfer()
    expect(await q.handle({ action: 'list' })).toEqual([])
    const stored = JSON.stringify(
      db.database.prepare('SELECT * FROM media_replays').all()
    )
    expect(stored).not.toContain('Fixture')
    expect(stored).not.toContain('header-secret')
    expect(task.instances[0].payload.mediaReplay).toBe(true)
    await q.stopAndDrain()
    const next = f.start()
    const response = await next.preview({ action: 'reopen', id })
    expect(response).toMatchObject({
      url,
      saveDir: dir,
      filename: 'picked.mp4',
      formatKey: catalog.formats[1].key,
    })
    expect(JSON.stringify(response)).not.toContain('header-secret')
    f.setOwner('not-the-owner')
    await expect(next.preview({ action: 'reopen', id })).rejects.toThrow()
    f.setOwner('')
    db.deleteTask(id)
    expect(db.database.prepare('SELECT * FROM media_replays').all()).toEqual([])
  })

  it('reinspects the same page and replaces the old receipt while keeping task identity', async () => {
    const { f, q, id, task, url } = await transfer()
    const stamp = task.createdAt
    task.status = TaskStatus.Error
    db.saveTaskWithInstances(taskPersistenceGraph(task, Date.now(), null))
    await q.retryTask(id, async () => {})
    await vi.advanceTimersByTimeAsync(100)
    expect(f.deps.create).toHaveBeenCalledTimes(2)
    expect(f.deps.create.mock.calls[1][0]).toMatchObject({
      requestId: id,
      uris: [url],
      filename: 'picked.mp4',
      mediaFormatKey: catalog.formats[1].key,
      headers: [{ name: 'X-Test', value: 'header-secret' }],
    })
    expect(f.tasks.getAll()).toHaveLength(1)
    expect(f.tasks.getById(id)?.createdAt).toBe(stamp)
    await expect(q.retryTask(id, async () => {})).rejects.toThrow()
  })

  it('guards duplicate retry dispatch and never retires an unrelated owner', async () => {
    const { f, q, id, task } = await transfer()
    task.status = TaskStatus.Error
    db.saveTaskWithInstances(taskPersistenceGraph(task, Date.now(), null))
    const retire = vi.fn(async () => {})
    f.setOwner('other')
    await expect(q.retryTask(id, retire)).rejects.toThrow()
    expect(retire).not.toHaveBeenCalled()
    f.setOwner('')
    await q.retryTask(id, retire)
    await expect(q.retryTask(id, retire)).rejects.toThrow()
    expect(retire).toHaveBeenCalledOnce()
  })

  it('adopts an old source with an outstanding subtitle job and keeps its stored choice', async () => {
    const { f, q, id, task, url } = await transfer()
    await q.stopAndDrain()
    db.database.prepare('DELETE FROM media_replays WHERE task_id=?').run(id)
    delete task.instances[0].payload.mediaReplay
    const key = catalog.formats[1].key
    task.status = TaskStatus.Error
    db.saveTaskWithInstances(taskPersistenceGraph(task, Date.now(), null))
    f.deps.records.save({
      id,
      url,
      createdAt: task.createdAt,
      taskId: id,
      owner: '',
      request: {
        type: 'http',
        uris: [url],
        headers: [],
        saveDir: dir,
        requestId: id,
        mediaFormatKey: key,
      },
      held: false,
      phase: 'subtitles',
      deadline: null,
      reason: null,
      useDefaultWhenReady: false,
      choice: { height: null, subtitles: ['manual:en'] },
      catalog,
    })
    const next = f.start()
    await next.start()
    expect(task.instances[0].payload.mediaReplay).toBe(true)
    expect(await f.deps.records.replay(id, '')).toMatchObject({
      url,
      formatKey: key,
      subtitles: ['manual:en'],
    })
  })

  it('does not silently replace a missing exact format or auto-start after 60s', async () => {
    const { f, q, id, task } = await transfer()
    task.status = TaskStatus.Error
    db.saveTaskWithInstances(taskPersistenceGraph(task, Date.now(), null))
    f.deps.tool.inspect.mockResolvedValue({
      ...catalog,
      formats: [catalog.formats[0]],
    })
    await q.retryTask(id, async () => {})
    await vi.advanceTimersByTimeAsync(65000)
    expect(f.deps.create).toHaveBeenCalledOnce()
    expect(await q.handle({ action: 'list', catalogId: id })).toMatchObject([
      { phase: 'ready', reason: 'format', deadline: null, choice: null },
    ])
    await q.handle({
      action: 'confirm',
      id,
      choice: { height: 720, formatKey: catalog.formats[0].key, subtitles: [] },
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(f.deps.create.mock.calls[1][0]).toMatchObject({
      requestId: id,
      mediaFormatKey: catalog.formats[0].key,
    })
  })
})
describe('host-owned media selection', () => {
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
      expect.objectContaining({ mediaFormatKey: 'e'.repeat(64) })
    )
  })
  it('prevents implicit preview and submission when auto detection is off but still honors explicit parsing', async () => {
    const f = fixture(false)
    const settings = f.deps.settings()
    f.deps.settings = () => ({ ...settings, autoDetectMediaLinks: false })
    const q = f.start(),
      id = randomUUID(),
      previewId = randomUUID(),
      url = 'https://youtu.be/test'
    const preview = {
      action: 'inspect',
      id: previewId,
      url,
      includeFormats: true,
    }
    await expect(q.preview({ ...preview, explicit: false })).resolves.toEqual({
      failure: 'disabled',
    })
    await expect(f.prepare(q, id)).rejects.toThrow('not requested')
    expect(f.deps.tool.inspect).not.toHaveBeenCalled()
    await q.preview({ ...preview, explicit: true })
    await q.handle({
      action: 'prepare',
      requests: [
        {
          type: 'http',
          uris: [url],
          requestId: id,
          parseAsVideo: true,
          saveDir: dir,
        },
      ],
      options: {
        [id]: {
          mode: 'download',
          choice: { height: null, subtitles: [] },
          previewId,
        },
      },
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(f.deps.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ mediaFormatKey: catalog.defaultFormatKey })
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
      catalog: { ...catalog, formats: undefined, defaultFormatKey: undefined },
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
      expect.objectContaining({
        headers,
        proxy,
        mediaFormatKey: 'e'.repeat(64),
      })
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
      expect.objectContaining({ mediaFormatKey: 'e'.repeat(64) })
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
      expect.objectContaining({
        requestId: id,
        mediaFormatKey: catalog.defaultFormatKey,
      })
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
      expect.objectContaining({ mediaFormatKey: 'e'.repeat(64), requestId: a })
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

describe('precise media batches', () => {
  const url = 'https://youtu.be/formats'
  const video = {
    key: 'a'.repeat(64),
    kind: 'video' as const,
    height: 720,
    ext: 'mp4',
  }
  const audio = { key: 'b'.repeat(64), kind: 'audio' as const, ext: 'm4a' }
  const detail = {
    ...catalog,
    formats: [video, audio],
    defaultAvailable: false,
  }
  function batch(keys: string[], previewId = randomUUID()) {
    const requests = keys.map((mediaFormatKey) => ({
      type: 'http',
      uris: [url],
      mediaFormatKey,
      requestId: randomUUID(),
      saveDir: dir,
    }))
    const options = Object.fromEntries(
      requests.map(({ requestId }) => [
        requestId,
        {
          previewId,
          mode: 'download',
          choice: { height: null, subtitles: [] },
        },
      ])
    )
    return { action: 'prepare', requests, options }
  }
  it.each([true, false])(
    'uses the same default key before or after preview completes (cached=%s)',
    async (cached) => {
      const f = fixture(false),
        q = f.start()
      const id = randomUUID(),
        previewId = randomUUID()
      const compact = {
        ...detail,
        defaultAvailable: true,
        defaultFormatKey: video.key,
      }
      f.deps.tool.inspect.mockResolvedValue(compact)
      if (cached)
        await q.preview({
          action: 'inspect',
          id: previewId,
          url,
          explicit: false,
          includeFormats: true,
        })
      await q.handle({
        action: 'prepare',
        requests: [{ type: 'http', requestId: id, uris: [url], saveDir: dir }],
        options: {
          [id]: {
            previewId,
            mode: 'download',
            choice: { height: null, subtitles: [] },
          },
        },
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(f.deps.tool.inspect).toHaveBeenCalledTimes(1)
      expect(f.deps.create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requestId: id, mediaFormatKey: video.key })
      )
      expect(f.deps.create.mock.calls[0][0]).not.toHaveProperty('mediaHeight')
    }
  )

  it('does not let a stale compact key choose a different format on a preview cache miss', async () => {
    const f = fixture(false),
      q = f.start(),
      id = randomUUID()
    f.deps.tool.inspect.mockResolvedValue({
      ...detail,
      defaultAvailable: true,
      defaultFormatKey: video.key,
    })
    await q.handle({
      action: 'prepare',
      requests: [{ type: 'http', requestId: id, uris: [url], saveDir: dir }],
      options: {
        [id]: {
          mode: 'download',
          choice: { height: 720, formatKey: 'c'.repeat(64), subtitles: [] },
        },
      },
    })
    await vi.advanceTimersByTimeAsync(65000)
    expect(f.deps.create).not.toHaveBeenCalled()
    expect(await q.handle({ action: 'list', catalogId: id })).toMatchObject([
      { phase: 'ready', choice: null, deadline: null },
    ])
  })

  it('requires an explicit entry for identical heights and validates the key, height and subtitles together', async () => {
    const f = fixture(),
      q = f.start()
    const first = { ...video, entry: { index: 1, title: 'First' } }
    const second = {
      ...video,
      key: 'f'.repeat(64),
      entry: { index: 2, title: 'Second' },
    }
    f.deps.tool.inspect.mockResolvedValue({
      ...detail,
      formats: [first, second, audio],
      defaultFormatKey: undefined,
    })
    const id = await f.prepare(q)
    await vi.advanceTimersByTimeAsync(65000)
    for (const choice of [
      { height: null, subtitles: [] },
      { height: 720, subtitles: [] },
      { formatKey: second.key, height: 360, subtitles: [] },
      { formatKey: audio.key, height: null, subtitles: ['manual:en'] },
      {
        formatKey: first.key,
        height: 720,
        subtitles: ['manual:en', 'manual:en'],
      },
      { formatKey: '0'.repeat(64), height: 720, subtitles: [] },
    ])
      await expect(q.handle({ action: 'confirm', id, choice })).rejects.toThrow(
        'Selection no longer available'
      )
    expect(f.deps.create).not.toHaveBeenCalled()
    await q.handle({
      action: 'confirm',
      id,
      choice: { formatKey: second.key, height: 720, subtitles: [] },
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(f.deps.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ mediaFormatKey: second.key })
    )
  })

  it('keeps exact outputs distinct and a replay idempotent, without copying the cover to each task', async () => {
    const f = fixture(),
      q = f.start(),
      id = randomUUID()
    f.deps.tool.inspect.mockResolvedValue({
      ...detail,
      cover: 'data:image/png;base64,AAAA',
    })
    await q.preview({ action: 'inspect', id, url, explicit: true })
    const action = batch([video.key, audio.key], id)
    await q.handle(action)
    await q.handle(action)
    expect(f.tasks.getAll()).toHaveLength(2)
    expect(JSON.stringify(f.deps.records.read())).not.toContain('base64')
    await vi.advanceTimersByTimeAsync(50)
    expect(f.deps.tool.inspect).toHaveBeenCalledTimes(1)
    expect(
      f.deps.create.mock.calls.map(
        ([r]) => r.type === 'http' && r.mediaFormatKey
      )
    ).toEqual([video.key, audio.key])
    await q.handle(action)
    await vi.advanceTimersByTimeAsync(50)
    expect(f.deps.create).toHaveBeenCalledTimes(2)
  })
  it('rejects a mismatched row before adding any tasks', async () => {
    const f = fixture(),
      q = f.start(),
      id = randomUUID()
    f.deps.tool.inspect.mockResolvedValue(detail)
    await q.preview({ action: 'inspect', id, url, explicit: true })
    await expect(
      q.handle(batch([video.key, 'c'.repeat(64)], id))
    ).rejects.toThrow('no longer available')
    expect(f.tasks.getAll()).toHaveLength(0)
  })
  it('never starts a default format on a cache miss, and retries the original choice', async () => {
    const f = fixture(),
      q = f.start()
    const action = batch([audio.key])
    await q.handle(action)
    await vi.advanceTimersByTimeAsync(61000)
    expect(f.deps.create).not.toHaveBeenCalled()
    expect(await q.handle({ action: 'list' })).toMatchObject([
      { phase: 'failed', reason: 'format' },
    ])
    f.deps.tool.inspect.mockResolvedValue(detail)
    await q.handle({ action: 'retry', ids: [action.requests[0].requestId] })
    await vi.advanceTimersByTimeAsync(50)
    expect(f.deps.create).toHaveBeenCalledWith(
      expect.objectContaining({ mediaFormatKey: audio.key })
    )
  })
  it('lets the user remove waiting formats while the three workers are busy', async () => {
    const f = fixture(),
      q = f.start(),
      id = randomUUID()
    const formats = ['a', 'b', 'c', 'd'].map((key) => ({
      ...video,
      key: key.repeat(64),
    }))
    f.deps.tool.inspect.mockResolvedValue({ ...detail, formats })
    const gate = Promise.withResolvers<void>()
    const create = f.deps.create.getMockImplementation()!
    f.deps.create.mockImplementation(async (req) => {
      await gate.promise
      return create(req)
    })
    try {
      await q.preview({ action: 'inspect', id, url, explicit: true })
      const action = batch(
        formats.map((row) => row.key),
        id
      )
      await q.handle(action)
      await vi.advanceTimersByTimeAsync(5)
      q.discardTask(action.requests[3].requestId)
    } finally {
      gate.resolve()
    }
    await vi.advanceTimersByTimeAsync(50)
    expect(f.deps.create).toHaveBeenCalledTimes(3)
  })
})
