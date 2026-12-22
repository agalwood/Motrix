// @vitest-environment node
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import { EventBus } from '@core/events/event-bus'
import type { Logger } from '@core/logger'
import type { DurableFinalizeArtifactInput } from '@core/session/durable-finalize-runtime'
import {
  makeDefaultBtExtension,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import { storageTorrent } from '@test-utils/bt-storage'
import { makeDownloadTask } from '@test-utils/task'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseBtFileLayout } from './bt-storage-layout'
import {
  authorizeBtDirectory,
  BtStorageService,
  type BtStorageServiceDeps,
} from './bt-storage-service'
import { checkStorageTree, confirmStorageMapping } from './native-bt-storage'
import { TaskManager } from './task-manager'

describe('BT storage operations', () => {
  let root: string
  const metadata = storageTorrent([{ name: 'file', data: 'abcdefgh' }])
  beforeEach(async () => {
    root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'motrix-bt-storage-'))
    )
    await mkdir(path.join(root, 'old'))
    await mkdir(path.join(root, 'new'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function setup(status = TaskStatus.Completed) {
    const source = path.join(root, 'old', 'file')
    const target = path.join(root, 'new', 'file')
    await writeFile(source, 'abcdefgh')
    const task = makeDownloadTask({
      id: 'seed',
      type: TaskType.Bt,
      kind: TaskKind.Bt,
      status,
      engineTaskId: '0123456789abcdef',
      saveDir: path.dirname(source),
      diskPath: source,
      finalPath: source,
      finalName: 'file',
      name: 'display name',
      torrentMetaPath: path.join(root, 'metadata.torrent'),
      infoHash: (await parseBtFileLayout(metadata)).infoHash,
      createdAt: 42,
      finishedAt: 43,
      progress: 1,
      totalBytes: 8,
      downloadedBytes: 8,
      uploadedBytes: 20,
      bt: makeDefaultBtExtension({ selectedFiles: [0] }),
      instances: [
        {
          instanceId: 'instance',
          motrixId: 'seed',
          gid: '0123456789abcdef',
          phase: TaskInstancePhase.BtDownload,
          status,
          diskPath: source,
          transitionPhase: TransitionPhase.Idle,
          progress: 1,
          totalBytes: 8,
          downloadedBytes: 8,
          uploadedBytes: 20,
          uris: [],
          uriHash: null,
          payload: {},
          createdAt: 42,
          updatedAt: 43,
        },
      ],
    })
    const taskManager = new TaskManager()
    taskManager.add(task)
    const adapter = {
      listActiveAndWaiting: vi.fn(async () => []),
      forceRemoveTask: vi.fn(async () => {}),
      removeDownloadResult: vi.fn(async () => {}),
      getUploadLength: vi.fn(async () => 20),
      addTorrent: vi.fn(async () => 'fedcba9876543210'),
      getTaskStatus: vi.fn(async () => null),
    }
    const saved: unknown[] = []
    const deps: BtStorageServiceDeps = {
      taskManager,
      adapter: adapter as unknown as EngineAdapter,
      eventBus: new EventBus(),
      log: {
        warn: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      } as unknown as Logger,
      torrentMetaStore: {
        read: async () => metadata,
        persist: vi.fn(),
        remove: vi.fn(),
      },
      persistTask: vi.fn(async () => {}),
      persistStorage: vi.fn(async (next, sourceRoot, targetRoot) => {
        saved.push({ task: structuredClone(next), sourceRoot, targetRoot })
        taskManager.set(next.id, structuredClone(next))
      }),
      publishTaskUpdate: vi.fn(),
      publishTaskUpdateNow: vi.fn(),
      runTaskMutation: async (_ids, operation) => operation(),
      authorizeDirectory: authorizeBtDirectory,
      createEngineTaskId: () => 'fedcba9876543210',
      runtime: {
        hasPendingFinalization: vi.fn(async () => false),
        withArtifactLease: vi.fn(async (_id, operation) => operation()),
        commit: vi.fn(async (input: DurableFinalizeArtifactInput) => {
          await input.verifySource?.()
          await rename(input.sourcePath, input.targetPath)
          input.onCommitted?.()
          return {
            journalId: 'journal',
            targetPath: input.targetPath,
            targetIdentity: {
              kind: 'file' as const,
              size: 8,
              sha256: 'sha',
              platformFileId: 'id',
            },
          }
        }),
      },
    }
    return {
      service: new BtStorageService(deps),
      deps,
      task,
      source,
      target,
      adapter,
      saved,
    }
  }

  async function nativeSetup(status = TaskStatus.Seeding) {
    const fixture = await setup(status)
    const { task, source, deps } = fixture
    task.instances[0].payload.btStorageLayout = {
      version: 2,
      strategy: 'direct',
      multiFile: false,
      torrentRootName: 'file',
      finalized: true,
    }
    deps.taskManager.set(task.id, task)
    let mapped = source
    const native = {
      pause: vi.fn(async () => true),
      assertPaused: vi.fn(async () => {}),
      bind: vi.fn(
        async (
          _gid: string,
          _hash: string,
          binding: { target: string },
          preflight: boolean
        ) => {
          if (!preflight) mapped = binding.target
        }
      ),
      recheck: vi.fn(async () => ({
        complete: true,
        validPieces: 2,
        checkedPieces: 2,
        totalPieces: 2,
        missingFiles: [],
        invalidFiles: [],
      })),
    }
    const resume = vi.fn(async () => {})
    Object.assign(deps.adapter, {
      btStorage: native,
      resumeTask: resume,
      listActiveAndWaiting: async () => [
        { gid: task.engineTaskId, infoHash: task.infoHash },
      ],
      getTaskFiles: async () => [{ index: 0, path: mapped, selected: true }],
    })
    return { ...fixture, native, resume }
  }

  it('moves, renames and resumes a live owner only after a durable native binding', async () => {
    const { service, task, source, target, deps, native, adapter, resume } =
      await nativeSetup()
    const next = path.join(path.dirname(target), 'renamed.bin')
    const result = await service.run({
      taskId: task.id,
      mode: 'move',
      directory: path.dirname(target),
      name: 'renamed.bin',
      resume: true,
    })
    expect(result).toMatchObject({ path: next, resumed: true })
    expect(native.bind).toHaveBeenNthCalledWith(
      1,
      task.engineTaskId,
      task.infoHash,
      { source, target: next, multiFile: false },
      true
    )
    expect(native.bind).toHaveBeenNthCalledWith(
      2,
      task.engineTaskId,
      task.infoHash,
      { source, target: next, multiFile: false },
      false
    )
    expect(deps.taskManager.getById(task.id)).toMatchObject({
      engineTaskId: task.engineTaskId,
      status: TaskStatus.Seeding,
      finalPath: next,
    })
    expect(
      deps.taskManager.getById(task.id)?.instances[0].payload
        .pendingStorageBinding
    ).toBeUndefined()
    expect(resume).toHaveBeenCalledWith(task.engineTaskId)
    expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
    expect(adapter.addTorrent).not.toHaveBeenCalled()
  })

  it('isolates a published move when the engine binding reply is lost', async () => {
    const { service, task, source, target, deps, native, adapter, resume } =
      await nativeSetup()
    native.bind
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('reply lost'))
    expect(
      await service.run({
        taskId: task.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'file',
        resume: true,
      })
    ).toMatchObject({ error: 'failed' })
    const pending = deps.taskManager.getById(task.id)
    expect(pending).toMatchObject({
      finalPath: target,
      storageOperation: true,
      status: TaskStatus.Paused,
    })
    expect(pending?.instances[0].payload.pendingStorageBinding).toEqual({
      source,
      target,
      gid: task.engineTaskId,
      multiFile: false,
    })
    expect(await readFile(target, 'utf8')).toBe('abcdefgh')
    expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
    expect(resume).not.toHaveBeenCalled()
  })

  it.each([TaskStatus.Paused, TaskStatus.Downloading])(
    'keeps a failed native check paused for %s',
    async (status) => {
      const { service, task, native, deps, adapter, resume } =
        await nativeSetup(status)
      deps.taskManager.set(task.id, { ...task, progress: 0.5 })
      native.recheck.mockResolvedValueOnce({
        complete: false,
        validPieces: 1,
        checkedPieces: 2,
        totalPieces: 2,
        missingFiles: [],
        invalidFiles: [],
      })
      expect(
        await service.run({ taskId: task.id, mode: 'recheck', resume: true })
      ).toMatchObject({
        verification: { complete: false, validPieces: 1 },
        resumed: false,
      })
      expect(deps.taskManager.getById(task.id)).toMatchObject({
        status: TaskStatus.Paused,
        engineTaskId: task.engineTaskId,
      })
      expect(native.recheck).toHaveBeenCalledOnce()
      expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
      expect(resume).not.toHaveBeenCalled()
    }
  )

  async function selectedSetup(live: boolean) {
    const fixture = await nativeSetup(
      live ? TaskStatus.Paused : TaskStatus.Completed
    )
    const { task, deps } = fixture
    const source = path.join(root, 'old', 'bundle')
    const target = path.join(root, 'new', 'bundle')
    const bytes = storageTorrent([
      { name: 'first', data: 'abcd' },
      { name: 'second', data: 'efgh' },
    ])
    await mkdir(source)
    await writeFile(path.join(source, 'first'), 'abcd')
    deps.torrentMetaStore.read = async () => bytes
    const layout = await parseBtFileLayout(bytes)
    task.infoHash = layout.infoHash
    task.finalPath = task.diskPath = task.instances[0].diskPath = source
    task.instances[0].payload.btStorageLayout = {
      version: 2,
      strategy: 'direct',
      multiFile: true,
      torrentRootName: 'bundle',
      finalized: !live,
    }
    deps.taskManager.set(task.id, task)
    if (!live)
      Object.assign(deps.adapter, {
        btStorage: undefined,
        listActiveAndWaiting: async () => [],
      })
    deps.adapter.getTaskFiles = async () =>
      layout.files.map((file, index) => ({
        index,
        selected: index === 0,
        size: 4,
        completedBytes: index === 0 ? 4 : 0,
        path: path.join(source, file.pathInsideRoot ?? ''),
      }))
    return { ...fixture, source, target, layout }
  }

  it('does not promote a selected-only proof to complete or bind a partial live payload', async () => {
    const { task, source, target, deps, service, native, resume } =
      await selectedSetup(true)
    deps.taskManager.set(task.id, {
      ...task,
      progress: 0.5,
      downloadedBytes: 4,
    })
    expect(
      await service.run({ taskId: task.id, mode: 'recheck', resume: true })
    ).toMatchObject({
      verification: { complete: true },
      resumed: false,
    })
    expect(deps.taskManager.getById(task.id)).toMatchObject({
      progress: 0.5,
      downloadedBytes: 4,
      status: TaskStatus.Paused,
    })
    expect(native.recheck).not.toHaveBeenCalled()
    deps.taskManager.set(task.id, { ...task, progress: 1 })
    expect(
      await service.run({
        taskId: task.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'bundle',
        resume: true,
      })
    ).toMatchObject({
      verification: { complete: false },
      resumed: false,
    })
    expect(native.bind.mock.calls.every((args) => args[3])).toBe(true)
    expect(resume).not.toHaveBeenCalled()
    expect(await readFile(path.join(source, 'first'), 'utf8')).toBe('abcd')
  })

  it('keeps completed selection-only moves available offline', async () => {
    const { task, target, service } = await selectedSetup(false)
    expect(
      await service.run({
        taskId: task.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'bundle',
      })
    ).toMatchObject({
      path: target,
      verification: { complete: true },
    })
    expect(await readFile(path.join(target, 'first'), 'utf8')).toBe('abcd')
  })

  it('never treats a padding path as authorization to move an adjacent real file', async () => {
    const { task, layout, deps, source } = await selectedSetup(true)
    layout.files[1].padding = true
    await writeFile(path.join(source, 'second'), 'user notes')
    await expect(
      confirmStorageMapping(deps.adapter, task.engineTaskId, source, layout)
    ).rejects.toThrow()
    await expect(
      checkStorageTree(source, layout, true, new AbortController().signal)
    ).rejects.toThrow()
    expect(await readFile(path.join(source, 'second'), 'utf8')).toBe(
      'user notes'
    )
  })

  it('rejects mapped output drift before touching either location', async () => {
    const { service, task, source, target, deps, native } = await nativeSetup()
    deps.adapter.getTaskFiles = async () => []
    expect(
      await service.run({
        taskId: task.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'file',
      })
    ).toEqual({ error: 'engine' })
    expect(native.bind).toHaveBeenCalledOnce()
    expect(await readFile(source, 'utf8')).toBe('abcdefgh')
    expect(deps.runtime.commit).not.toHaveBeenCalled()
  })

  it('locates already moved files even when the old parent disappeared', async () => {
    const { service, task, source, target, deps, adapter } = await setup()
    await rename(source, target)
    await rm(path.dirname(source), { recursive: true })
    deps.authorizeTaskWrite = vi.fn(async () => {
      throw new Error('old path unavailable')
    })
    deps.authorizeOutputWrite = vi.fn(async () => {})
    const result = await service.run({
      taskId: task.id,
      mode: 'locate',
      directory: path.dirname(target),
      name: 'file',
    })
    expect(result).toMatchObject({
      path: target,
      verification: { complete: true },
      resumed: false,
    })
    expect(deps.authorizeTaskWrite).not.toHaveBeenCalled()
    expect(deps.authorizeOutputWrite).toHaveBeenCalledWith(target)
    expect(deps.taskManager.getById(task.id)).toMatchObject({
      id: task.id,
      createdAt: 42,
      finishedAt: 43,
      finalPath: target,
      diskPath: target,
      uploadedBytes: 20,
    })
    expect(deps.taskManager.getById(task.id)?.storageOperation).toBeUndefined()
    expect(adapter.addTorrent).not.toHaveBeenCalled()
    expect(deps.runtime.commit).not.toHaveBeenCalled()
  })

  it('moves through the durable runtime and retains identity and upload accounting when reseeding', async () => {
    const { service, task, source, target, deps, adapter } = await setup(
      TaskStatus.Seeding
    )
    const result = await service.run({
      taskId: task.id,
      mode: 'move',
      directory: path.dirname(target),
      name: 'file',
      resume: true,
    })
    expect(result).toMatchObject({ resumed: true, path: target })
    expect(await readFile(target, 'utf8')).toBe('abcdefgh')
    await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(deps.runtime.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        occurrence: null,
        fileRebase: { sourceRoot: source, targetRoot: target },
      })
    )
    expect(adapter.addTorrent).toHaveBeenCalledWith(
      expect.objectContaining({
        checkIntegrity: true,
        preserveExistingFiles: true,
        outputRoot: path.dirname(target),
      })
    )
    expect(deps.taskManager.getById(task.id)).toMatchObject({
      createdAt: 42,
      uploadedBytes: 20,
      status: TaskStatus.Seeding,
    })
  })

  it('resolves a selected source-parent alias before native movement', async () => {
    const { service, task, source, target, deps } = await setup()
    const alias = path.join(root, 'alias')
    await symlink(path.dirname(source), alias)
    const aliasedPath = path.join(alias, 'file')
    const owner = structuredClone(task)
    owner.finalPath = owner.diskPath = aliasedPath
    owner.saveDir = alias
    owner.instances[0].diskPath = aliasedPath
    deps.taskManager.set(owner.id, owner)
    expect(
      await service.run({
        taskId: owner.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'file',
      })
    ).toMatchObject({ path: target })
    expect(deps.runtime.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        sourcePath: source,
        fileRebase: { sourceRoot: aliasedPath, targetRoot: target },
      })
    )
    expect(await readFile(target, 'utf8')).toBe('abcdefgh')
  })

  it('never replaces an occupied destination', async () => {
    const { service, task, source, target, deps, adapter } = await setup()
    await writeFile(target, 'unrelated')
    expect(
      await service.run({
        taskId: task.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'file',
      })
    ).toEqual({ error: 'destination' })
    expect(await readFile(target, 'utf8')).toBe('unrelated')
    expect(await readFile(source, 'utf8')).toBe('abcdefgh')
    expect(deps.runtime.commit).not.toHaveBeenCalled()
    expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
  })

  it.each(['move', 'locate'] as const)(
    'rejects another reserved payload path for %s',
    async (mode) => {
      const { service, task, target, deps, adapter } = await setup()
      deps.taskManager.add(
        makeDownloadTask({
          id: 'other',
          finalPath: target,
          status: TaskStatus.Queued,
        })
      )
      expect(
        await service.run({
          taskId: task.id,
          mode,
          directory: path.dirname(target),
          name: 'file',
          resume: true,
        })
      ).toEqual({ error: 'conflict' })
      expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
      expect(adapter.addTorrent).not.toHaveBeenCalled()
    }
  )

  it.each(['move', 'locate'] as const)(
    'preserves an unrelated adjacent file for %s',
    async (mode) => {
      const { service, task, target, adapter } = await setup()
      if (mode === 'locate') await writeFile(target, 'abcdefgh')
      await writeFile(`${target}.aria2`, 'unrelated content')
      expect(
        await service.run({
          taskId: task.id,
          mode,
          directory: path.dirname(target),
          name: 'file',
          resume: false,
        })
      ).toMatchObject({ path: target, verification: { complete: true } })
      expect(await readFile(`${target}.aria2`, 'utf8')).toBe(
        'unrelated content'
      )
      expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
    }
  )

  it('leaves unrelated neighboring files intact during recheck', async () => {
    const { service, task, source } = await setup()
    await writeFile(`${source}.aria2`, 'owned checkpoint')
    expect(
      await service.run({ taskId: task.id, mode: 'recheck' })
    ).toMatchObject({ verification: { complete: true } })
    expect(await readFile(`${source}.aria2`, 'utf8')).toBe('owned checkpoint')
  })

  it('locates the verified target without touching adjacent files or a source alias', async () => {
    const { service, task, source, target, adapter } = await setup()
    await rename(source, target)
    await symlink(target, source)
    await writeFile(`${target}.aria2`, 'unrelated content')
    expect(
      await service.run({
        taskId: task.id,
        mode: 'locate',
        directory: path.dirname(target),
        name: 'file',
        resume: false,
      })
    ).toMatchObject({ path: target, verification: { complete: true } })
    expect(await readFile(`${target}.aria2`, 'utf8')).toBe('unrelated content')
    expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
  })

  it('reserves the payload of an older single-file storage layout', async () => {
    const { service, task, target, deps, adapter } = await setup()
    const owner = structuredClone(task)
    owner.id = 'older'
    owner.engineTaskId = 'older-gid'
    owner.saveDir = path.dirname(target)
    owner.finalPath = owner.diskPath = target
    owner.instances[0].motrixId = owner.id
    owner.instances[0].gid = owner.engineTaskId
    owner.instances[0].diskPath = target
    owner.instances[0].payload.btStorageLayout = {
      version: 1,
      strategy: 'indexed-staging',
      workspacePath: path.join(owner.saveDir, '.motrix', 'a'.repeat(20)),
      payloadEntry: 'p',
      torrentRootName: 'file',
      multiFile: false,
    }
    deps.taskManager.add(owner)
    expect(
      await service.run({
        taskId: task.id,
        mode: 'locate',
        directory: path.dirname(target),
        name: 'file',
        resume: true,
      })
    ).toEqual({ error: 'conflict' })
    expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
  })

  it('leaves both locations intact when the new files fail verification', async () => {
    const { service, task, source, target, deps, adapter } = await setup()
    await writeFile(target, 'wrong!!!')
    const result = await service.run({
      taskId: task.id,
      mode: 'locate',
      directory: path.dirname(target),
      name: 'file',
      resume: true,
    })
    expect(result).toMatchObject({
      verification: { complete: false },
      path: source,
      resumed: false,
    })
    expect(deps.taskManager.getById(task.id)?.finalPath).toBe(source)
    expect(await readFile(target, 'utf8')).toBe('wrong!!!')
    expect(adapter.addTorrent).not.toHaveBeenCalled()
  })

  it('keeps the new location after an engine admission failure', async () => {
    const { service, task, target, deps, adapter } = await setup()
    adapter.addTorrent.mockRejectedValue(new Error('offline'))
    const result = await service.run({
      taskId: task.id,
      mode: 'move',
      directory: path.dirname(target),
      name: 'file',
      resume: true,
    })
    expect(result).toMatchObject({
      resumeFailed: true,
      resumed: false,
      path: target,
    })
    expect(deps.taskManager.getById(task.id)?.finalPath).toBe(target)
    expect(await readFile(target, 'utf8')).toBe('abcdefgh')
  })

  it('verifies historical files without dropping the engine history', async () => {
    const { service, task, target, adapter } = await setup()
    adapter.forceRemoveTask.mockRejectedValue(
      new Error('cannot remove stopped download')
    )
    await writeFile(target, 'abcdefgh')
    expect(
      await service.run({
        taskId: task.id,
        mode: 'locate',
        directory: path.dirname(target),
        name: 'file',
      })
    ).toMatchObject({ path: target, verification: { complete: true } })
    expect(adapter.removeDownloadResult).not.toHaveBeenCalled()
    expect(adapter.forceRemoveTask).not.toHaveBeenCalled()
  })

  it('does not verify or move until the old engine owner is drained', async () => {
    const { service, task, target, deps } = await setup(TaskStatus.Seeding)
    deps.adapter.listActiveAndWaiting = async () => [
      { gid: task.engineTaskId, infoHash: task.infoHash ?? undefined },
    ]
    expect(
      await service.run({
        taskId: task.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'file',
      })
    ).toEqual({ error: 'engine' })
    expect(deps.runtime.commit).not.toHaveBeenCalled()
    expect(deps.taskManager.getById(task.id)?.storageOperation).toBeUndefined()
  })

  it('rejects another task reserving a destination ancestor', async () => {
    const { service, task, target, deps } = await setup()
    deps.taskManager.add(
      makeDownloadTask({ id: 'other', finalPath: path.dirname(target) })
    )
    expect(
      await service.run({
        taskId: task.id,
        mode: 'locate',
        directory: path.dirname(target),
        name: 'file',
      })
    ).toEqual({ error: 'conflict' })
  })

  it('reports a failed recheck without starting repair downloads', async () => {
    const { service, task, source, deps, adapter } = await setup()
    await writeFile(source, 'broken!!')
    expect(
      await service.run({ taskId: task.id, mode: 'recheck', resume: true })
    ).toMatchObject({ verification: { complete: false }, resumed: false })
    expect(deps.taskManager.getById(task.id)?.status).toBe(TaskStatus.Error)
    expect(adapter.addTorrent).not.toHaveBeenCalled()
  })

  it('cancels before filesystem publication and clears transient busy state', async () => {
    const { service, task, target, deps } = await setup()
    deps.verify = vi.fn(async (input) => {
      service.cancel(task.id)
      input.signal?.throwIfAborted()
      throw new Error('unreachable')
    })
    expect(
      await service.run({
        taskId: task.id,
        mode: 'move',
        directory: path.dirname(target),
        name: 'file',
      })
    ).toEqual({ error: 'cancelled' })
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(deps.taskManager.getById(task.id)?.storageOperation).toBeUndefined()
  })
})
