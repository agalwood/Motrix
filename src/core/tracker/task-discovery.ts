import type { EngineAdapter } from '@core/engine/engine-adapter'
import { hasLegacyImport } from '@core/legacy-import/legacy-task-policy'
import type { TaskManager } from '@core/task/task-manager'
import type { MagnetTracker } from '@core/torrent/magnet-tracker'
import { parseMagnet } from '@motrix/torrent'
import { AppError, ErrorCode } from '@shared/errors'
import {
  type DiscoveryDetail,
  discoveryEditSchema,
  discoveryRequestSchema,
  discoveryRetrySchema,
} from '@shared/schemas/magnet-resolution'
import {
  type DownloadTask,
  TaskInstancePhase,
  TaskStatus,
  TaskType,
} from '@shared/types/task'
import { canRetryMagnetMetadata } from '@shared/types/task-actions'

type Reader = Pick<TaskManager, 'getById'>
function owner(tasks: Reader, taskId: string, gid: string) {
  const task = tasks.getById(taskId)
  if (
    !task ||
    task.engineTaskId !== gid ||
    hasLegacyImport(task) ||
    (task.type !== TaskType.Bt && task.type !== TaskType.Magnet)
  )
    throw new AppError(ErrorCode.TaskNotFound, 'Tracker task changed')
  return task
}

function originals(task: DownloadTask) {
  const uri =
    task.uris.find((uri) => /^magnet:/i.test(uri)) ??
    task.instances
      .find((i) => i.gid === task.engineTaskId)
      ?.uris.find((uri) => /^magnet:/i.test(uri))
  if (!uri) return []
  try {
    return [...new Set(parseMagnet(uri).trackers)]
  } catch {
    return []
  }
}

function resolving(task: DownloadTask) {
  return (
    task.status === TaskStatus.FetchingMetadata ||
    (task.type === TaskType.Magnet &&
      (task.status === TaskStatus.Paused || task.status === TaskStatus.Queued))
  )
}

// Only the open inspector uses this snapshot. URLs never enter task broadcasts.
export function discoveryQuery(
  tasks: Reader,
  engine: EngineAdapter,
  timeout: () => number,
  serverAllowList?: readonly string[],
  pins: () => readonly string[] = () => []
) {
  return async (raw: unknown): Promise<DiscoveryDetail> => {
    const { taskId, engineGid: gid } = discoveryRequestSchema.parse(raw)
    const task = owner(tasks, taskId, gid)
    const pinned = pins().filter(
      (url) => !serverAllowList || serverAllowList.includes(url)
    )
    if (canRetryMagnetMetadata(task)) {
      const original = originals(task)
      return {
        resolution: null,
        budgetMs: null,
        trackers: original,
        pinned,
        original,
        reports: [],
        retry: true,
        editable: Boolean(
          !task.bt?.isPrivate &&
            engine.canEditMagnetTrackers?.() &&
            (!serverAllowList || serverAllowList.length > 0)
        ),
      }
    }
    const pending = resolving(task)
    const instance = task.instances.find(
      (i) =>
        i.gid === gid && i.phase === TaskInstancePhase.MagnetMetadataResolution
    )
    const [resolution, trackers, reports] = await Promise.all([
      pending ? engine.getMagnetResolution?.(gid) : null,
      pending ? engine.getMagnetTrackers?.(gid) : [],
      engine.getTrackerReports?.(gid).catch(() => []),
    ])
    const current = owner(tasks, taskId, gid)
    if (resolving(current) !== pending)
      throw new AppError(ErrorCode.TaskNotFound, 'Tracker phase changed')
    const budgetMs =
      instance && pending
        ? timeout() *
          1000 *
          (instance.payload.metadataTimeoutMultiplier === 2 ? 2 : 1)
        : null
    return {
      resolution: resolution ?? null,
      trackers: trackers ?? [],
      reports: reports ?? [],
      budgetMs,
      original: pending ? originals(current) : [],
      pinned: pending ? pinned : [],
      editable: Boolean(
        pending &&
          resolution?.trackerRevision != null &&
          engine.setMagnetTrackers &&
          trackers &&
          !current.bt?.isPrivate &&
          (!serverAllowList || serverAllowList.length > 0) &&
          ['queued', 'paused', 'resolving'].includes(resolution.state) &&
          resolution.milestones.infoVerifiedMs === undefined
      ),
    }
  }
}

export function discoveryCommand(
  tasks: Reader,
  engine: EngineAdapter,
  mutate: <T>(ids: readonly string[], op: () => Promise<T>) => Promise<T>,
  server?: {
    allow: readonly string[]
    authorize?: (task: DownloadTask) => Promise<void>
  },
  retry?: Pick<MagnetTracker, 'retryMetadata'>
) {
  return async (raw: unknown) => {
    const retryInput = discoveryRetrySchema.safeParse(raw)
    const input = retryInput.success
      ? retryInput.data
      : discoveryEditSchema.parse(raw)
    const { taskId, engineGid: gid } = input
    const check = async () => {
      const task = owner(tasks, taskId, gid)
      if (server) {
        await server.authorize?.(task)
        const allowed = new Set([...server.allow, ...originals(task)])
        if (
          !server.allow.length ||
          input.trackers.some((url) => !allowed.has(url))
        )
          throw new AppError(
            ErrorCode.TaskSourceInvalid,
            'Tracker is outside the server allowlist'
          )
      }
      const current = owner(tasks, taskId, gid)
      if (current.bt?.isPrivate)
        throw new AppError(
          ErrorCode.EngineFeatureUnavailable,
          'Private torrent'
        )
      return current
    }
    if ('retry' in input) {
      const task = await check()
      if (
        !retry ||
        !canRetryMagnetMetadata(task) ||
        !engine.canEditMagnetTrackers?.()
      )
        throw new AppError(
          ErrorCode.TaskNotRetryable,
          'Magnet retry unavailable'
        )
      // retryMetadata owns the mutation lock and checks the previous GID again inside it.
      return retry.retryMetadata(taskId, input)
    }
    return mutate([taskId], async () => {
      if (!resolving(await check()) || !engine.setMagnetTrackers)
        throw new AppError(
          ErrorCode.EngineFeatureUnavailable,
          'Magnet policy unavailable'
        )
      await engine.setMagnetTrackers(input)
    })
  }
}
