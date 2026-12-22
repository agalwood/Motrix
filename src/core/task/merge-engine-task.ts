import { hasLegacyImport } from '@core/legacy-import/legacy-task-policy'
import { computeUriHash } from '@core/session/content-key'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus, TaskType, TransitionPhase } from '@shared/types/task'
import {
  hasRetainedHttpRequestContext,
  isStoppedTaskStatus,
} from '@shared/types/task-actions'
import { shareRatio } from '@shared/utils/share-ratio'
import { applyTerminalTransition } from './apply-terminal-transition'
import { unsettledBtUpload } from './bt-upload-settlement'
import { isCompletedDirectOutput } from './completed-direct-task-policy'
import {
  applyDirectMagnetDiskPathToInstances,
  buildDirectMagnetIdentityPatch,
  extractResolvedBtNameFromTask,
  needsDirectMagnetIdentityResolution,
} from './direct-magnet-identity'
import { nonZeroMerge } from './non-zero-merge'
import { syncTerminalInstanceStatus } from './task-instance'

/**
 * Pure merge; this module never persists and never builds an occurrence.
 * Its callers (`reconcileTask` -> `commitTaskUpdate` in `actions/shared.ts`)
 * commit the merged result through `commitTaskUpdate`, whose `terminalCause`
 * defaults to `'engine'` when the caller doesn't override it — this IS the
 * "cause: 'engine'" path the plan attributes to this file.
 */
export function mergeEngineTask(
  existing: DownloadTask,
  engineTask: DownloadTask,
  now = Date.now()
): DownloadTask {
  if (existing.storageOperation) return existing
  if (
    existing.status === TaskStatus.Error &&
    existing.engineTaskId === engineTask.engineTaskId &&
    existing.instances.some(
      (instance) =>
        instance.gid === existing.engineTaskId &&
        instance.payload.unconfirmedTorrentCreateGid === instance.gid
    )
  )
    return existing
  if (
    existing.engineTaskId === engineTask.engineTaskId &&
    existing.status === TaskStatus.Error &&
    engineTask.status === TaskStatus.Paused &&
    hasRetainedHttpRequestContext(existing)
  ) {
    // Engine startup retains failed native requests paused. Only explicit Retry
    // may validate and reopen them; polling must not offer ordinary Resume.
    return existing
  }
  // Engine session replay and delayed notifications cannot reopen durable
  // direct history. Explicit re-add changes ownership/state before merging.
  if (
    existing.engineTaskId === engineTask.engineTaskId &&
    ((existing.type === TaskType.Bt &&
      existing.status === TaskStatus.Completed &&
      engineTask.status === TaskStatus.Removed) ||
      isCompletedDirectOutput(existing) ||
      (hasLegacyImport(existing) &&
        [TaskStatus.Completed, TaskStatus.Error].includes(existing.status)))
  ) {
    return existing
  }
  const protected_ = nonZeroMerge(existing, engineTask)
  // A check measures scanned pieces, including invalid data. Keep the
  // last known payload position until a verified transfer view replaces it.
  if (
    engineTask.scheduling?.pool === 'check' &&
    !isStoppedTaskStatus(engineTask.status) &&
    existing.engineTaskId === engineTask.engineTaskId
  )
    protected_.downloadedBytes = existing.downloadedBytes
  // progress is a derived value, not an independent field. Recomputing
  // from the already-protected mirror keeps progress consistent with
  // totalBytes/downloadedBytes — and prevents engine zeros from
  // clobbering progress on paused tasks while the byte counts hold.
  const progress =
    protected_.totalBytes > 0
      ? protected_.downloadedBytes / protected_.totalBytes
      : 0
  // uploadedBytes is derived: baseline + current gid's uploadLength.
  // The engine snapshot's `uploadedBytes` is `Number(raw.uploadLength)`
  // (per `translateRawToTask`), i.e. just the current gid's contribution.
  // The persistent baseline lives on `existing` and is bumped only at
  // gid swap points (finalize reseed, restart reAdd) — never here.
  const uploadedBytes =
    existing.uploadedBytesBaseline +
    unsettledBtUpload(
      existing.instances,
      engineTask.engineTaskId,
      engineTask.uploadedBytes
    )
  // A non-idle transition phase means the application owns the lifecycle
  // state until its filesystem + persistence transaction commits. aria2 can
  // report Completed while HTTP finalize is still renaming `.motrix`, or a
  // live row can coexist with a quarantined recovery error. Keep merging
  // metrics, but do not let that engine snapshot publish a status ahead of
  // the application-owned transition.
  const nextStatus =
    existing.transitionPhase !== TransitionPhase.Idle ||
    (hasLegacyImport(existing) &&
      existing.type === TaskType.Http &&
      protected_.status === TaskStatus.Completed)
      ? existing.status
      : protected_.status
  const terminalFields = applyTerminalTransition(
    existing,
    nextStatus,
    {
      finishedAt: protected_.finishedAt,
      errorMessage: protected_.errorMessage,
      errorCode: protected_.errorCode,
    },
    now
  )
  const bt = protected_.bt ?? existing.bt
  // 直连磁力在元数据接力当帧可能尚未拿到真实种子名（例如由单条完成通知触发接力），
  // 后续常规轮询一旦获取到真实 BT 名称，立刻补齐任务名与实际落盘路径 (#2569)。
  const resolvedDirectMagnetName = needsDirectMagnetIdentityResolution(existing)
    ? extractResolvedBtNameFromTask(engineTask, existing.infoHash)
    : null
  const directMagnetIdentityPatch = resolvedDirectMagnetName
    ? buildDirectMagnetIdentityPatch(existing, resolvedDirectMagnetName)
    : null
  const mergedInstances = directMagnetIdentityPatch
    ? applyDirectMagnetDiskPathToInstances(
        existing.instances,
        existing.engineTaskId,
        directMagnetIdentityPatch.diskPath
      )
    : existing.instances
  const merged: DownloadTask = {
    ...existing,
    ...(directMagnetIdentityPatch ?? {}),
    ...terminalFields,
    scheduling:
      existing.transitionPhase === TransitionPhase.Idle &&
      !isStoppedTaskStatus(nextStatus)
        ? protected_.scheduling
        : undefined,
    progress,
    totalBytes: protected_.totalBytes,
    sizeWhenDone: protected_.sizeWhenDone,
    downloadedBytes: protected_.downloadedBytes,
    downloadSpeed: protected_.downloadSpeed,
    uploadSpeed: protected_.uploadSpeed,
    etaSeconds: protected_.etaSeconds,
    connections: protected_.connections,
    pieceLength: protected_.pieceLength,
    uploadedBytes,
    uploadedBytesBaseline: existing.uploadedBytesBaseline,
    fileCount: protected_.fileCount,
    infoHash: protected_.infoHash ?? existing.infoHash,
    uris:
      !hasLegacyImport(existing) && protected_.uris.length > 0
        ? protected_.uris
        : existing.uris,
    bt: bt
      ? {
          ...bt,
          webSeeds: hasLegacyImport(existing)
            ? existing.bt?.webSeeds
            : (bt.webSeeds ?? existing.bt?.webSeeds),
          // Privacy comes from torrent metadata; engine polling may not report
          // it. Retain it across download, finalize and restored seeding polls.
          isPrivate: existing.bt?.isPrivate ?? bt.isPrivate,
          ...(hasLegacyImport(existing)
            ? {
                selectedFiles: existing.bt?.selectedFiles ?? [],
                announceList: existing.bt?.announceList ?? [],
                trackers: existing.bt?.trackers ?? [],
              }
            : {}),
          ratio: shareRatio(uploadedBytes, protected_.totalBytes),
        }
      : undefined,
    instances: mergedInstances,
    updatedAt: now,
  }
  if (!hasLegacyImport(existing)) {
    const sourcesChanged =
      (merged.type === TaskType.Http || merged.type === TaskType.Ftp) &&
      !sameValues(existing.uris, merged.uris)
    const webSeedsChanged =
      merged.bt?.webSeeds !== undefined &&
      !sameValues(existing.bt?.webSeeds, merged.bt.webSeeds)
    if (sourcesChanged || webSeedsChanged)
      merged.instances = existing.instances.map((instance) =>
        instance.gid === merged.engineTaskId
          ? {
              ...instance,
              ...(sourcesChanged
                ? { uris: merged.uris, uriHash: computeUriHash(merged.uris) }
                : {}),
              ...(webSeedsChanged
                ? {
                    payload: {
                      ...instance.payload,
                      webSeeds: merged.bt?.webSeeds,
                    },
                  }
                : {}),
            }
          : instance
      )
  }
  if (
    merged.status === TaskStatus.Completed ||
    merged.status === TaskStatus.Error
  ) {
    // The candidate must not mutate live instances before persistence succeeds.
    if (merged.instances === existing.instances) {
      merged.instances = existing.instances.map((instance) => ({ ...instance }))
    }
    syncTerminalInstanceStatus(merged, merged.status)
  }
  return merged
}

export function hasEngineTaskDelta(
  before: DownloadTask,
  after: DownloadTask
): boolean {
  return (
    before.name !== after.name ||
    before.filename !== after.filename ||
    before.finalName !== after.finalName ||
    before.diskPath !== after.diskPath ||
    before.finalPath !== after.finalPath ||
    before.status !== after.status ||
    before.scheduling?.pool !== after.scheduling?.pool ||
    before.scheduling?.waiting !== after.scheduling?.waiting ||
    before.scheduling?.paused !== after.scheduling?.paused ||
    before.scheduling?.checkedPieces !== after.scheduling?.checkedPieces ||
    before.scheduling?.totalPieces !== after.scheduling?.totalPieces ||
    before.progress !== after.progress ||
    before.totalBytes !== after.totalBytes ||
    before.sizeWhenDone !== after.sizeWhenDone ||
    before.downloadedBytes !== after.downloadedBytes ||
    before.downloadSpeed !== after.downloadSpeed ||
    before.uploadSpeed !== after.uploadSpeed ||
    before.etaSeconds !== after.etaSeconds ||
    before.connections !== after.connections ||
    before.pieceLength !== after.pieceLength ||
    before.uploadedBytes !== after.uploadedBytes ||
    before.fileCount !== after.fileCount ||
    before.errorMessage !== after.errorMessage ||
    before.errorCode !== after.errorCode ||
    before.finishedAt !== after.finishedAt ||
    before.infoHash !== after.infoHash ||
    !sameValues(before.uris, after.uris) ||
    !sameValues(before.bt?.selectedFiles, after.bt?.selectedFiles) ||
    !sameValues(before.bt?.trackers, after.bt?.trackers) ||
    !sameValues(before.bt?.webSeeds, after.bt?.webSeeds) ||
    before.bt?.comment !== after.bt?.comment ||
    before.bt?.peers !== after.bt?.peers ||
    before.bt?.seeds !== after.bt?.seeds ||
    before.bt?.ratio !== after.bt?.ratio
  )
}

function sameValues<T>(a: readonly T[] = [], b: readonly T[] = []): boolean {
  return (
    a === b ||
    (a.length === b.length && a.every((value, index) => value === b[index]))
  )
}
