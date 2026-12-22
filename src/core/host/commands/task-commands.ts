import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import type { EventBus } from '@core/events/event-bus'
import type { Logger } from '@core/logger'
import type { MediaSelectionQueue } from '@core/media/media-selection-queue'
import type { HookAuditLog } from '@core/plugin/hooks/audit-log'
import type { HookOrchestrator } from '@core/plugin/hooks/hook-orchestrator'
import type { ActivationDispatcher } from '@core/plugin/host/activation-dispatcher'
import {
  type AppliedDownloadProxyPolicy,
  UNAVAILABLE_APPLIED_DOWNLOAD_PROXY_POLICY,
} from '@core/proxy/applied-download-proxy-policy'
import type { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
import type { MotrixDatabase } from '@core/session/motrix-database'
import type { SessionManager } from '@core/session/session-manager'
import { createDirectoryPreferencesHandlers } from '@core/settings/directory-preferences'
import type { SettingsManager } from '@core/settings/settings-manager'
import {
  clearStoppedTasks,
  pauseAllTasks,
  pauseTask,
  reAddTask,
  removeTask,
  resumeAllTasks,
  resumeTask,
  runBulkTaskAction,
  stopSeedingTask,
  toBulkTaskCommandResult,
} from '@core/task/actions'
import { moveTasks } from '@core/task/actions/move-tasks'
import type {
  TaskActionDeps,
  TaskTransitionRecordInput,
} from '@core/task/actions/shared'
import {
  acquireBtInfoHashAdmission,
  inspectBtDuplicate,
  taskCreateConflictResult,
} from '@core/task/bt-duplicate-policy'
import { parseBtFileLayout } from '@core/task/bt-storage-layout'
import {
  BtStorageService,
  type BtStorageServiceDeps,
} from '@core/task/bt-storage-service'
import { createSetBtTransferPolicyHandler } from '@core/task/bt-transfer-policy'
import {
  type CreateTaskDeps,
  handleCreateTask,
} from '@core/task/create-task-handler'
import { DirectResourceValidatorService } from '@core/task/direct-resource-validator'
import type { FileCleanupService } from '@core/task/file-cleanup-service'
import type { FinalNamePicker } from '@core/task/final-name-picker'
import type { MediaMetaStore } from '@core/task/media-meta-store'
import type { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import { createRenameTaskFileHandler } from '@core/task/rename-task-file'
import { createSetSelectedFilesHandler } from '@core/task/set-selected-files'
import {
  admitTaskCreateRequest,
  taskCreateSourceFailure,
} from '@core/task/source-admission'
import { createTaskDirectoryHistory } from '@core/task/task-directory-history'
import type { TaskManager } from '@core/task/task-manager'
import { createTaskSourcesHandlers } from '@core/task/task-sources'
import type { TorrentMetaStore } from '@core/task/torrent-meta-store'
import { confirmMagnetSelection } from '@core/torrent/confirm-magnet-selection'
import type { MagnetTracker } from '@core/torrent/magnet-tracker'
import type { TrackerManager } from '@core/tracker'
import { discoveryCommand } from '@core/tracker/task-discovery'
import { AppError, ErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import type { CommandHandlerMap } from '@shared/protocol/handler-types'
import {
  type TaskCreateCommandResult,
  type TaskCreateRequest,
  taskCreateRequestSchema,
} from '@shared/schemas/add-task'
import { btStorageRequestSchema } from '@shared/schemas/bt-storage'
import {
  reAddTaskPayloadSchema,
  removeTasksPayloadSchema,
  taskIdsPayloadSchema,
} from '@shared/schemas/bulk-task-command'
import { moveTasksPayloadSchema } from '@shared/schemas/move-tasks'
import { removeTaskPayloadSchema } from '@shared/schemas/remove-task'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus } from '@shared/types/task'
import { canRetryMagnetMetadata } from '@shared/types/task-actions'
import type { TaskActivityRecorder } from '@shared/types/task-activity'
import type { TaskOccurrence } from '@shared/types/task-occurrence'
import { z } from 'zod'

/** 双端共享任务命令层依赖与宿主扩展点。 */
export interface CoreTaskCommandContext {
  log: Logger
  supervisor: EngineSupervisor
  settingsManager: SettingsManager
  adapter: EngineAdapter
  nativeFileMutation?: import('@core/task/native-artifact-mutation').NativeArtifactMutation
  persistTaskFiles?: SessionManager['persistTaskFiles']
  magnetTrackerAllowList?: readonly string[]
  trackerManager: TrackerManager
  finalNamePicker: FinalNamePicker
  mediaMetaStore: MediaMetaStore
  torrentMetaStore: TorrentMetaStore
  taskManager: TaskManager
  fileCleanupService: FileCleanupService
  fileCleanupForTask?: (task: DownloadTask) => FileCleanupService
  eventBus: EventBus
  appliedDownloadProxyPolicy: AppliedDownloadProxyPolicy
  motrixDatabase: MotrixDatabase
  taskPersistence: Pick<SessionManager, 'runExclusivePersistence'>
  pluginActivation: ActivationDispatcher
  hookAuditLog?: HookAuditLog
  hookOrchestrator?: HookOrchestrator
  magnetTracker: MagnetTracker
  activityRecorder: TaskActivityRecorder
  mediaSelections?: MediaSelectionQueue
  bindMediaCreate?: (
    fn: (req: TaskCreateRequest) => Promise<TaskCreateCommandResult>
  ) => void
  recoverFinalization?: (taskId: string, sha256?: string) => Promise<void>
  waitForTasksReady?: () => Promise<void>
  prepareSaveDir: (requested: string) => Promise<string>
  /** 仅当宿主需要对 magnet 替换 BT 的目标目录做额外策略校验时提供（如 Server 路径白名单）。 */
  prepareSwapSaveDir?: (requested: string) => Promise<string>
  authorizeBtDirectory: (directory: string) => Promise<string>
  resolvePreferenceDirectory?: (value: string) => Promise<string>
  trackDirectoryHistoryWork?: <T>(operation: () => Promise<T>) => Promise<T>
  resolveMedia?: CreateTaskDeps['resolveMedia']
  dispatchMux?: CreateTaskDeps['dispatchMux']
  getMediaSegmentGids?: (taskId: string) => string[]
  cancelMedia?: (taskId: string) => Promise<void>
  afterTaskCreated?: () => Promise<void>
  mapCreateTaskError?: (error: unknown) => unknown
  authorizeTaskWrite?: (task: DownloadTask) => Promise<void>
  authorizeTaskRemoval?: (task: DownloadTask) => Promise<void>
  authorizeOutputWrite?: (output: string) => Promise<void>
  authorizeRecheck?: (task: DownloadTask) => Promise<void>
  prepareStorageBinding?: BtStorageServiceDeps['prepareStorageBinding']
  btStorageRuntime?: Pick<
    DurableFinalizeRuntime,
    'commit' | 'withArtifactLease' | 'hasPendingFinalization'
  >
  persistBtStorage?: (
    task: DownloadTask,
    sourceRoot: string,
    targetRoot: string
  ) => Promise<void>
  persistTask?: NonNullable<TaskActionDeps['persistTask']>
  persistTaskWithPluginMetadata?: NonNullable<
    CreateTaskDeps['persistTaskWithPluginMetadata']
  >
  persistTaskWithOccurrence?: (
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ) => Promise<void>
  occurrenceDispatcher?: Pick<OccurrenceDispatcher, 'dispatch'>
  recordTransition?: (input: TaskTransitionRecordInput) => void | Promise<void>
  deleteParentTasks?: NonNullable<TaskActionDeps['deleteParentTasks']>
  runTaskMutation: NonNullable<TaskActionDeps['runTaskMutation']>
  parentTaskCreated?: (
    task: DownloadTask,
    persistParent: () => void | Promise<void>
  ) => Promise<void>
  publishTaskUpdate: TaskActionDeps['publishTaskUpdate']
  publishTaskUpdateNow: TaskActionDeps['publishTaskUpdateNow']
}

export interface CoreTaskCommandsResult {
  handlers: CommandHandlerMap
  activatePluginsForTask: (
    taskType: 'http' | 'bt' | 'magnet',
    url: string
  ) => Promise<void>
  createAndPersist: (
    request: Parameters<typeof handleCreateTask>[0],
    deps?: CreateTaskDeps,
    options?: Parameters<typeof handleCreateTask>[2]
  ) => Promise<TaskCreateCommandResult>
  directoryHistory: ReturnType<typeof createTaskDirectoryHistory>
}

/** 构建双端共用的任务创建、控制、BT 存储、目录历史等命令处理器。 */
export function buildCoreTaskCommands(
  ctx: CoreTaskCommandContext
): CoreTaskCommandsResult {
  const {
    log,
    supervisor,
    settingsManager,
    adapter,
    trackerManager,
    finalNamePicker,
    mediaMetaStore,
    torrentMetaStore,
    taskManager,
    fileCleanupService,
    eventBus,
    appliedDownloadProxyPolicy,
    motrixDatabase,
    taskPersistence,
    pluginActivation,
    hookAuditLog,
    hookOrchestrator,
    magnetTracker,
    activityRecorder,
    waitForTasksReady,
    persistTask: injectedPersistTask,
    persistTaskWithPluginMetadata,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    recordTransition,
    deleteParentTasks: injectedDeleteParentTasks,
    runTaskMutation,
    parentTaskCreated: injectedParentTaskCreated,
    publishTaskUpdate,
    publishTaskUpdateNow,
  } = ctx

  const persistTask =
    injectedPersistTask ?? (async (_task: DownloadTask) => undefined)
  const deleteParentTasks =
    injectedDeleteParentTasks ??
    (async (
      _taskIds: readonly string[],
      deleteParents: () => void | Promise<void>
    ) => {
      await deleteParents()
    })
  const parentTaskCreated =
    injectedParentTaskCreated ??
    (async (_task: DownloadTask, persistParent: () => void | Promise<void>) => {
      await persistParent()
    })

  const createDeps: CreateTaskDeps = {
    allowManualPageExtraction: true,
    ...(ctx.resolveMedia ? { resolveMedia: ctx.resolveMedia } : {}),
    ...(ctx.dispatchMux ? { dispatchMux: ctx.dispatchMux } : {}),
    adapter,
    directResourceValidator: new DirectResourceValidatorService(),
    directResourceProxyPolicy:
      appliedDownloadProxyPolicy ?? UNAVAILABLE_APPLIED_DOWNLOAD_PROXY_POLICY,
    settingsManager,
    finalNamePicker,
    torrentMetaStore,
    taskManager,
    eventBus,
    publishTaskUpdate,
    activityRecorder,
    orchestrator: hookOrchestrator,
    auditLog: hookAuditLog,
    db: motrixDatabase.database,
    prepareSaveDir: ctx.prepareSaveDir,
    persistTask,
    persistTaskWithPluginMetadata,
    parentTaskCreated,
    rollbackTaskCreation: (taskId: string) =>
      taskPersistence.runExclusivePersistence(() =>
        deleteParentTasks([taskId], () => {
          motrixDatabase.deleteTask(taskId)
        })
      ),
    runTaskMutation,
    waitForEngineReady: async () => {
      await supervisor.waitUntilReady()
      await waitForTasksReady?.()
    },
    assertEngineReady: () => supervisor.assertReady(),
  }

  const pauseResumeDeps = {
    authorizeTaskWrite: ctx.authorizeTaskWrite,
    getMediaSegmentGids: ctx.getMediaSegmentGids,
    onPauseRequested: (taskId: string) =>
      trackerManager.noteTaskControl?.(taskId, true),
    onResumeRequested: (taskId: string) =>
      trackerManager.noteTaskControl?.(taskId, false),
    taskManager,
    adapter,
    eventBus,
    log,
    persistTask,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    recordTransition,
    runTaskMutation,
    publishTaskUpdate,
    publishTaskUpdateNow,
  }

  const stopSeedingDeps = {
    taskManager,
    adapter,
    eventBus,
    log,
    persist: persistTask,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    recordTransition,
    runTaskMutation,
    publishTaskUpdate,
    publishTaskUpdateNow,
  }

  const reAddDeps = {
    getStoredTaskFiles: (taskId: string) => motrixDatabase.getTaskFiles(taskId),
    authorizeTaskWrite: ctx.authorizeTaskWrite,
    authorizeTaskRemoval: ctx.authorizeTaskRemoval,
    recoverFinalization: ctx.recoverFinalization,
    taskManager,
    adapter,
    eventBus,
    log,
    torrentMetaStore,
    persistTask,
    recordTransition,
    runTaskMutation,
    publishTaskUpdate,
    publishTaskUpdateNow,
    getDirectResourceProxyOptions: () => {
      const snapshot = (
        appliedDownloadProxyPolicy ?? UNAVAILABLE_APPLIED_DOWNLOAD_PROXY_POLICY
      ).snapshot()
      return snapshot
        ? { ...snapshot, userAgent: settingsManager.getEngine().userAgent }
        : null
    },
    directResourceProxyPolicy:
      appliedDownloadProxyPolicy ?? UNAVAILABLE_APPLIED_DOWNLOAD_PROXY_POLICY,
  }

  const btStorage =
    ctx.btStorageRuntime && ctx.persistBtStorage
      ? new BtStorageService({
          authorizeOutputWrite: ctx.authorizeOutputWrite,
          prepareStorageBinding: ctx.prepareStorageBinding,
          authorizeRecheck: ctx.authorizeRecheck,
          ...reAddDeps,
          runtime: ctx.btStorageRuntime,
          persistStorage: ctx.persistBtStorage,
          authorizeDirectory: ctx.authorizeBtDirectory,
        })
      : null

  createDeps.reuseExistingBt = (taskId) => reAddTask(taskId, reAddDeps)
  if (btStorage) {
    createDeps.relocateExistingBt = async (taskId, directory, name) => {
      const result = await btStorage.run(
        { taskId, mode: 'locate', directory, name, resume: true },
        true
      )
      if ('error' in result)
        throw new AppError(
          ErrorCode.TaskNotRetryable,
          `task.storage.errors.${result.error}`
        )
      if (!result.verification.complete)
        throw new AppError(
          ErrorCode.TaskNotRetryable,
          'task.storage.incomplete'
        )
      if (result.resumeFailed)
        throw new AppError(
          ErrorCode.TaskNotRetryable,
          'task.storage.resumeFailed'
        )
    }
  }

  const removeDeps = {
    discardMediaSelection: ctx.mediaSelections
      ? (id: string) => ctx.mediaSelections?.discardTask(id)
      : undefined,
    authorizeTaskRemoval: ctx.authorizeTaskRemoval,
    fileCleanupForTask: ctx.fileCleanupForTask,
    cancelMedia: ctx.cancelMedia,
    taskManager,
    adapter,
    log,
    fileCleanupService,
    mediaMetaStore,
    torrentMetaStore,
    eventBus,
    db: motrixDatabase,
    magnetTracker,
    taskPersistence,
    deleteParentTasks,
    runTaskMutation,
    publishTaskUpdate,
    publishTaskUpdateNow,
  }

  async function activatePluginsForTask(
    taskType: 'http' | 'bt' | 'magnet',
    url: string
  ): Promise<void> {
    try {
      await pluginActivation.dispatch({ kind: 'taskAdded', taskType, url })
    } catch (err) {
      log.warn(
        { err, taskType, url },
        'plugin taskAdded dispatch failed; continuing'
      )
    }
  }

  async function createAndPersist(
    request: Parameters<typeof handleCreateTask>[0],
    deps = createDeps,
    options?: Parameters<typeof handleCreateTask>[2]
  ): Promise<TaskCreateCommandResult> {
    let result: Awaited<ReturnType<typeof handleCreateTask>>
    try {
      result = await handleCreateTask(request, deps, options)
    } catch (error) {
      const mapped = ctx.mapCreateTaskError
        ? ctx.mapCreateTaskError(error)
        : error
      const conflict =
        taskCreateSourceFailure(mapped) ?? taskCreateConflictResult(mapped)
      if (conflict) return conflict
      throw mapped
    }
    await ctx.afterTaskCreated?.()
    return result
  }

  const directoryPreferences = createDirectoryPreferencesHandlers(
    settingsManager,
    ctx.resolvePreferenceDirectory
  )
  const directoryHistory = createTaskDirectoryHistory({
    recordRecent: (dirPath) =>
      directoryPreferences.mutate({ action: 'recordRecent', path: dirPath }),
    runWork: ctx.trackDirectoryHistoryWork,
  })

  ctx.bindMediaCreate?.(
    directoryHistory.wrap(async (raw) => {
      const req = taskCreateRequestSchema.parse(raw)
      if (req.type !== 'http' || !req.requestId)
        throw new Error('Missing selection parent')
      await activatePluginsForTask('http', req.uris[0])
      return createAndPersist(req, createDeps, {
        selectionTaskId: req.requestId,
      })
    })
  )

  const mediaSelections = ctx.mediaSelections

  const handlers: CommandHandlerMap = {
    [Commands.RenameTaskFile]: createRenameTaskFileHandler({
      nativeFileMutation: ctx.nativeFileMutation,
      taskManager,
      engine: adapter,
      runTaskMutation,
      persistTask,
      persistTaskFiles: ctx.persistTaskFiles,
      runtime: ctx.btStorageRuntime,
      authorizeTaskWrite: ctx.authorizeTaskWrite,
      authorizeOutputWrite: ctx.authorizeOutputWrite,
      prepareStorageBinding: ctx.prepareStorageBinding,
      publishTaskUpdate: () => publishTaskUpdateNow?.(),
      publishFiles: (taskId) =>
        eventBus.emit(Events.TaskFilesUpdated, { taskId }),
    }),

    [Commands.SetMagnetTrackers]: discoveryCommand(
      taskManager,
      adapter,
      runTaskMutation,
      ctx.magnetTrackerAllowList === undefined
        ? undefined
        : {
            allow: ctx.magnetTrackerAllowList,
            authorize: ctx.authorizeTaskWrite,
          },
      magnetTracker
    ),
    [Commands.SetTaskSources]: createTaskSourcesHandlers({
      taskManager,
      engine: adapter,
      runTaskMutation,
      persistTask,
      publishTaskUpdate,
      authorizeTaskWrite: ctx.authorizeTaskWrite,
    }).update,

    ...(mediaSelections
      ? {
          [Commands.MediaPreview]: (raw: unknown) =>
            mediaSelections.preview(raw),
          [Commands.MediaSelection]: (raw: unknown) =>
            mediaSelections.handle(raw),
        }
      : {}),

    [Commands.AddTorrentTask]: async (params: {
      base64: string
      selectedFiles: number[]
      saveDir: string
    }) => {
      await activatePluginsForTask('bt', '')
      return createAndPersist({
        type: 'bt',
        payload: { kind: 'torrent-base64', base64: params.base64 },
        selectedFiles: params.selectedFiles,
        saveDir: params.saveDir || settingsManager.getApp().defaultSaveDir,
      })
    },

    [Commands.AddMagnetTask]: async (params: {
      uri: string
      selectedFiles: number[]
      saveDir: string
    }) => {
      await activatePluginsForTask('magnet', params.uri)
      return createAndPersist({
        type: 'bt',
        payload: { kind: 'magnet', uri: params.uri },
        selectedFiles: params.selectedFiles,
        saveDir: params.saveDir || settingsManager.getApp().defaultSaveDir,
      })
    },

    [Commands.CreateTask]: directoryHistory.wrap(async (request: unknown) => {
      try {
        request = admitTaskCreateRequest(request)
      } catch (error) {
        const failure = taskCreateSourceFailure(error)
        if (failure) return failure
        throw error
      }
      const parsed = taskCreateRequestSchema.safeParse(request)
      if (parsed.success) {
        const req = parsed.data
        if (req.type === 'http') {
          if (!req.uris[0].startsWith('ftp:'))
            await activatePluginsForTask('http', req.uris[0] ?? '')
        } else if (req.payload.kind === 'magnet') {
          await activatePluginsForTask('magnet', req.payload.uri)
          if (
            !req.payload.skipFileSelection &&
            req.selectedFiles.length === 0 &&
            settingsManager.getApp().magnetFileSelection
          ) {
            let taskId: string
            try {
              const targetSaveDir = await ctx.prepareSaveDir(
                req.saveDir || settingsManager.getApp().defaultSaveDir
              )
              taskId = await magnetTracker.submit(
                req.payload.uri,
                targetSaveDir
              )
            } catch (error) {
              const conflict =
                taskCreateSourceFailure(error) ??
                taskCreateConflictResult(error)
              if (conflict) return conflict
              throw error
            }
            if (!taskId) return { ok: true }
            const existing = taskManager.getById(taskId)
            if (
              existing?.status === TaskStatus.Completed ||
              existing?.status === TaskStatus.Error
            ) {
              await reAddTask(taskId, reAddDeps)
              const owner = taskManager.getById(taskId) ?? existing
              return {
                outcome: 'rechecked',
                gid: owner.engineTaskId,
                taskId,
              }
            }
            return {
              outcome:
                existing?.status === TaskStatus.FetchingMetadata
                  ? 'created'
                  : 'reused',
              gid: existing?.engineTaskId ?? '',
              taskId,
            }
          }
        } else {
          await activatePluginsForTask('bt', '')
          // 用户确认已解析磁力任务的文件选择后，原地替换占位实例，保持任务 ID 与列表位置不变
          if (req.payload.kind === 'torrent-base64' && req.existingTaskId) {
            const saveDir = ctx.prepareSwapSaveDir
              ? await ctx.prepareSwapSaveDir(req.saveDir)
              : req.saveDir
            const layout = await parseBtFileLayout(
              Buffer.from(req.payload.base64, 'base64')
            ).catch(() => null)
            const releaseAdmission = layout
              ? await acquireBtInfoHashAdmission(layout.infoHash)
              : null
            try {
              const admission = layout
                ? inspectBtDuplicate(taskManager.getAll(), {
                    infoHash: layout.infoHash,
                    saveDir,
                    selectedFiles: req.selectedFiles,
                    duplicatePolicy:
                      req.duplicatePolicy === 'use-existing'
                        ? 'reuse'
                        : req.duplicatePolicy,
                    excludeTaskId: req.existingTaskId,
                  })
                : { action: 'create' as const }
              if (admission.action === 'conflict') {
                return { outcome: 'conflict', conflict: admission.conflict }
              }
              if (admission.action === 'reuse') {
                await removeTask(
                  req.existingTaskId,
                  { deleteWithFiles: false },
                  removeDeps
                )
                if (admission.recheck) {
                  await reAddTask(admission.task.id, reAddDeps)
                }
                const owner =
                  taskManager.getById(admission.task.id) ?? admission.task
                return {
                  outcome: admission.recheck ? 'rechecked' : 'reused',
                  gid: owner.engineTaskId,
                  taskId: owner.id,
                }
              }
              try {
                return await confirmMagnetSelection(
                  {
                    taskId: req.existingTaskId,
                    base64: req.payload.base64,
                    selectedFiles: req.selectedFiles,
                    saveDir,
                    name: req.displayName,
                    duplicatePolicy:
                      req.duplicatePolicy === 'use-existing'
                        ? 'reuse'
                        : req.duplicatePolicy,
                  },
                  {
                    db: motrixDatabase,
                    taskManager,
                    adapter,
                    magnetTracker,
                    finalNamePicker,
                    torrentMetaStore,
                    publishTaskUpdate,
                    publishTaskUpdateNow,
                    recordTransition,
                    runTaskMutation,
                    runExclusivePersistence: (operation) =>
                      taskPersistence.runExclusivePersistence(operation),
                  }
                )
              } catch (error) {
                const conflict =
                  taskCreateSourceFailure(error) ??
                  taskCreateConflictResult(error)
                if (conflict) return conflict
                throw error
              }
            } finally {
              releaseAdmission?.()
            }
          }
        }
      }
      return createAndPersist(request, createDeps)
    }),

    [Commands.PauseTask]: async (taskId: string) => {
      await pauseTask(taskId, pauseResumeDeps)
      return { ok: true }
    },

    [Commands.ResumeTask]: async (taskId: string) => {
      await resumeTask(taskId, pauseResumeDeps)
      return { ok: true }
    },

    [Commands.ChangeBtStorage]: async (rawPayload: unknown) => {
      const request = btStorageRequestSchema.parse(rawPayload)
      await supervisor.waitUntilReady()
      await waitForTasksReady?.()
      return btStorage ? btStorage.run(request) : { error: 'unavailable' }
    },

    [Commands.CancelBtStorage]: async (taskId: unknown) => {
      btStorage?.cancel(z.string().min(1).parse(taskId))
      return { ok: true }
    },

    [Commands.MoveTasks]: async (rawPayload: unknown) =>
      moveTasks(moveTasksPayloadSchema.parse(rawPayload), pauseResumeDeps),

    [Commands.PauseAllTasks]: async () =>
      toBulkTaskCommandResult(await pauseAllTasks(pauseResumeDeps)),

    [Commands.ResumeAllTasks]: async () =>
      toBulkTaskCommandResult(await resumeAllTasks(pauseResumeDeps)),

    [Commands.ClearStoppedTasks]: async (rawPayload: unknown) =>
      clearStoppedTasks(removeDeps, taskIdsPayloadSchema.parse(rawPayload)),

    [Commands.PauseTasks]: async (rawPayload: unknown) => {
      const taskIds = taskIdsPayloadSchema.parse(rawPayload)
      return toBulkTaskCommandResult(
        await runBulkTaskAction(taskIds, pauseResumeDeps, pauseTask)
      )
    },

    [Commands.ResumeTasks]: async (rawPayload: unknown) => {
      const taskIds = taskIdsPayloadSchema.parse(rawPayload)
      return toBulkTaskCommandResult(
        await runBulkTaskAction(taskIds, pauseResumeDeps, resumeTask)
      )
    },

    [Commands.StopSeedingTasks]: async (rawPayload: unknown) => {
      const taskIds = taskIdsPayloadSchema.parse(rawPayload)
      return toBulkTaskCommandResult(
        await runBulkTaskAction(taskIds, stopSeedingDeps, (id) =>
          stopSeedingTask(id, stopSeedingDeps)
        )
      )
    },

    [Commands.ReAddTasks]: async (rawPayload: unknown) => {
      const taskIds = taskIdsPayloadSchema.parse(rawPayload)
      return toBulkTaskCommandResult(
        await runBulkTaskAction(taskIds, reAddDeps, (id) =>
          reAddTask(id, reAddDeps)
        )
      )
    },

    [Commands.RetryTasks]: async (rawPayload: unknown) => {
      const taskIds = taskIdsPayloadSchema.parse(rawPayload)
      return toBulkTaskCommandResult(
        await runBulkTaskAction(taskIds, reAddDeps, async (id) => {
          const task = taskManager.getById(id)
          if (task && canRetryMagnetMetadata(task)) {
            await ctx.authorizeTaskWrite?.(task)
            await magnetTracker.retryMetadata(id)
            return
          }
          await reAddTask(id, reAddDeps)
        })
      )
    },

    [Commands.RemoveTasks]: async (rawPayload: unknown) => {
      const { taskIds, deleteWithFiles } =
        removeTasksPayloadSchema.parse(rawPayload)
      return toBulkTaskCommandResult(
        await runBulkTaskAction(taskIds, removeDeps, (id) =>
          removeTask(id, { deleteWithFiles }, removeDeps)
        )
      )
    },

    [Commands.RemoveTask]: async (rawPayload: unknown) => {
      const { taskId, deleteWithFiles } =
        removeTaskPayloadSchema.parse(rawPayload)
      await removeTask(taskId, { deleteWithFiles }, removeDeps)
      return { ok: true }
    },

    [Commands.StopSeedingTask]: async (taskId: string) => {
      await stopSeedingTask(taskId, stopSeedingDeps)
      return { ok: true }
    },

    [Commands.ReAddTask]: async (rawPayload: unknown) => {
      const { taskId, sha256 } = reAddTaskPayloadSchema.parse(rawPayload)
      await reAddTask(taskId, reAddDeps, sha256)
      return { ok: true }
    },

    [Commands.SetBtTransferPolicy]: createSetBtTransferPolicyHandler({
      authorizeTaskWrite: ctx.authorizeTaskWrite,
      taskManager,
      engine: adapter,
      persistTask,
      persistTaskFiles: ctx.persistTaskFiles,
      runTaskMutation,
      publishTaskUpdate: () => publishTaskUpdateNow?.(),
      publishFiles: (taskId) =>
        eventBus.emit(Events.TaskFilesUpdated, { taskId }),
    }),

    [Commands.SetSelectedFiles]: createSetSelectedFilesHandler({
      persistTaskFiles: ctx.persistTaskFiles,
      publishTaskUpdate: () => publishTaskUpdateNow?.(),
      authorizeTaskWrite: ctx.authorizeTaskWrite,
      taskManager,
      engine: adapter,
      db: motrixDatabase,
      eventBus,
      runTaskMutation,
    }),

    [Commands.MutateDirectoryPreferences]: directoryPreferences.mutate,
  }

  return {
    handlers,
    activatePluginsForTask,
    createAndPersist,
    directoryHistory,
  }
}
