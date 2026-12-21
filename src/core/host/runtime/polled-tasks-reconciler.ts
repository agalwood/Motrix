import type { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import type { PollingTaskUpdateSource } from '@core/engine/aria2/polling-scheduler'
import { TASK_STATUS_FIELDS } from '@core/engine/aria2/task-status-fields'
import { translateRawToTask } from '@core/engine/aria2/translate'
import type { Aria2TaskStatus } from '@core/engine/aria2/types'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import { newTaskId } from '@core/lib/ids'
import type { Logger } from '@core/logger'
import type { SessionManager } from '@core/session/session-manager'
import { commitPolledTerminalTransition } from '@core/task/actions/shared'
import {
  hasEngineTaskDelta,
  mergeEngineTask,
} from '@core/task/merge-engine-task'
import type { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import type { TaskManager } from '@core/task/task-manager'
import { reconcileFollowedMagnetTasks } from '@core/torrent/magnet-follow-reconciler'
import { EngineState } from '@shared/types/engine'
import type { DownloadTask } from '@shared/types/task'
import type { TaskOccurrence } from '@shared/types/task-occurrence'

export type PolledTerminalTransitionOutcome = Awaited<
  ReturnType<typeof commitPolledTerminalTransition>
>

export interface PolledTasksReconcilerDeps {
  supervisor: Pick<EngineSupervisor, 'getState'>
  rpcClient: Pick<Aria2RpcClient, 'tellStatus'>
  taskManager: TaskManager
  sessionManager: Pick<SessionManager, 'requestSave'>
  occurrenceDispatcher: OccurrenceDispatcher
  persistTask: (task: DownloadTask) => Promise<void>
  persistTaskWithOccurrence: (
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ) => Promise<void>
  publishTaskUpdate: () => void
  log: Logger
  retireMetadataGid: (gid: string) => void
  /** 返回 true 时跳过该引擎任务（如媒体分段或待确认的磁力元数据任务）。 */
  observeMetadata?: (task: DownloadTask) => boolean
  reconcileOutputs?: (tasks: DownloadTask[]) => Promise<void>
  shouldSkipRawTask: (raw: Aria2TaskStatus) => boolean
  observeCompletedCleanup?: (task: DownloadTask) => Promise<boolean>
  runTaskMutation: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
  createParent: (
    task: DownloadTask,
    persistParent: () => Promise<void>
  ) => Promise<void>
  recordAuthoritativeReconnectAnchors?: (tasks: DownloadTask[]) => Promise<void>
  recordSamples?: (tasks: DownloadTask[]) => void
  /** 已有任务状态变更且持久化成功后的宿主扩展（Desktop 侧做过渡保存与终态清理）。 */
  onExistingStatusChanged?: (
    existing: DownloadTask,
    merged: DownloadTask,
    outcome: PolledTerminalTransitionOutcome
  ) => void
  /** 任务出现非空文件列表时的宿主扩展（Desktop 侧补全 task_files）。 */
  onTaskFilesAvailable?: (taskId: string, engineTaskId: string) => void
}

/** 创建 Electron 与 Server 共享的轮询任务对账与持久化处理器。 */
export function createPolledTasksHandler(
  deps: PolledTasksReconcilerDeps
): (
  rawTasks: Aria2TaskStatus[],
  source: PollingTaskUpdateSource
) => Promise<void> {
  const {
    supervisor,
    rpcClient,
    taskManager,
    sessionManager,
    occurrenceDispatcher,
    persistTask,
    persistTaskWithOccurrence,
    publishTaskUpdate,
    log,
    retireMetadataGid,
    shouldSkipRawTask,
    observeCompletedCleanup,
    runTaskMutation,
    createParent,
    recordAuthoritativeReconnectAnchors,
    recordSamples,
    onExistingStatusChanged,
    onTaskFilesAvailable,
  } = deps

  return async (rawTasks, source) => {
    if (supervisor.getState() !== EngineState.Ready) return
    let dirty = false

    // 优先接力已完成并自动跟进真实 BT 子任务的磁力元数据记录，防止残留哈希命名磁力任务 (#2552, #2569)
    const followedResult = await reconcileFollowedMagnetTasks(rawTasks, {
      taskManager,
      persistTask,
      lookupFollowedTask: (gid) =>
        rpcClient.tellStatus(gid, TASK_STATUS_FIELDS),
      retireMetadataGid,
      log,
    })
    if (followedResult.dirty) dirty = true

    for (const raw of rawTasks) {
      if (followedResult.skippedGids.has(raw.gid)) continue
      if (shouldSkipRawTask(raw)) continue
      // 防止已被删除或替换 GID 的旧轮询快照被误判为孤儿任务
      if (taskManager.isEngineTaskIdRetired(raw.gid)) continue

      const translated = translateRawToTask(raw)
      if (deps.observeMetadata?.(translated)) continue
      if (
        observeCompletedCleanup &&
        (await observeCompletedCleanup(translated))
      ) {
        dirty = true
        continue
      }

      const existing = taskManager.getByEngineTaskId(raw.gid)
      if (existing) {
        const merged = mergeEngineTask(existing, translated)
        if (!hasEngineTaskDelta(existing, merged)) continue

        let publishedTerminal = false
        if (existing.status !== merged.status) {
          log.info(
            {
              gid: raw.gid,
              taskId: existing.id,
              from: existing.status,
              to: merged.status,
            },
            'task status changed'
          )
          const outcome = await commitPolledTerminalTransition(
            existing.status,
            merged,
            {
              isCurrent: () => taskManager.getById(existing.id) === existing,
              persistTaskWithOccurrence,
              occurrenceDispatcher,
              publish: (task) => taskManager.set(task.id, task),
              runTaskMutation,
              log,
            }
          )
          if (outcome === 'persist-failed' || outcome === 'stale') continue
          publishedTerminal = outcome === 'published'
          onExistingStatusChanged?.(existing, merged, outcome)
        }

        if (!publishedTerminal && taskManager.getById(existing.id) !== existing)
          continue

        if (merged.fileCount > 0) {
          onTaskFilesAvailable?.(existing.id, merged.engineTaskId)
        }

        if (!publishedTerminal) {
          taskManager.set(existing.id, merged)
          // 直连磁力在轮询中补全真实名称与路径后立刻触发一次保存，避免退出丢失 (#2569)
          if (
            existing.name !== merged.name ||
            existing.finalName !== merged.finalName ||
            existing.diskPath !== merged.diskPath ||
            existing.finalPath !== merged.finalPath
          ) {
            void sessionManager
              .requestSave()
              .catch((err: unknown) =>
                log.warn(
                  { err, taskId: existing.id },
                  'direct magnet identity save failed'
                )
              )
          }
        }
        dirty = true
      } else {
        const id = newTaskId()
        const discoveredTask: DownloadTask = { ...translated, id }
        try {
          await createParent(discoveredTask, () => persistTask(discoveredTask))
        } catch (err) {
          log.warn(
            { err, gid: raw.gid, taskId: id },
            'engine task adoption failed'
          )
          continue
        }
        taskManager.set(id, discoveredTask)
        log.info(
          { gid: raw.gid, taskId: id, name: translated.name },
          'new task discovered from engine'
        )
        if (translated.fileCount > 0) {
          onTaskFilesAvailable?.(id, raw.gid)
        }
        dirty = true
      }
    }

    const tasks = taskManager.getAll()
    if (source === 'authoritative-poll') {
      await deps.reconcileOutputs?.(tasks)
      await recordAuthoritativeReconnectAnchors?.(tasks)
    }
    recordSamples?.(tasks)
    if (dirty) publishTaskUpdate()
  }
}
