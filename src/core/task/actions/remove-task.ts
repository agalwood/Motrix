import path from 'node:path'
import { isNotFoundError } from '@core/engine/aria2/error-utils'
import {
  getLegacyHttpBindingInput,
  hasLegacyImport,
} from '@core/legacy-import/legacy-task-policy'
import {
  matchesSubtitleFile,
  type SubtitleFile,
} from '@core/media/subtitle-files'
import {
  removeTorrentArtifact,
  verifiedTorrentRecord,
} from '@core/torrent/verified-torrent-artifact'
import { AppError, ErrorCode } from '@shared/errors'
import { manifestToEngineTorrent } from '@shared/lib/torrent-manifest'
import { Events } from '@shared/protocol/events'
import { legacyBtActivationSchema } from '@shared/schemas/legacy-bt-activation'
import { mediaSelectionPhase } from '@shared/types/media-selection-task'
import {
  type DownloadTask,
  TaskInstancePhase,
  TaskStatus,
  TaskType,
} from '@shared/types/task'
import { isMediaKind, isStoppedTaskStatus } from '@shared/types/task-actions'
import type {
  TaskInstanceRow,
  TaskRow,
  TaskWithInstances,
} from '../../session/motrix-database'
import type { SessionManager } from '../../session/session-manager'
import {
  withMagnetCleanupQuarantined,
  withMagnetCleanupTombstoneHidden,
} from '../../torrent/magnet-cleanup-quarantine'
import type { MagnetTracker } from '../../torrent/magnet-tracker'
import { getBtOutputReservations } from '../bt-output-reservation'
import {
  getBtDirectStorageLayout,
  parseBtFileLayout,
} from '../bt-storage-layout'
import type { FileCleanupService } from '../file-cleanup-service'
import type { MediaMetaStore } from '../media-meta-store'
import { getMediaMetaPath } from '../media-task-files'
import { outputPathIdentity } from '../output-path-identity'
import type { TorrentMetaStore } from '../torrent-meta-store'
import { getTaskOrWarn, type TaskActionDeps } from './shared'

export interface RemoveTaskOptions {
  deleteWithFiles: boolean
}

export interface RemoveTaskDeps extends TaskActionDeps {
  runTaskMutation: NonNullable<TaskActionDeps['runTaskMutation']>
  taskPersistence: Pick<SessionManager, 'runExclusivePersistence'>
  fileCleanupService: FileCleanupService
  fileCleanupForTask?: (task: DownloadTask) => FileCleanupService
  torrentMetaStore: TorrentMetaStore
  mediaMetaStore?: Pick<MediaMetaStore, 'remove'>
  // Structural slice of MotrixDatabase. Removal needs `deleteTask` for
  // normal tasks; magnet_metadata_resolution removal also reads via
  // `getTask` and writes the quarantine tombstone via
  // `saveTaskWithInstances`.
  db: {
    listSubtitleFiles?(id: string): SubtitleFile[]
    deleteTask(motrixId: string): void
    getTask(motrixId: string): TaskWithInstances | null
    saveTaskWithInstances(payload: TaskWithInstances): void
  }
  magnetTracker: MagnetTracker
  /**
   * Tear down a coordinator-managed media task's in-flight run (segment
   * downloaders + ffmpeg + temp dir). Called for a task with no aria2 handle
   * (engineTaskId ''); a no-op once the run has finished. Supplied by the
   * bridge runtime — undefined outside it, in which case media removal falls
   * back to a plain row delete (no engine handle to leak anyway).
   */
  discardMediaSelection?: (id: string) => void
  cancelMedia?: (taskId: string) => Promise<void>
}

/**
 * Remove a task from the engine and domain model.
 *
 * - If the task is currently in the `Finalizing` state (rename/re-seed
 *   dance on BT completion) the call is rejected — allowing removal at
 *   that moment would race the finalize worker and can corrupt the
 *   TorrentMetaStore.
 * - When `deleteWithFiles=true`, the on-disk container (data file or
 *   BT container dir) plus any `.aria2` sidecar and torrent metadata
 *   are cleaned up. `FileCleanupService` already knows the sidecar rule;
 *   we delegate cleanup there.
 * - When `deleteWithFiles=false`, files are intentionally preserved and
 *   a toast is emitted so the renderer can surface the orphan path.
 */
export async function removeTask(
  taskId: string,
  options: RemoveTaskOptions,
  deps: RemoveTaskDeps
): Promise<void> {
  const remove = (): Promise<void> =>
    removeTaskUnderMutation(taskId, options, deps)
  await deps.runTaskMutation([taskId], remove)
}

/**
 * The task snapshot and every external side effect must share one admission
 * lock. A late lock around only the durable delete lets reAddTask create and
 * publish a replacement GID while removal still holds the stale original GID,
 * leaving the replacement live in aria2 after the parent row is deleted.
 */
async function removeTaskUnderMutation(
  taskId: string,
  options: RemoveTaskOptions,
  deps: RemoveTaskDeps
): Promise<void> {
  let task = getTaskOrWarn(deps, taskId, 'removeTask')
  if (!task) return

  const nativeHttpFinalize =
    !hasLegacyImport(task) &&
    !isMediaKind(task.kind) &&
    Boolean(task.engineTaskId) &&
    task.status === TaskStatus.Finalizing &&
    (task.type === TaskType.Http || task.type === TaskType.Ftp) &&
    deps.adapter.holdHttpOutput
  if (task.status === TaskStatus.Finalizing && !nativeHttpFinalize) {
    throw new AppError(
      ErrorCode.TaskRemoveNotAvailableDuringFinalize,
      'Cannot remove task while it is being finalized'
    )
  }
  if (options.deleteWithFiles && !mediaSelectionPhase(task)) {
    await deps.authorizeTaskRemoval?.(task)
    if (deps.fileCleanupForTask)
      deps = { ...deps, fileCleanupService: deps.fileCleanupForTask(task) }
  }

  if (nativeHttpFinalize && deps.adapter.holdHttpOutput) {
    const output = await deps.adapter
      .holdHttpOutput(task.engineTaskId)
      .catch((error) => {
        if (isNotFoundError(error)) return undefined
        throw error
      })
    const ownedPath =
      output?.state === 'published' ? output.finalPath : output?.sourcePath
    if (ownedPath && ownedPath !== task.diskPath) {
      const candidate = structuredClone(task)
      candidate.diskPath = ownedPath
      if (output?.state === 'published') candidate.finalPath = ownedPath
      for (const instance of candidate.instances) instance.diskPath = ownedPath
      if (options.deleteWithFiles) await deps.authorizeTaskRemoval?.(candidate)
      if (!deps.persistTask)
        throw new Error('HTTP removal requires durable path persistence')
      await deps.persistTask(candidate)
      deps.taskManager.set(candidate.id, candidate)
      task = candidate
    }
  }

  // Both removal paths delete the durable parent row under one
  // exclusive-persistence window, with the Inspector Activity deletion
  // barrier (when wired) installed before the row disappears. The barrier
  // ordering is the delicate part — keep it in exactly one place.
  const deleteParentBarrier = (publish: () => void): Promise<void> =>
    deps.taskPersistence.runExclusivePersistence(async () => {
      if (deps.deleteParentTasks) {
        await deps.deleteParentTasks([taskId], publish)
      } else {
        publish()
      }
    })

  if (mediaSelectionPhase(task)) {
    const discard = deps.discardMediaSelection
    if (!discard) throw new Error('Media selection removal unavailable')
    // Pending page tasks have neither an engine handle nor files to remove.
    await deleteParentBarrier(() => discard(taskId))
    return
  }
  // Imported paths belong to v1; every removal request is metadata-only.
  if (hasLegacyImport(task)) {
    const pair = deps.db.getTask(taskId)
    const candidate = (
      task.type === TaskType.Http
        ? task.instances[0]?.payload.legacyHttpActivation
        : task.instances[0]?.payload.legacyBtActivation
    ) as { engineTaskId?: unknown } | undefined
    // Even an uncertain paused add belongs to this migration. Confirm its absence
    // before deleting the sole durable owner; original payloads are never cleanup targets.
    const gid =
      typeof candidate?.engineTaskId === 'string' &&
      /^[a-f0-9]{16}$/.test(candidate.engineTaskId)
        ? candidate.engineTaskId
        : task.engineTaskId
    if (gid) {
      const engine = await deps.adapter.getTaskStatus(gid)
      if (engine) {
        const verifyBinding = async (): Promise<boolean> => {
          if (!pair) return false
          if (task.type === TaskType.Http) {
            const input = getLegacyHttpBindingInput(task)
            return Boolean(
              input && (await deps.adapter.verifyLegacyHttpBinding?.(input))
            )
          }
          const intent = legacyBtActivationSchema.safeParse(candidate)
          return Boolean(
            intent.success &&
              (await deps.adapter.verifyLegacyBtBinding?.({
                engineTaskId: intent.data.engineTaskId,
                saveDir: intent.data.saveDir,
                infoHash: intent.data.expected.infoHash ?? '',
                files: intent.data.files,
                selectedFiles: intent.data.selectedFiles,
                trackers: intent.data.trackers,
                isPrivate: intent.data.isPrivate,
              }))
          )
        }
        if (!(await verifyBinding()))
          throw new AppError(
            ErrorCode.InvalidSelection,
            'legacyImport.errors.activationUncertain'
          )
        if (!isStoppedTaskStatus(engine.status)) {
          try {
            await deps.adapter.forceRemoveTask(gid)
          } catch (error) {
            // Verification can finish between tellStatus and forceRemove. A
            // stopped row is purged directly; a live/unknown owner is retained.
            const stopped = await deps.adapter.getTaskStatus(gid)
            if (
              stopped &&
              (!isStoppedTaskStatus(stopped.status) || !(await verifyBinding()))
            )
              throw error
          }
        }
        await deps.adapter.removeDownloadResult(gid)
      }
    }
    await deleteParentBarrier(() => {
      deps.db.deleteTask(taskId)
      deps.taskManager.remove(taskId)
    })
    deps.publishTaskUpdate()
    return
  }

  // Plan B Task 4: magnet metadata pending removal — delegate cleanup
  // to MagnetTracker which knows about the metadata temp dir and the
  // bounded-retry / quarantine state machine. Only delete the DB row
  // when aria2 confirms the GID is gone (Codex finding #9). Otherwise
  // retain the row + mark Error so MagnetTracker.primeFromDatabase
  // restores the polling shield on the next session (Codex finding
  // #13) without resurrecting the task in the user's view.
  const primary = task.instances?.[0]
  if (primary?.phase === TaskInstancePhase.MagnetMetadataResolution) {
    const result = await deps.magnetTracker.cancel(taskId, {
      // The Activity runtime must install its tombstone before the parent
      // row can disappear. Keep ownership of that delete in this action.
      deleteTaskRow: false,
    })
    // A failed swap owns real payloads. Keep its visible, retryable parent
    // until engine absence and file cleanup have both succeeded.
    const restoredTask = deps.taskManager.getById(taskId) ?? task
    const reservations = getBtOutputReservations(restoredTask)
    if (result !== 'removed' && reservations.length > 0) {
      throw new AppError(
        ErrorCode.MagnetCleanupPending,
        'BT output cleanup is waiting for engine removal'
      )
    }
    if (result === 'removed' && options.deleteWithFiles) {
      await cleanupReservedOutputs(restoredTask, deps)
      if (restoredTask.torrentMetaPath)
        await removeTorrentArtifact(restoredTask, deps.torrentMetaStore)
    } else if (result === 'removed' && reservations.length > 0) {
      for (const reservation of reservations)
        deps.eventBus.emit(Events.ToastShow, {
          key: 'task.remove.orphanToast',
          params: { path: reservation.finalPath },
        })
    }
    const publishRemovalOrQuarantine = (): void => {
      if (result === 'removed') {
        deps.db.deleteTask(taskId)
        deps.taskManager.remove(taskId)
        return
      }

      // 'quarantined' — preserve DB row + explicitly stamp it as Error
      // so SessionManager.restore skips re-adding and
      // MagnetTracker.primeFromDatabase classifies it as quarantined
      // (rather than resuming a normal metadata fetch).
      const pair = deps.db.getTask(taskId)
      if (pair) {
        const now = Date.now()
        const updatedTask: TaskRow = {
          ...pair.task,
          aggStatus: TaskStatus.Error,
          finishedAt: now,
          errorMessage: null,
          errorCode: null,
          errorDetailKey: 'task.error.detail.magnetCleanupQuarantined',
          errorDetailParams: null,
          updatedAt: now,
        }
        const updatedInstances: TaskInstanceRow[] = pair.instances.map((i) =>
          i.phase === TaskInstancePhase.MagnetMetadataResolution
            ? {
                ...i,
                status: TaskStatus.Error,
                payload: withMagnetCleanupTombstoneHidden(
                  withMagnetCleanupQuarantined(i.payload, true),
                  true
                ),
                updatedAt: now,
              }
            : i
        )
        deps.db.saveTaskWithInstances({
          task: updatedTask,
          instances: updatedInstances,
        })
      }
      deps.log.info(
        { taskId },
        'magnet metadata cleanup quarantined; DB tombstone retained + marked Error'
      )
      deps.taskManager.remove(taskId)
      // cancel(deleteTaskRow:false) deliberately leaves Activity/parent
      // deletion ownership in this action. Carry that user-delete intent
      // into MagnetTracker's same-process retry only after the hidden
      // tombstone is durable and the public task is unpublished.
      deps.magnetTracker.markPendingUserDelete(taskId)
    }

    await deleteParentBarrier(publishRemovalOrQuarantine)
    deps.publishTaskUpdate()
    return
  }

  if (task.engineTaskId) {
    let forceRemoveError: unknown
    if (!isStoppedTaskStatus(task.status)) {
      // removeDownloadResult only accepts stopped/error/complete rows. First
      // force active/waiting/paused/seeding work out of those live sets.
      // Aria2Adapter treats only an explicit not-found as idempotent; transport
      // failures propagate so we never delete the sole public owner while its
      // engine GID may still be running.
      try {
        await deps.adapter.forceRemoveTask(task.engineTaskId)
      } catch (err) {
        forceRemoveError = err
      }
    }
    // Purge the stopped result as well. A plain remove leaves a tellStopped row
    // that restore/polling can adopt under a fresh public identity.
    try {
      await deps.adapter.removeDownloadResult(task.engineTaskId)
    } catch (resultError) {
      if (forceRemoveError) {
        deps.log.warn(
          {
            taskId,
            gid: task.engineTaskId,
            forceRemoveError,
            resultError,
          },
          'removeTask: engine absence could not be confirmed'
        )
      }
      throw resultError
    }
    if (forceRemoveError) {
      deps.log.warn(
        { taskId, gid: task.engineTaskId, err: forceRemoveError },
        'removeTask: force-remove failed but stopped-result purge confirmed absence'
      )
    }
  } else {
    // Coordinator-managed media task (no aria2 handle): abort the in-flight
    // run so removing the row does not orphan the SegmentDownloaders + ffmpeg.
    // No-op once the run has finished. Never call adapter.removeTask('').
    await deps.cancelMedia?.(taskId)
  }

  const shouldDeleteFiles =
    options.deleteWithFiles &&
    task.status !== TaskStatus.FetchingMetadata &&
    isSafeCleanupPath(task.diskPath, task.saveDir)

  if (shouldDeleteFiles) {
    for (const file of deps.db.listSubtitleFiles?.(taskId) ?? []) {
      if (
        path.dirname(file.path) === path.dirname(task.finalPath) &&
        isSafeCleanupPath(file.path, task.saveDir) &&
        !isClaimedByOtherTask(file.path, taskId, deps) &&
        (await matchesSubtitleFile(file))
      ) {
        await deps.fileCleanupService.cleanup(file.path, TaskType.Http)
      }
    }
    await cleanupReservedOutputs(task, deps)
    await (getBtDirectStorageLayout(task)?.multiFile === false &&
    !isClaimedByOtherTask(`${task.diskPath}.aria2`, task.id, deps)
      ? deps.fileCleanupService.cleanup(task.diskPath, task.type, true)
      : deps.fileCleanupService.cleanup(task.diskPath, task.type))
    // Keep metadata with a retryable task if file cleanup (including trash)
    // fails. Removing both concurrently can orphan the retained BT task.
    if (task.torrentMetaPath)
      await removeTorrentArtifact(task, deps.torrentMetaStore)
  } else if (!options.deleteWithFiles) {
    deps.eventBus.emit(Events.ToastShow, {
      key: 'task.remove.orphanToast',
      params: { path: task.diskPath },
    })
  }

  // Delete the persisted sidecar row so SessionManager.restore does not
  // resurrect the task on the next app start. Without this, Pass 2 of
  // restore() walks every db row not consumed by aria2 and adopts each
  // Completed-status row back into TaskManager with its stale gid —
  // making the user's "remove" appear to undo itself after a restart.
  // saveMetadataBatch is an upsert (no negative-set logic), so the next
  // auto-save would NOT clean this up either.
  await deleteParentBarrier(() => {
    deps.db.deleteTask(taskId)
    deps.taskManager.remove(taskId)
  })

  const mediaMetaPath = getMediaMetaPath(task)
  if (mediaMetaPath) {
    await deps.mediaMetaStore?.remove(mediaMetaPath).catch((err) => {
      deps.log.warn({ err, taskId }, 'Failed to remove media metadata')
    })
  }

  // Publish the removal through the coalescing publisher: the flush-time
  // snapshot no longer contains the deleted id, and handlePolledTasks does
  // not reconcile deletions, so this publication is the one that
  // propagates removal (multi-select remove coalesces to a single emit).
  deps.publishTaskUpdate()
}

function isClaimedByOtherTask(
  candidate: string,
  taskId: string,
  deps: RemoveTaskDeps
): boolean {
  const identity = outputPathIdentity(candidate)
  return deps.taskManager.getAll().some((other) => {
    if (other.id === taskId || other.status === TaskStatus.Removed) return false
    const claimedPaths = [
      ...(other.finalName ? [other.finalPath, other.diskPath] : []),
      ...getBtOutputReservations(other).map((entry) => entry.finalPath),
    ]
    return claimedPaths.some((claimed) => {
      if (!claimed) return false
      const owner = outputPathIdentity(claimed)
      return (
        identity === owner ||
        identity.startsWith(`${owner}${path.sep}`) ||
        owner.startsWith(`${identity}${path.sep}`)
      )
    })
  })
}

async function cleanupReservedOutputs(
  task: DownloadTask,
  deps: RemoveTaskDeps
): Promise<void> {
  const reservations = getBtOutputReservations(task)
  if (reservations.length === 0) return
  // Old reservation rows omitted the shape. Read the durable torrent before
  // removing anything so a missing/corrupt source leaves a retryable owner.
  const metadata =
    task.torrentMetaPath &&
    reservations.some((entry) => typeof entry.multiFile !== 'boolean')
      ? await deps.torrentMetaStore.read(task.torrentMetaPath)
      : undefined
  const verifiedManifest = metadata
    ? await verifiedTorrentRecord(task, metadata)
    : undefined
  const parsed = metadata
    ? await parseBtFileLayout(
        metadata,
        undefined,
        verifiedManifest
          ? manifestToEngineTorrent(verifiedManifest.manifest)
          : undefined
      )
    : null
  for (const reservation of reservations) {
    if (
      !isSafeCleanupPath(reservation.finalPath, task.saveDir) ||
      isClaimedByOtherTask(reservation.finalPath, task.id, deps)
    ) {
      throw new AppError(
        ErrorCode.InvalidSelection,
        'BT output cleanup path overlaps another owner or the save root'
      )
    }
    if (
      typeof reservation.multiFile !== 'boolean' &&
      parsed?.infoHash !== reservation.infoHash
    )
      throw new AppError(
        ErrorCode.InvalidSelection,
        'BT output cleanup requires matching torrent metadata'
      )
  }
  for (const reservation of reservations) {
    const singleFile = (reservation.multiFile ?? parsed?.multiFile) === false
    await deps.fileCleanupService.cleanup(
      reservation.finalPath,
      task.type,
      singleFile &&
        !isClaimedByOtherTask(`${reservation.finalPath}.aria2`, task.id, deps)
    )
  }
}

function isSafeCleanupPath(diskPath: string, saveDir?: string): boolean {
  if (diskPath.trim() === '' || !path.isAbsolute(diskPath)) return false
  const normalized = path.resolve(diskPath)
  // Never the filesystem root.
  if (normalized === path.parse(normalized).root) return false
  // Never the configured save root itself. A magnet resolved via the
  // pre-fix swap path persisted diskPath == saveDir (the bare ~/Downloads),
  // so deleting "with files" would recursively wipe the user's whole
  // download directory. This guard is the safety net for such poisoned rows
  // that already exist in the DB and cannot be retro-fixed by code alone.
  if (
    saveDir &&
    saveDir.trim() !== '' &&
    outputPathIdentity(normalized) === outputPathIdentity(saveDir)
  ) {
    return false
  }
  return true
}
