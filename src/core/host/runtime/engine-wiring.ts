import type { Aria2Adapter } from '@core/engine/aria2/aria2-adapter'
import type { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import type { PollingScheduler } from '@core/engine/aria2/polling-scheduler'
import type { EventBus } from '@core/events/event-bus'
import type { RuntimeTransitionInput } from '@core/inspector-activity'
import { hasLegacyImport } from '@core/legacy-import/legacy-task-policy'
import type { Logger } from '@core/logger'
import { registerEngineCompatibilitySubscriber } from '@core/notifications/engine-compatibility-subscriber'
import { registerEngineFailureSubscriber } from '@core/notifications/engine-failure-subscriber'
import type { NotificationCenter } from '@core/notifications/notification-center'
import { createNotificationOccurrenceConsumer } from '@core/notifications/occurrence-consumer'
import type { HookAuditLog } from '@core/plugin/hooks/audit-log'
import type { HookOrchestrator } from '@core/plugin/hooks/hook-orchestrator'
import type { PluginHookRuntime } from '@core/plugin/runtime/plugin-hook-runtime'
import type { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
import type { MotrixDatabase } from '@core/session/motrix-database'
import type { SettingsManager } from '@core/settings/settings-manager'
import {
  type FinalizeArtifactCommitRequest,
  type FinalizeTaskDeps,
  finalizeTask,
} from '@core/task/actions/finalize-task'
import type { FinalNamePicker } from '@core/task/final-name-picker'
import { createFailureLogConsumer } from '@core/task/occurrences/log-consumer'
import type {
  OccurrenceConsumer,
  OccurrenceDispatcher,
} from '@core/task/occurrences/occurrence-dispatcher'
import { shouldSkipEngineCompletionFinalize } from '@core/task/should-skip-engine-completion-finalize'
import type { TaskManager } from '@core/task/task-manager'
import {
  defaultRecoveryFs,
  TaskRecoveryServiceImpl,
} from '@core/task/task-recovery-service'
import type { TorrentMetaStore } from '@core/task/torrent-meta-store'
import type { DownloadTask } from '@shared/types/task'
import { TaskType } from '@shared/types/task'
import type { TaskActivityRecorder } from '@shared/types/task-activity'
import type { TaskOccurrence } from '@shared/types/task-occurrence'

export interface CoreFinalizeDepsFactoryInput {
  taskManager: TaskManager
  persistTask: (task: DownloadTask) => Promise<void>
  persistTaskWithOccurrence: (
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ) => Promise<void>
  occurrenceDispatcher: OccurrenceDispatcher
  publishTaskUpdate: () => void
  publishTaskUpdateNow: () => void
  adapter: Aria2Adapter
  fs: FinalizeTaskDeps['fs']
  torrentMetaStore: TorrentMetaStore
  rebaseTaskFilePaths?: FinalizeTaskDeps['rebaseTaskFilePaths']
  authorizeDirectoryForTask?: FinalizeTaskDeps['authorizeDirectoryForTask']
  recordInPlaceOutput?: FinalizeTaskDeps['recordInPlaceOutput']
  removeTaskOutput?: FinalizeTaskDeps['removeTaskOutput']
  settingsManager: Pick<SettingsManager, 'getEngine'>
  eventBus: EventBus
  getActivityRecorder: () => TaskActivityRecorder
  getHookRuntime: () => {
    orchestrator: HookOrchestrator
    auditLog: HookAuditLog
    pluginHookRuntime: PluginHookRuntime | null
    durableFinalizeRuntime: DurableFinalizeRuntime
  }
  recordTransition: (input: RuntimeTransitionInput) => void | Promise<void>
  runTaskMutation: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
  log: Logger
  finalNamePicker: FinalNamePicker
  /** Desktop 侧用于在提交落盘前规范化符号链接路径。 */
  normalizeCommitRequest?: (
    input: FinalizeArtifactCommitRequest
  ) => Promise<FinalizeArtifactCommitRequest>
}

/** 创建双端共享的 FinalizeTaskDeps 工厂，每次调用实时读取引擎做种设置与插件钩子运行时。 */
export function createFinalizeDepsFactory(
  input: CoreFinalizeDepsFactoryInput
): () => FinalizeTaskDeps {
  return () => {
    const {
      orchestrator,
      auditLog,
      pluginHookRuntime,
      durableFinalizeRuntime,
    } = input.getHookRuntime()
    return {
      taskManager: {
        getById: (id: string) => input.taskManager.getById(id),
        getAll: () => input.taskManager.getAll(),
        set: (id: string, task: DownloadTask) =>
          input.taskManager.set(id, task),
        setReservedEngineTaskOwner: (
          id: string,
          task: DownloadTask,
          engineTaskId: string
        ) =>
          input.taskManager.setReservedEngineTaskOwner(id, task, engineTaskId),
        reserveEngineTaskId: (engineTaskId: string) =>
          input.taskManager.reserveEngineTaskId(engineTaskId),
        releaseEngineTaskIdReservation: (engineTaskId: string) =>
          input.taskManager.releaseEngineTaskIdReservation(engineTaskId),
        retireEngineTaskIdReservation: (engineTaskId: string) =>
          input.taskManager.retireEngineTaskIdReservation(engineTaskId),
        persist: input.persistTask,
      },
      persistTaskWithOccurrence: input.persistTaskWithOccurrence,
      occurrenceDispatcher: input.occurrenceDispatcher,
      publishTaskUpdate: input.publishTaskUpdate,
      publishTaskUpdateNow: input.publishTaskUpdateNow,
      adapter: input.adapter,
      fs: input.fs,
      torrentMetaStore: input.torrentMetaStore,
      ...(input.rebaseTaskFilePaths
        ? { rebaseTaskFilePaths: input.rebaseTaskFilePaths }
        : {}),
      ...(input.authorizeDirectoryForTask
        ? { authorizeDirectoryForTask: input.authorizeDirectoryForTask }
        : {}),
      ...(input.recordInPlaceOutput
        ? { recordInPlaceOutput: input.recordInPlaceOutput }
        : {}),
      ...(input.removeTaskOutput
        ? { removeTaskOutput: input.removeTaskOutput }
        : {}),
      settings: {
        get: () => {
          const engine = input.settingsManager.getEngine()
          return {
            bt: { seedTime: engine.seedTime, seedRatio: engine.seedRatio },
          }
        },
      },
      eventBus: input.eventBus,
      activityRecorder: input.getActivityRecorder(),
      orchestrator,
      auditLog,
      recordTransition: input.recordTransition,
      runTaskMutation: input.runTaskMutation,
      log: input.log,
      finalNamePicker: input.finalNamePicker,
      commitFinalizedArtifact: async (req: FinalizeArtifactCommitRequest) => {
        const normalized = input.normalizeCommitRequest
          ? await input.normalizeCommitRequest(req)
          : req
        const post =
          normalized.occurrence?.type === 'terminal' && pluginHookRuntime
            ? await pluginHookRuntime.prepareTerminal(
                normalized.task,
                normalized.occurrence
              )
            : { postDeliveries: [], beforeCommit: () => undefined }
        await durableFinalizeRuntime.commit({
          ...normalized,
          postDeliveries: post.postDeliveries,
          beforeCommit: () => {
            normalized.beforeCommit?.()
            post.beforeCommit()
          },
        })
      },
    }
  }
}

export interface CoreRuntimeSubscribersInput {
  motrixDb: MotrixDatabase
  eventBus: EventBus
  notificationCenter: NotificationCenter
  occurrenceDispatcher: OccurrenceDispatcher
  taskManager: TaskManager
  log: Logger
  recordInspectorOccurrence: (
    occurrence: TaskOccurrence
  ) => void | Promise<void>
  dnsFallbackConsumer: {
    name: string
    consume: OccurrenceConsumer
  }
}

/** 统一注册引擎告警、兼容性提示及四大任务终态 Occurrence 消费者。 */
export function registerCoreRuntimeSubscribers(
  input: CoreRuntimeSubscribersInput
): void {
  const {
    motrixDb,
    eventBus,
    notificationCenter,
    occurrenceDispatcher,
    taskManager,
    log,
    recordInspectorOccurrence,
    dnsFallbackConsumer,
  } = input

  registerEngineFailureSubscriber({
    motrixDb,
    eventBus,
    notificationCenter,
    log,
  })
  registerEngineCompatibilitySubscriber({
    eventBus,
    notificationCenter,
    log,
  })

  occurrenceDispatcher.register(
    'task-inspector-activity-timeline',
    recordInspectorOccurrence
  )
  const failureLogConsumer = createFailureLogConsumer(log)
  occurrenceDispatcher.register(
    failureLogConsumer.name,
    failureLogConsumer.consume
  )
  const notificationConsumer = createNotificationOccurrenceConsumer({
    center: notificationCenter,
    getTaskName: (id) => taskManager.getById(id)?.name ?? null,
  })
  occurrenceDispatcher.register(
    notificationConsumer.name,
    notificationConsumer.consume
  )
  occurrenceDispatcher.register(
    dnsFallbackConsumer.name,
    dnsFallbackConsumer.consume
  )
}

export interface CoreRecoveryServiceInput {
  canRecoverAutomatically?: (task: DownloadTask) => boolean
  hasPendingFinalization: (taskId: string) => Promise<boolean>
  taskManager: TaskManager
  persistTask: (task: DownloadTask) => Promise<void>
  persistTaskWithOccurrence: (
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ) => Promise<void>
  occurrenceDispatcher: OccurrenceDispatcher
  db: MotrixDatabase
  adapter: Pick<Aria2Adapter, 'listActiveAndWaiting'>
  buildFinalizeDeps: () => FinalizeTaskDeps
  activityRecorder: TaskActivityRecorder
  recordTransition: (input: RuntimeTransitionInput) => void | Promise<void>
  runTaskMutation: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
  log: Logger
}

/** 创建双端共用的启动期未完成任务恢复服务实例。 */
export function createCoreRecoveryService(
  input: CoreRecoveryServiceInput
): TaskRecoveryServiceImpl {
  return new TaskRecoveryServiceImpl({
    ...(input.canRecoverAutomatically
      ? { canRecoverAutomatically: input.canRecoverAutomatically }
      : {}),
    hasPendingFinalization: input.hasPendingFinalization,
    taskManager: {
      getAll: () => input.taskManager.getAll(),
      set: (id: string, task: DownloadTask) => input.taskManager.set(id, task),
      persist: input.persistTask,
    },
    persistTaskWithOccurrence: input.persistTaskWithOccurrence,
    occurrenceDispatcher: input.occurrenceDispatcher,
    db: input.db,
    adapter: {
      listActiveAndWaiting: () => input.adapter.listActiveAndWaiting(),
    },
    fs: defaultRecoveryFs,
    finalizeTask: (taskId, recoverySha256) =>
      finalizeTask(taskId, { ...input.buildFinalizeDeps(), recoverySha256 }),
    activityRecorder: input.activityRecorder,
    recordTransition: input.recordTransition,
    runTaskMutation: input.runTaskMutation,
    log: input.log,
  })
}

export interface EngineCompletionAndPollingInput {
  adapter: Aria2Adapter
  rpcClient: Aria2RpcClient
  pollingScheduler: PollingScheduler
  taskManager: TaskManager
  buildFinalizeDeps: () => FinalizeTaskDeps
  runShellAsyncWork: (label: string, operation: () => Promise<void>) => void
  log: Logger
  /** Desktop 侧针对 legacy HTTP 导入完成的特化清理钩子；返回 true 表示已消费。 */
  handleLegacyHttpComplete?: (task: DownloadTask) => Promise<boolean>
}

/** 统一绑定 aria2 BT/HTTP 完成落盘回调与 6 路 RPC 通知到轮询调度器。 */
export function bindEngineCompletionAndPolling(
  input: EngineCompletionAndPollingInput
): Array<() => void> {
  const {
    adapter,
    rpcClient,
    pollingScheduler,
    taskManager,
    buildFinalizeDeps,
    runShellAsyncWork,
    log,
    handleLegacyHttpComplete,
  } = input

  adapter.onBtDownloadComplete((engineTaskId) => {
    runShellAsyncWork('BT finalize', async () => {
      const task = taskManager.getByEngineTaskId(engineTaskId)
      if (!task) return
      if (shouldSkipEngineCompletionFinalize(task)) {
        log.debug(
          {
            taskId: task.id,
            engineTaskId,
            status: task.status,
            transitionPhase: task.transitionPhase,
          },
          'skip finalize for already-finalized or in-flight BT task'
        )
        return
      }
      try {
        await finalizeTask(task.id, buildFinalizeDeps())
      } catch (err) {
        log.error({ err, taskId: task.id }, 'finalizeTask failed (BT)')
      }
    })
  })

  adapter.onDownloadComplete((engineTaskId) => {
    runShellAsyncWork('HTTP finalize', async () => {
      const task = taskManager.getByEngineTaskId(engineTaskId)
      if (!task) return
      if (
        task.type !== TaskType.Http &&
        task.type !== TaskType.Ftp &&
        !hasLegacyImport(task)
      ) {
        return
      }
      if (handleLegacyHttpComplete && (await handleLegacyHttpComplete(task))) {
        return
      }
      if (shouldSkipEngineCompletionFinalize(task)) return
      try {
        await finalizeTask(task.id, buildFinalizeDeps())
      } catch (err) {
        log.error({ err, taskId: task.id }, 'finalizeTask failed (HTTP)')
      }
    })
  })

  return [
    rpcClient.onDownloadStart((event) => {
      pollingScheduler.handleNotification('aria2.onDownloadStart', event)
    }),
    rpcClient.onDownloadPause((event) => {
      pollingScheduler.handleNotification('aria2.onDownloadPause', event)
    }),
    rpcClient.onDownloadComplete((event) => {
      pollingScheduler.handleNotification('aria2.onDownloadComplete', event)
    }),
    rpcClient.onDownloadStop((event) => {
      pollingScheduler.handleNotification('aria2.onDownloadStop', event)
    }),
    rpcClient.onDownloadError((event) => {
      pollingScheduler.handleNotification('aria2.onDownloadError', event)
    }),
    rpcClient.onBtDownloadComplete((event) => {
      pollingScheduler.handleNotification('aria2.onBtDownloadComplete', event)
    }),
  ]
}
