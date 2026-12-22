import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { sanitizeFinalizeFilename } from '@core/fs/finalize-path'
import type { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
import { refreshTorrentArtifact } from '@core/torrent/verified-torrent-artifact'
import { DownloadErrorCode } from '@shared/errors'
import { Events } from '@shared/protocol/events'
import {
  type BtStorageCommandResult,
  type BtStorageFailureReason,
  type BtStorageProgress,
  type BtStorageRequest,
  type BtStorageResult,
  type BtVerificationResult,
  btStorageRequestSchema,
} from '@shared/schemas/bt-storage'
import {
  type DownloadTask,
  TaskStatus,
  TransitionPhase,
} from '@shared/types/task'
import {
  canManageBtStorage,
  canRecheckBtStorage,
} from '@shared/types/task-actions'
import type { ReAddTaskDeps } from './actions/re-add-task'
import { reAddTask } from './actions/re-add-task'
import {
  acquireBtInfoHashAdmission,
  normalizeBtInfoHash,
  withBtOutputAdmissions,
} from './bt-duplicate-policy'
import { verifyBtFiles } from './bt-file-verifier'
import { hasReservedTaskOutput } from './bt-output-reservation'
import { btStoragePayload, getBtDirectStorageLayout } from './bt-storage-layout'
import { settleBtUpload } from './bt-upload-settlement'
import {
  checkStorageTree,
  confirmStorageMapping,
  finishStorageBinding,
  hasPendingStorage,
  storageLayout,
} from './native-bt-storage'
import { outputPathIdentity } from './output-path-identity'
import {
  collectTaskGids,
  pickPrimaryInstance,
  syncTerminalInstanceStatus,
} from './task-instance'

export interface BtStorageServiceDeps extends ReAddTaskDeps {
  authorizeRecheck?: (task: DownloadTask) => Promise<void>
  prepareStorageBinding?: (
    task: DownloadTask,
    mode: 'locate' | 'recheck' | 'move',
    members: readonly string[]
  ) => Promise<{ bindVerified(): Promise<void>; bindMoved(): Promise<void> }>
  authorizeOutputWrite?: (output: string) => Promise<void>
  runtime: Pick<
    DurableFinalizeRuntime,
    'commit' | 'withArtifactLease' | 'hasPendingFinalization'
  >
  /** Both roots and task-file cache rebasing share the same database transaction. */
  persistStorage(
    task: DownloadTask,
    sourceRoot: string,
    targetRoot: string
  ): Promise<void>
  authorizeDirectory(directory: string): Promise<string>
  verify?: typeof verifyBtFiles
}

class StorageFault extends Error {
  constructor(readonly reason: BtStorageFailureReason) {
    super(reason)
  }
}
class IncompleteFiles extends Error {
  constructor(readonly verification: BtVerificationResult) {
    super('incomplete')
  }
}

function overlaps(a: string, b: string): boolean {
  const relative = path.relative(a, b)
  return (
    !relative ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  )
}

interface StorageOperation {
  controller: AbortController
  cancellable: boolean
  ownsTask: boolean
}

/** Owns one quiesced BT task from verification through durable relocation. */
export class BtStorageService {
  private readonly running = new Map<string, StorageOperation>()
  constructor(private readonly deps: BtStorageServiceDeps) {}

  cancel(taskId: string): void {
    const running = this.running.get(taskId)
    if (running?.cancellable) running.controller.abort()
  }

  async run(
    raw: BtStorageRequest,
    admissionHeld = false
  ): Promise<BtStorageCommandResult> {
    const parsed = btStorageRequestSchema.safeParse(raw)
    if (!parsed.success) return { error: 'destination' }
    const request = parsed.data
    if (this.running.has(request.taskId)) return { error: 'busy' }
    const running = {
      controller: new AbortController(),
      cancellable: true,
      ownsTask: false,
    }
    this.running.set(request.taskId, running)
    try {
      const task = this.deps.taskManager.getById(request.taskId)
      if (
        !task ||
        !(request.mode === 'recheck'
          ? canRecheckBtStorage(task)
          : canManageBtStorage(task)) ||
        !task.infoHash
      )
        throw new StorageFault('unavailable')
      const directory = await this.deps.authorizeDirectory(
        request.mode === 'recheck'
          ? path.dirname(task.finalPath)
          : (request.directory ?? '')
      )
      const execute = () =>
        this.deps.runTaskMutation([task.id], () =>
          this.execute(request, directory, running, task.finalPath)
        )
      if (admissionHeld) return await execute()
      const release = await acquireBtInfoHashAdmission(task.infoHash)
      try {
        return await withBtOutputAdmissions(
          request.mode === 'move'
            ? [directory, path.dirname(task.finalPath)]
            : [directory],
          execute
        )
      } finally {
        release()
      }
    } catch (error) {
      if (running.controller.signal.aborted) return { error: 'cancelled' }
      this.deps.log.warn(
        { taskId: request.taskId, error },
        'BT storage operation failed'
      )
      return { error: error instanceof StorageFault ? error.reason : 'failed' }
    } finally {
      const current = this.deps.taskManager.getById(request.taskId)
      if (
        running.ownsTask &&
        current?.storageOperation &&
        !hasPendingStorage(current)
      ) {
        const settled = { ...current }
        delete settled.storageOperation
        this.deps.taskManager.set(settled.id, settled)
        this.deps.publishTaskUpdateNow()
      }
      this.running.delete(request.taskId)
    }
  }

  private async execute(
    request: ReturnType<typeof btStorageRequestSchema.parse>,
    directory: string,
    running: StorageOperation,
    expectedPath: string
  ): Promise<BtStorageResult> {
    const deps = this.deps
    const original = structuredClone(deps.taskManager.getById(request.taskId))
    if (
      !original ||
      !(request.mode === 'recheck'
        ? canRecheckBtStorage(original)
        : canManageBtStorage(original)) ||
      !original.torrentMetaPath
    )
      throw new StorageFault('unavailable')
    if (await deps.runtime.hasPendingFinalization(original.id))
      throw new StorageFault('busy')
    if (original.finalPath !== expectedPath)
      throw new StorageFault('unavailable')
    if (request.mode === 'recheck' && deps.authorizeRecheck)
      await deps.authorizeRecheck(original)
    else if (request.mode !== 'locate')
      await deps.authorizeTaskWrite?.(original)
    if (request.mode === 'move') await deps.authorizeTaskRemoval?.(original)
    if ((await deps.authorizeDirectory(directory)) !== directory)
      throw new StorageFault('destination')
    const metadata = await refreshTorrentArtifact(
      original,
      await deps.torrentMetaStore.read(original.torrentMetaPath),
      deps.adapter,
      deps.torrentMetaStore
    )
    const { layout, filePaths, verificationReady } = await storageLayout(
      original,
      metadata
    )
    if (layout.infoHash !== normalizeBtInfoHash(original.infoHash ?? ''))
      throw new StorageFault('unavailable')
    const sourcePath = original.finalPath || original.diskPath
    if (
      !sourcePath ||
      outputPathIdentity(sourcePath) ===
        outputPathIdentity(path.parse(sourcePath).root)
    )
      throw new StorageFault('destination')
    // Authorize the old root too: Server must not move/read outside its current policy.
    const source =
      request.mode === 'locate'
        ? sourcePath
        : path.join(
            await deps.authorizeDirectory(path.dirname(sourcePath)),
            path.basename(sourcePath)
          )
    const name =
      request.mode === 'recheck' ? path.basename(source) : (request.name ?? '')
    if (
      !name ||
      name !== sanitizeFinalizeFilename(name) ||
      name === '.' ||
      name === '..'
    )
      throw new StorageFault('destination')
    const target = path.join(directory, name)
    await deps.authorizeOutputWrite?.(target)
    const sourceIdentity = outputPathIdentity(source)
    const targetIdentity = outputPathIdentity(target)
    if (
      request.mode !== 'recheck' &&
      sourceIdentity !== targetIdentity &&
      (overlaps(sourceIdentity, targetIdentity) ||
        overlaps(targetIdentity, sourceIdentity))
    )
      throw new StorageFault('destination')
    if (request.mode === 'move' && sourceIdentity === targetIdentity)
      throw new StorageFault('destination')
    if (
      hasReservedTaskOutput(
        deps.taskManager.getAll(),
        request.mode === 'move' ? [source, target] : [target],
        original.id
      )
    )
      throw new StorageFault('conflict')
    if (request.mode === 'move') {
      const occupied = await lstat(target).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return null
      })
      if (occupied) throw new StorageFault('destination')
    }
    const active = await deps.adapter.listActiveAndWaiting()
    const gids = collectTaskGids(original)
    if (
      active.some(
        (entry) =>
          entry.infoHash?.toLowerCase() === layout.infoHash &&
          !gids.has(entry.gid)
      )
    )
      throw new StorageFault('conflict')
    if (!pickPrimaryInstance(original.instances))
      throw new StorageFault('unavailable')
    running.controller.signal.throwIfAborted()
    running.ownsTask = true
    deps.taskManager.set(original.id, { ...original, storageOperation: true })
    deps.publishTaskUpdateNow()
    const gid = original.engineTaskId
    const native = deps.adapter.btStorage
    const owners = active.filter((entry) => gids.has(entry.gid))
    if (
      owners.some(
        (entry) =>
          entry.gid !== gid || entry.infoHash?.toLowerCase() !== layout.infoHash
      )
    )
      throw new StorageFault('engine')
    let live = false
    try {
      live = !!gid && !!native && (await native.pause(gid, layout.infoHash))
      if (!live && owners.length) throw new StorageFault('engine')
    } catch {
      throw new StorageFault('engine')
    }
    const stopped = structuredClone(original)
    stopped.storageOperation = true
    stopped.downloadSpeed = 0
    stopped.uploadSpeed = 0
    const direct = getBtDirectStorageLayout(original)
    const mapping = { source: sourcePath, target, multiFile: layout.multiFile }
    if (live && native) {
      stopped.status = TaskStatus.Paused
      for (const instance of stopped.instances)
        if (instance.gid === gid) instance.status = TaskStatus.Paused
      delete stopped.scheduling
      await deps.persistStorage(stopped, sourcePath, sourcePath)
      deps.publishTaskUpdateNow()
      if (!direct || direct.multiFile !== layout.multiFile)
        throw new StorageFault('unavailable')
      try {
        await native.bind(gid, layout.infoHash, mapping, true)
        await confirmStorageMapping(deps.adapter, gid, sourcePath, layout)
      } catch {
        throw new StorageFault('engine')
      }
    } else {
      // A historical result owns no writer. Leave the row and its proofs
      // intact until the user explicitly requests a new transfer.
      const upload = await deps.adapter.getUploadLength(gid).catch(() => 0)
      settleBtUpload(stopped, upload, false)
    }
    const selected = new Set(stopped.bt?.selectedFiles)
    const subset =
      selected.size > 0 &&
      layout.files.some(
        (file) => !file.padding && !selected.has(file.fileIndex)
      )
    const selectedCheck = subset && request.mode === 'recheck'
    const useEngineCheck = live && request.mode === 'recheck' && !subset
    // A live binding changes every output path. A selection-only proof can
    // authorize offline publication, but never a whole-torrent engine rebind.
    const requireFullProof = live && subset && request.mode !== 'recheck'
    if (!verificationReady && !useEngineCheck)
      throw new StorageFault('unavailable')

    const progress = (
      phase: BtStorageProgress['phase'],
      checkedPieces = 0,
      totalPieces = 0
    ) =>
      deps.eventBus.emit(Events.BtStorageProgress, {
        taskId: stopped.id,
        phase,
        cancellable: running.cancellable,
        checkedPieces,
        totalPieces,
      } satisfies BtStorageProgress)
    const verify = async (payloadPath: string) => {
      progress('checking')
      if (
        (await deps.authorizeDirectory(path.dirname(payloadPath))) !==
        path.dirname(payloadPath)
      )
        throw new StorageFault('destination')
      if (request.mode === 'move' || useEngineCheck)
        await checkStorageTree(
          payloadPath,
          layout,
          request.mode === 'move',
          running.controller.signal
        )
      running.controller.signal.throwIfAborted()
      if (useEngineCheck) {
        // The native check owns its bitmap transaction once admitted.
        running.cancellable = false
        progress('checking')
      }
      const result =
        useEngineCheck && native
          ? await native.recheck(gid, layout.infoHash, (checked, total) =>
              progress('checking', checked, total)
            )
          : await (deps.verify ?? verifyBtFiles)({
              metadata,
              filePaths,
              payloadPath,
              selectedFiles: requireFullProof
                ? undefined
                : stopped.bt?.selectedFiles,
              signal: running.controller.signal,
              onProgress: (checked, total) =>
                progress('checking', checked, total),
            })
      if (
        (await deps.authorizeDirectory(path.dirname(payloadPath))) !==
        path.dirname(payloadPath)
      )
        throw new StorageFault('destination')
      running.controller.signal.throwIfAborted()
      if (live) await native?.assertPaused(gid, layout.infoHash)
      if (!result.complete) throw new IncompleteFiles(result)
      return result
    }
    const candidate = structuredClone(stopped)
    candidate.saveDir = directory
    candidate.diskPath = target
    candidate.finalPath = target
    candidate.finalName = name
    candidate.filename = name
    if (request.mode !== 'recheck') candidate.name = name
    candidate.status = live ? TaskStatus.Paused : TaskStatus.Completed
    candidate.progress = 1
    candidate.downloadedBytes = candidate.totalBytes
    candidate.sizeWhenDone = candidate.totalBytes
    candidate.transitionPhase = TransitionPhase.Idle
    candidate.errorCode = null
    candidate.errorMessage = null
    candidate.errorDetailKey = null
    candidate.errorDetailParams = null
    candidate.updatedAt = Date.now()
    if (!live) syncTerminalInstanceStatus(candidate, TaskStatus.Completed)
    const primary = pickPrimaryInstance(candidate.instances)
    if (!primary) throw new StorageFault('unavailable')
    primary.diskPath = target
    primary.progress = 100
    primary.downloadedBytes = primary.totalBytes
    primary.transitionPhase = TransitionPhase.Idle
    primary.payload = {
      ...primary.payload,
      ...btStoragePayload({
        version: 2,
        strategy: 'direct',
        torrentRootName: layout.torrentRootName,
        multiFile: layout.multiFile,
        finalized: true,
        ...(filePaths ? { filePaths } : {}),
      }),
    }
    // Failed output reservations are not permissions to delete earlier locations.
    delete primary.payload.btOutputReservation
    delete primary.payload.btOutputReservations
    const pending = live && sourcePath !== target && request.mode !== 'recheck'
    if (pending) primary.payload.pendingStorageBinding = { gid, ...mapping }
    const bindEngine = async () => {
      if (!pending) return
      const committed = structuredClone(candidate)
      await deps.authorizeTaskWrite?.(committed)
      await finishStorageBinding(
        committed,
        deps.adapter,
        deps.torrentMetaStore,
        layout
      )
      await deps.persistStorage(committed, target, target)
      delete primary.payload.pendingStorageBinding
    }
    let verification!: BtVerificationResult
    try {
      if (selectedCheck) {
        // A local subset check says nothing about the remaining pieces.
        // Retain the original totals, layout, and completion state.
        await deps.runtime.withArtifactLease(stopped.id, async () => {
          verification = await verify(target)
        })
        return {
          taskId: stopped.id,
          path: sourcePath,
          verification,
          resumed: false,
        }
      }
      const binding = await deps.prepareStorageBinding?.(
        candidate,
        request.mode,
        layout.files
          .filter(
            (f) =>
              !f.padding &&
              (requireFullProof || !selected.size || selected.has(f.fileIndex))
          )
          .map((file) =>
            file.pathInsideRoot
              ? path.join(target, file.pathInsideRoot)
              : target
          )
      )
      if (request.mode === 'move') {
        await deps.runtime.commit({
          task: candidate,
          occurrence: null,
          sourcePath: source,
          targetPath: target,
          metadataOps: [],
          contributors: [],
          postDeliveries: [],
          fileRebase: { sourceRoot: sourcePath, targetRoot: target },
          verifySource: async () => {
            verification = await verify(source)
            await binding?.bindVerified()
            running.controller.signal.throwIfAborted()
            running.cancellable = false
            progress('moving')
          },
          onCommitted: () =>
            deps.taskManager.set(candidate.id, structuredClone(candidate)),
        })
        await binding?.bindMoved()
        if (pending)
          await deps.runtime.withArtifactLease(candidate.id, bindEngine)
      } else {
        await deps.runtime.withArtifactLease(stopped.id, async () => {
          verification = await verify(target)
          running.controller.signal.throwIfAborted()
          running.cancellable = false
          await binding?.bindVerified()
          await deps.persistStorage(candidate, sourcePath, target)
          await bindEngine()
        })
      }
    } catch (error) {
      if (!(error instanceof IncompleteFiles)) throw error
      if (request.mode === 'recheck' && !live && !selectedCheck) {
        const failed = structuredClone(stopped)
        failed.status = TaskStatus.Error
        syncTerminalInstanceStatus(failed, TaskStatus.Error)
        failed.errorCode = DownloadErrorCode.ChecksumMismatch
        failed.errorDetailKey = 'task.storage.incomplete'
        failed.errorDetailParams = null
        await deps.persistStorage(failed, sourcePath, sourcePath)
        deps.publishTaskUpdateNow()
      }
      return {
        taskId: stopped.id,
        path: sourcePath,
        verification: error.verification,
        resumed: false,
      }
    }
    deps.eventBus.emit(Events.TaskFilesUpdated, { taskId: candidate.id })
    deps.publishTaskUpdateNow()
    const result: BtStorageResult = {
      taskId: candidate.id,
      path: target,
      verification,
      resumed: false,
    }
    if (request.resume) {
      progress('resuming')
      try {
        if (live && native) {
          await deps.authorizeTaskWrite?.(candidate)
          await native.assertPaused(gid, layout.infoHash)
          await deps.adapter.resumeTask(gid)
          candidate.status = TaskStatus.Seeding
          primary.status = TaskStatus.Seeding
          await deps.persistStorage(candidate, target, target)
          deps.publishTaskUpdateNow()
        } else {
          await reAddTask(candidate.id, deps)
        }
        result.resumed = true
      } catch (error) {
        deps.log.warn(
          { taskId: candidate.id, error },
          'BT storage changed but resuming failed'
        )
        result.resumeFailed = true
      }
    }
    return result
  }
}

/** Desktop canonicalizes selected parent aliases; Server supplies its policy instead. */
export async function authorizeBtDirectory(directory: string): Promise<string> {
  if (!path.isAbsolute(directory) || directory.includes('\0'))
    throw new StorageFault('destination')
  const canonical = await realpath(directory)
  if (!(await lstat(canonical)).isDirectory())
    throw new StorageFault('destination')
  return canonical
}
