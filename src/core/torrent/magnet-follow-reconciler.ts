import type { Aria2TaskStatus } from '@core/engine/aria2/types'
import {
  buildDirectMagnetIdentityPatch,
  extractResolvedBtNameFromRaw,
  isMagnetPlaceholderName,
  needsDirectMagnetIdentityResolution,
} from '@core/task/direct-magnet-identity'
import type { TaskManager } from '@core/task/task-manager'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus, TaskType } from '@shared/types/task'

export interface MagnetFollowReconcileDeps {
  taskManager: Pick<
    TaskManager,
    | 'getByEngineTaskId'
    | 'getById'
    | 'set'
    | 'isEngineTaskIdRetired'
    | 'reserveEngineTaskId'
    | 'releaseEngineTaskIdReservation'
  >
  persistTask: (task: DownloadTask) => Promise<void>
  runTaskMutation?: (
    taskIds: readonly string[],
    operation: () => Promise<boolean>
  ) => Promise<boolean>
  retireMetadataGid: (gid: string) => void
  /**
   * 当 followedBy 对应的真实 BT 子任务不在当前轮询批次中（例如由
   * aria2.onDownloadComplete 单条通知触发）时，主动查询子任务状态以即时拿到种子名。
   */
  lookupFollowedTask?: (gid: string) => Promise<Aria2TaskStatus | null>
  log: {
    info(context: Record<string, unknown>, message: string): void
    warn(context: Record<string, unknown>, message: string): void
  }
}

export interface MagnetFollowReconcileResult {
  skippedGids: Set<string>
  dirty: boolean
}

/**
 * 判断 aria2 状态行是否为已完成并自动跟进到真实 BT 子任务的磁力元数据阶段。
 * 直连磁力下载时 aria2 会先完成元数据 GID 并在 followedBy 中给出实际下载 GID，
 * 若不接力会导致旧的哈希命名磁力任务残留，且新 GID 被重复认领为第二个任务 (#2552)。
 */
export function isFollowedMagnetMetadata(raw: Aria2TaskStatus): boolean {
  return (
    raw.status === 'complete' &&
    Array.isArray(raw.followedBy) &&
    raw.followedBy.some((gid) => typeof gid === 'string' && gid !== raw.gid)
  )
}

export function getFollowedBtGid(raw: Aria2TaskStatus): string | null {
  if (!isFollowedMagnetMetadata(raw)) return null
  return (
    raw.followedBy?.find((gid) => typeof gid === 'string' && gid !== raw.gid) ??
    null
  )
}

function buildReboundMagnetTask(
  existing: DownloadTask,
  oldGid: string,
  nextGid: string,
  followedRaw: Aria2TaskStatus | undefined,
  now: number
): DownloadTask {
  const resolvedName = extractResolvedBtNameFromRaw(followedRaw)
  const shouldAdoptIdentity =
    Boolean(resolvedName) &&
    (needsDirectMagnetIdentityResolution(existing) ||
      isMagnetPlaceholderName(existing.name, {
        infoHash: existing.infoHash,
        engineTaskId: existing.engineTaskId,
      }))
  const identityPatch =
    shouldAdoptIdentity && resolvedName
      ? buildDirectMagnetIdentityPatch(existing, resolvedName, followedRaw?.dir)
      : null
  const nextDiskPath = identityPatch
    ? identityPatch.diskPath
    : existing.diskPath
  const status =
    existing.status === TaskStatus.Completed ||
    existing.status === TaskStatus.FetchingMetadata
      ? TaskStatus.Downloading
      : existing.status

  const instances = existing.instances.map((instance) =>
    instance.gid === oldGid
      ? {
          ...instance,
          gid: nextGid,
          diskPath: nextDiskPath,
          status,
          progress: 0,
          totalBytes: 0,
          downloadedBytes: 0,
          updatedAt: now,
        }
      : { ...instance }
  )

  return {
    ...existing,
    engineTaskId: nextGid,
    ...(identityPatch ?? {}),
    infoHash: followedRaw?.infoHash || existing.infoHash,
    status,
    progress: 0,
    totalBytes: 0,
    downloadedBytes: 0,
    sizeWhenDone: 0,
    fileCount: 0,
    finishedAt:
      existing.status === TaskStatus.Completed ? null : existing.finishedAt,
    instances,
    updatedAt: now,
  }
}

/**
 * 在常规轮询合并前先处理已完成的磁力元数据 followedBy 接力：
 * 1. 若原元数据 GID 对应已登记任务，则原地将其绑定到真实 BT GID 并更新占位名；
 * 2. 将原元数据 GID 放入 skippedGids 并清理引擎历史，避免重复任务与残留哈希任务。
 */
export async function reconcileFollowedMagnetTasks(
  rawTasks: readonly Aria2TaskStatus[],
  deps: MagnetFollowReconcileDeps,
  now = Date.now()
): Promise<MagnetFollowReconcileResult> {
  const skippedGids = new Set<string>()
  let dirty = false
  const rawByGid = new Map<string, Aria2TaskStatus>()
  for (const raw of rawTasks) {
    rawByGid.set(raw.gid, raw)
  }

  const handoffs = new Map<string, string>()
  for (const raw of rawTasks) {
    const nextGid = getFollowedBtGid(raw)
    if (nextGid) handoffs.set(raw.gid, nextGid)
  }
  // Active polls and start notifications can see the child before the
  // completed metadata row. aria2 reports the link in both directions.
  for (const raw of rawTasks) {
    if (
      !raw.following ||
      raw.following === raw.gid ||
      !raw.infoHash ||
      !raw.bittorrent
    )
      continue
    const owner = deps.taskManager.getByEngineTaskId(raw.following)
    if (
      owner?.type === TaskType.Magnet &&
      owner.engineTaskId === raw.following &&
      (!owner.infoHash || owner.infoHash === raw.infoHash) &&
      !handoffs.has(raw.following)
    ) {
      handoffs.set(raw.following, raw.gid)
    }
  }

  for (const [oldGid, nextGid] of handoffs) {
    skippedGids.add(oldGid)
    const existing = deps.taskManager.getByEngineTaskId(oldGid)
    if (deps.taskManager.isEngineTaskIdRetired(oldGid)) {
      if (existing) skippedGids.add(nextGid)
      continue
    }
    if (!existing) {
      deps.retireMetadataGid(oldGid)
      continue
    }

    // A previously split task must not lose its metadata result while the
    // child belongs to a different application task.
    const nextOwner = deps.taskManager.getByEngineTaskId(nextGid)
    if (nextOwner) {
      if (nextOwner.id === existing.id) deps.retireMetadataGid(oldGid)
      continue
    }

    skippedGids.add(nextGid)
    if (deps.taskManager.isEngineTaskIdRetired(nextGid)) continue
    deps.taskManager.reserveEngineTaskId(nextGid)
    const context = { taskId: existing.id, fromGid: oldGid, toGid: nextGid }
    try {
      let followedRaw = rawByGid.get(nextGid)
      if (!followedRaw && deps.lookupFollowedTask) {
        try {
          followedRaw = (await deps.lookupFollowedTask(nextGid)) ?? undefined
        } catch (err) {
          deps.log.warn(
            { ...context, err },
            'failed to lookup followed BT task during magnet rebind'
          )
        }
      }
      const rebind = async () => {
        if (deps.taskManager.getById(existing.id) !== existing) return false
        const rebound = buildReboundMagnetTask(
          existing,
          oldGid,
          nextGid,
          followedRaw,
          now
        )
        await deps.persistTask(rebound)
        if (deps.taskManager.getById(existing.id) !== existing) return false
        deps.taskManager.set(existing.id, rebound)
        deps.log.info(
          { ...context, name: rebound.name },
          'rebound direct magnet task to followed BT gid'
        )
        return true
      }
      const rebound = deps.runTaskMutation
        ? await deps.runTaskMutation([existing.id], rebind)
        : await rebind()
      if (!rebound) continue
      skippedGids.delete(nextGid)
      dirty = true
      deps.retireMetadataGid(oldGid)
    } catch (err) {
      deps.log.warn(
        { ...context, err },
        'failed to persist followed magnet gid rebind'
      )
    } finally {
      deps.taskManager.releaseEngineTaskIdReservation(nextGid)
    }
  }

  return { skippedGids, dirty }
}
