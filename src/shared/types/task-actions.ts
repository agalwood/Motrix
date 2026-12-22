import {
  isUriOnlyDirectReplay,
  parseDirectReplayRecipe,
} from '@shared/schemas/direct-replay-recipe'
import { legacyBtActivationSchema } from '@shared/schemas/legacy-bt-activation'
import { legacyHttpActivationSchema } from '@shared/schemas/legacy-http-activation'
import { legacyTaskMetadataSchema } from '@shared/schemas/legacy-import'
import { mediaSelectionPhase } from './media-selection-task'
import {
  type DownloadTask,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from './task'

/** Coordinator-managed media task (Mux/Hls) — has no single aria2 handle. */
/**
 * IPC-safe outcome of a plural task command (Commands.PauseTasks, …).
 * `failed[].reason` is a display string — Error objects do not survive the
 * IPC boundary, so shells stringify before returning.
 */
export interface BulkTaskCommandResult {
  succeeded: string[]
  failed: Array<{ taskId: string; reason: string }>
}

export function isMediaKind(kind: TaskKind): boolean {
  return kind === TaskKind.Mux || kind === TaskKind.Hls
}

/** Whether a task has one engine-level piece map that the inspector can show. */
export function canInspectPieces(t: DownloadTask): boolean {
  return t.kind === TaskKind.Direct || isTorrentLike(t)
}

/**
 * Terminal in the occurrence/terminal-metadata sense: the two statuses that
 * carry `finishedAt`/`error*` fields and qualify for a terminal occurrence.
 * Deliberately narrower than {@link isStoppedTaskStatus} — `Removed` is a
 * stopped-but-not-terminal status.
 */
export function isTerminalTaskStatus(
  status: TaskStatus
): status is TaskStatus.Completed | TaskStatus.Error {
  return status === TaskStatus.Completed || status === TaskStatus.Error
}

/**
 * Stopped in the engine-cleanup sense: nothing is (or will be) in flight, so
 * the task is eligible for "clear stopped" style bulk cleanup. Includes
 * `Removed` on top of the terminal statuses.
 */
export function isStoppedTaskStatus(status: TaskStatus): boolean {
  return isTerminalTaskStatus(status) || status === TaskStatus.Removed
}

export function canPause(t: DownloadTask): boolean {
  if (mediaSelectionPhase(t)) return false
  // A media task keeps status=Downloading through the ffmpeg mux phase, but
  // there are no segment gids to pause once muxing has started — so gate on the
  // mux instance instead of status alone (status alone would leave the Pause
  // button enabled during mux, where every click would fail with no gids).
  if (isMediaKind(t.kind)) {
    if (t.mediaProgress && t.mediaProgress.phase !== 'downloading') return false
    const muxStarted = t.instances.some(
      (i) =>
        i.phase === TaskInstancePhase.FfmpegMux &&
        i.status !== TaskStatus.Queued
    )
    return !muxStarted && t.status === TaskStatus.Downloading
  }
  return (
    t.status === TaskStatus.Queued ||
    t.status === TaskStatus.FetchingMetadata ||
    t.status === TaskStatus.Downloading ||
    t.status === TaskStatus.Seeding
  )
}

export function canResume(t: DownloadTask): boolean {
  return (
    t.status === TaskStatus.Paused &&
    !t.storageOperation &&
    !isLegacyImportInactive(t)
  )
}

/** A completed task whose published output is a single file. */
export function canOpenTaskFile(t: DownloadTask): boolean {
  return (
    t.status === TaskStatus.Completed &&
    t.fileCount === 1 &&
    Boolean(t.finalPath || t.diskPath)
  )
}

export function canRevealTaskFolder(task: DownloadTask): boolean {
  if (task.status === TaskStatus.FetchingMetadata) return false
  const diskPath = task.diskPath.trim()
  if (!diskPath) return false
  const normalized = diskPath.replace(/[\\/]+$/, '')
  return normalized !== '' && !/^[A-Za-z]:$/.test(normalized)
}

/** Live multi-file downloads that accept a changed file selection. */
export function canSelectTaskFiles(t: DownloadTask): boolean {
  return (
    !hasLegacyImport(t) &&
    Boolean(t.engineTaskId) &&
    t.fileCount > 1 &&
    (isTorrentLike(t) || t.type === TaskType.Metalink) &&
    (t.status === TaskStatus.Queued ||
      t.status === TaskStatus.Downloading ||
      t.status === TaskStatus.Paused ||
      t.status === TaskStatus.Seeding)
  )
}

/** Only entries in a waiting FIFO have a position, including native HLS. */
export function canMoveInQueue(t: DownloadTask): boolean {
  if (t.scheduling && !t.scheduling.waiting) return false
  if (t.status === TaskStatus.Seeding)
    return Boolean(t.engineTaskId) && t.scheduling?.pool === 'seed'
  if (isMediaKind(t.kind))
    return (
      Boolean(t.scheduling?.waiting) &&
      (t.status === TaskStatus.Downloading || t.status === TaskStatus.Paused)
    )
  return (
    Boolean(t.engineTaskId) &&
    (t.status === TaskStatus.Queued || t.status === TaskStatus.Paused)
  )
}

export function canStopSeeding(t: DownloadTask): boolean {
  return t.status === TaskStatus.Seeding
}

export function canReseed(t: DownloadTask): boolean {
  return (
    !hasLegacyImport(t) &&
    t.status === TaskStatus.Completed &&
    isTorrentLikeType(t.type) &&
    t.torrentMetaPath != null
  )
}

/** Storage changes require resolved metadata and no download/finalization in flight. */
export function canManageBtStorage(t: DownloadTask): boolean {
  return (
    !t.storageOperation &&
    t.scheduling?.pool !== 'check' &&
    !hasLegacyImport(t) &&
    isTorrentLikeType(t.type) &&
    t.torrentMetaPath != null &&
    t.transitionPhase === TransitionPhase.Idle &&
    ([TaskStatus.Completed, TaskStatus.Seeding, TaskStatus.Error].includes(
      t.status
    ) ||
      (t.status === TaskStatus.Paused && t.progress === 1))
  )
}

export function canRecheckBtStorage(t: DownloadTask): boolean {
  return (
    canManageBtStorage(t) ||
    (t.kind === TaskKind.Bt &&
      t.type === TaskType.Bt &&
      !!t.engineTaskId &&
      !t.storageOperation &&
      !hasLegacyImport(t) &&
      t.scheduling?.pool !== 'check' &&
      t.torrentMetaPath != null &&
      t.transitionPhase === TransitionPhase.Idle &&
      [TaskStatus.Paused, TaskStatus.Downloading, TaskStatus.Queued].includes(
        t.status
      ) &&
      t.instances.some((instance) => {
        const layout = instance.payload.btStorageLayout
        return (
          instance.gid === t.engineTaskId &&
          instance.phase === TaskInstancePhase.BtDownload &&
          !!layout &&
          typeof layout === 'object' &&
          'strategy' in layout &&
          layout.strategy === 'direct'
        )
      }))
  )
}

/** Completed regular downloads can be downloaded again. */
export function canRedownload(t: DownloadTask): boolean {
  return (
    !hasLegacyImport(t) &&
    !isMediaKind(t.kind) &&
    t.status === TaskStatus.Completed
  )
}

export function canRetry(t: DownloadTask): boolean {
  return (
    !hasLegacyImport(t) &&
    (t.status === TaskStatus.Error || t.status === TaskStatus.Removed)
  )
}

export function canRemove(t: DownloadTask): boolean {
  return (
    mediaSelectionPhase(t) !== 'starting' &&
    (t.status !== TaskStatus.Finalizing ||
      (!hasLegacyImport(t) &&
        !isMediaKind(t.kind) &&
        Boolean(t.engineTaskId) &&
        (t.type === TaskType.Http || t.type === TaskType.Ftp)))
  )
}

export function isFinalizing(t: DownloadTask): boolean {
  return t.status === TaskStatus.Finalizing
}

export function isTorrentLikeType(type: TaskType): boolean {
  return type === TaskType.Bt || type === TaskType.Magnet
}

export function isTorrentLike(t: DownloadTask): boolean {
  return isTorrentLikeType(t.type)
}

/**
 * Whether a retry/re-add can actually rebuild the engine-side add call from
 * data already on the task record. `canRetry` only looks at status; this
 * checks that the inputs the engine dispatch needs still exist, so a Retry
 * button doesn't lead a task straight into a doomed re-add.
 *
 * Media kinds (Mux/Hls) are coordinator-orchestrated across multiple engine
 * instances with no single re-addable handle, so they're never retryable
 * this way. Torrent-like tasks (BT, and magnet — including pre-metadata
 * magnet, which is torrent-like by type before it ever gets a sidecar) need
 * the persisted .torrent sidecar: with it, `addTorrent` reproduces the
 * original add exactly.
 *
 * A direct task is rebuildable only when its versioned instance recipe proves
 * that the original request had URI-only semantics. Legacy tasks and tasks
 * created with headers, cookies, referer, proxy, or any other per-task engine
 * option remain conservatively blocked: those values are intentionally not
 * persisted because they may contain credentials.
 */
export function canRebuildTaskInputs(t: DownloadTask): boolean {
  if (isMediaKind(t.kind)) return false
  if (isTorrentLike(t)) return t.torrentMetaPath != null
  if (t.kind !== TaskKind.Direct) return false

  const primary = t.instances.find(
    (instance) => instance.phase === TaskInstancePhase.HttpDownload
  )
  return (
    Boolean(primary?.uris.length) && isUriOnlyDirectReplay(primary?.payload)
  )
}

/**
 * A failed magnet metadata attempt can be replayed from the persisted magnet
 * URI even though no `.torrent` sidecar exists yet. This is deliberately
 * narrower than torrent re-add: only the metadata-resolution phase is
 * accepted, and removed/non-terminal tasks are excluded.
 */
export function canRetryMagnetMetadata(t: DownloadTask): boolean {
  return (
    t.status === TaskStatus.Error &&
    t.type === TaskType.Magnet &&
    t.torrentMetaPath == null &&
    t.instances.some(
      (instance) =>
        instance.phase === TaskInstancePhase.MagnetMetadataResolution &&
        instance.uris.some((uri) => uri.toLowerCase().startsWith('magnet:?'))
    )
  )
}

export type TaskRetryKind =
  'torrent-readd' | 'direct-readd' | 'magnet-metadata' | 'finalize-recovery'

const NON_RETRYABLE_DIRECT_RECOVERY_ERRORS = new Set([
  'task.recovery.startup.resumeCheckpointMissing',
  'task.recovery.startup.resumeCredentialsRequired',
  'task.recovery.startup.resumePathInvalid',
  'task.recovery.startup.resumeSourceChanged',
  'task.recovery.startup.resumeRangeUnsupported',
  'task.recovery.startup.resumeValidationFailed',
])

/** Resolve the concrete replay operation behind the generic Retry UI. */
export function getTaskRetryKind(t: DownloadTask): TaskRetryKind | null {
  if (!canRetry(t)) return null
  // Completed bytes need a filesystem recovery, so original download
  // credentials or torrent metadata are not prerequisites for Retry.
  if (
    t.status === TaskStatus.Error &&
    (t.transitionPhase === TransitionPhase.Renaming ||
      t.transitionPhase === TransitionPhase.Reseeding)
  )
    return 'finalize-recovery'
  if (canRebuildTaskInputs(t)) {
    if (isTorrentLike(t)) return 'torrent-readd'
    // Removed direct tasks are user-retired occurrences. Only an Error is an
    // eligible direct retry; this also prevents the generic retry surface from
    // silently resurrecting a task the user explicitly removed.
    // Recovery errors that need new credentials or an explicit safe restart
    // are also excluded: replaying the same recipe/path would deterministically
    // fail again and must not be presented as a usable Retry action.
    if (
      t.kind === TaskKind.Direct &&
      t.status === TaskStatus.Error &&
      !(
        t.errorDetailKey &&
        NON_RETRYABLE_DIRECT_RECOVERY_ERRORS.has(t.errorDetailKey)
      )
    ) {
      return 'direct-readd'
    }
  }
  if (canRetryMagnetMetadata(t)) return 'magnet-metadata'
  return null
}

/** A retry the UI should offer: its finalization can be recovered or its
 *  engine dispatch can be rebuilt from the persisted record. */
export function canAttemptRetry(t: DownloadTask): boolean {
  return getTaskRetryKind(t) !== null
}

/** Offer a fresh HTTP download form without changing the failed task or bytes. */
export function canRetryWithParameters(t: DownloadTask): boolean {
  return (
    !hasLegacyImport(t) &&
    t.kind === TaskKind.Direct &&
    t.type === TaskType.Http &&
    t.status === TaskStatus.Error &&
    t.transitionPhase === TransitionPhase.Idle
  )
}

/** Retention is not permission to resume; the engine must still verify binding. */
export function hasRetainedHttpRequestContext(t: DownloadTask): boolean {
  if (
    hasLegacyImport(t) ||
    t.kind !== TaskKind.Direct ||
    t.type !== TaskType.Http ||
    t.transitionPhase !== TransitionPhase.Idle ||
    !t.engineTaskId
  )
    return false
  const primary = t.instances.find(
    (instance) => instance.phase === TaskInstancePhase.HttpDownload
  )
  return Boolean(
    primary &&
      primary.gid === t.engineTaskId &&
      primary.uris.length === 1 &&
      primary.diskPath === t.diskPath &&
      parseDirectReplayRecipe(primary.payload)?.engineContextVersion === 1
  )
}

/** UI affordance only; automatic replay still requires canAttemptRetry. */
export function canOfferRetry(t: DownloadTask): boolean {
  return canAttemptRetry(t) || canRetryWithParameters(t)
}

export function hasLegacyImport(t: Pick<DownloadTask, 'instances'>): boolean {
  return (t.instances ?? []).some(
    (instance) =>
      Object.hasOwn(instance.payload ?? {}, 'legacyImport') ||
      Object.hasOwn(instance.payload ?? {}, 'legacyHttpActivation')
  )
}

/** Unknown markers or an unconfirmed durable binding fail closed. */
export function isLegacyImportInactive(
  t: Pick<DownloadTask, 'instances'>
): boolean {
  return (t.instances ?? []).some((instance) => {
    if (!Object.hasOwn(instance.payload ?? {}, 'legacyImport'))
      return Object.hasOwn(instance.payload ?? {}, 'legacyHttpActivation')
    const marker = legacyTaskMetadataSchema.safeParse(
      instance.payload.legacyImport
    )
    if (
      marker.success &&
      marker.data.storagePolicy === 'legacy-http-in-place'
    ) {
      const activation = legacyHttpActivationSchema.safeParse(
        instance.payload.legacyHttpActivation
      )
      return (
        marker.data.activation !== 'active' ||
        !activation.success ||
        activation.data.stage !== 'active' ||
        instance.gid !== activation.data.engineTaskId
      )
    }
    const activation = legacyBtActivationSchema.safeParse(
      instance.payload.legacyBtActivation
    )
    return (
      !marker.success ||
      marker.data.activation !== 'active' ||
      marker.data.storagePolicy !== 'legacy-bt-in-place' ||
      !activation.success ||
      !['bound', 'active'].includes(activation.data.stage) ||
      instance.gid !== activation.data.engineTaskId ||
      !marker.data.selectionKnown ||
      marker.data.origin?.torrentDigest !== activation.data.torrentDigest ||
      marker.data.selectedFiles.join(',') !==
        activation.data.selectedFiles.join(',')
    )
  })
}

export function canEditBtTransferPolicy(task: DownloadTask): boolean {
  // A direct magnet keeps its source type after taiji upgrades the same GID
  // to a torrent. Wait for its real payload paths and file list.
  const resolvedMagnet =
    task.type === TaskType.Magnet &&
    task.fileCount > 0 &&
    !!task.diskPath &&
    !!task.finalName
  return (
    task.kind === TaskKind.Bt &&
    (task.type === TaskType.Bt || resolvedMagnet) &&
    !!task.engineTaskId &&
    !hasLegacyImport(task) &&
    !task.storageOperation &&
    task.transitionPhase === TransitionPhase.Idle &&
    [TaskStatus.Queued, TaskStatus.Paused, TaskStatus.Downloading].includes(
      task.status
    ) &&
    task.instances.some(
      (instance) =>
        instance.gid === task.engineTaskId &&
        instance.phase === TaskInstancePhase.BtDownload
    )
  )
}

/** Native file renaming is available once direct BT metadata has been selected. */
export function canRenameTaskFiles(task: DownloadTask): boolean {
  return (
    !hasLegacyImport(task) &&
    task.type === TaskType.Bt &&
    !task.storageOperation &&
    task.transitionPhase === TransitionPhase.Idle &&
    [
      TaskStatus.Queued,
      TaskStatus.Paused,
      TaskStatus.Downloading,
      TaskStatus.Seeding,
    ].includes(task.status) &&
    task.instances.some((instance) => {
      const layout = instance.payload.btStorageLayout
      return (
        layout &&
        typeof layout === 'object' &&
        'strategy' in layout &&
        layout.strategy === 'direct'
      )
    })
  )
}
