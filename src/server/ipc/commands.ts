import type { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import type { EventBus } from '@core/events/event-bus'
import type { GeoIPManager } from '@core/geoip/geo-ip-manager'
import { buildCoreCommandHandlers } from '@core/host/commands'
import { getLogger } from '@core/logger'
import type { NotificationCenter } from '@core/notifications/notification-center'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import type { GrantsManager } from '@core/plugin/grants/grants-manager'
import type { HookAuditLog } from '@core/plugin/hooks/audit-log'
import type { HookOrchestrator } from '@core/plugin/hooks/hook-orchestrator'
import type { ActivationDispatcher } from '@core/plugin/host/activation-dispatcher'
import type { PluginHost } from '@core/plugin/host/plugin-host'
import type { PluginInstaller } from '@core/plugin/install/plugin-installer'
import { operationHandlers } from '@core/plugin/operations/operation-handlers'
import type { OperationService } from '@core/plugin/operations/operation-service'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import type { RegistryClient } from '@core/plugin/registry/registry-client'
import type { PluginStateStore } from '@core/plugin/state/plugin-state-store'
import type { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import type { createProxyApplier } from '@core/proxy/applier'
import type { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
import type { MotrixDatabase } from '@core/session/motrix-database'
import type { SessionManager } from '@core/session/session-manager'
import type { SettingsManager } from '@core/settings/settings-manager'
import type {
  TaskActionDeps,
  TaskTransitionRecordInput,
} from '@core/task/actions/shared'
import type { CreateTaskDeps } from '@core/task/create-task-handler'
import type { FileCleanupService } from '@core/task/file-cleanup-service'
import type { FinalNamePicker } from '@core/task/final-name-picker'
import type { MediaMetaStore } from '@core/task/media-meta-store'
import type { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import type { TaskManager } from '@core/task/task-manager'
import type { TorrentMetaStore } from '@core/task/torrent-meta-store'
import type { MagnetTracker } from '@core/torrent/magnet-tracker'
import type { TrackerManager } from '@core/tracker'
import { AppError, ErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import type { CommandHandlerMap } from '@shared/protocol/handler-types'
import { languagePreferenceSchema } from '@shared/schemas/locale'
import type { DownloadTask } from '@shared/types/task'
import type { TaskActivityRecorder } from '@shared/types/task-activity'
import type { TaskOccurrence } from '@shared/types/task-occurrence'
import { z } from 'zod'
import type { ServerUpdateService } from '../app-update-service'
import type { ServerDownloadPathPolicy } from '../download-path-policy'
import { makeServerFfmpegDetect } from '../plugin/ffmpeg-detect-server'
import type { ServerPluginInstallService } from '../plugin/install-service'
import { installServerFfmpeg } from '../plugin/verified-ffmpeg-server'
import type { ServerDirectoryService } from '../server-directory-service'
import { unsupportedLegacyImportCommands } from './legacy-import'
import { serverMagnetTrackers } from './magnet-trackers'

const serverSaveDirPatchSchema = z
  .object({
    app: z
      .object({ defaultSaveDir: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough()

export interface ServerCommandContext {
  bindMediaCreate?: (
    fn: (
      req: import('@shared/schemas/add-task').TaskCreateRequest
    ) => Promise<import('@shared/schemas/add-task').TaskCreateCommandResult>
  ) => void
  pageTransfers?: import('@core/media/page-transfers').PageTransfers
  pageResolver?: import('@core/media/ytdlp/host-resolver').ShellYtdlpResolver
  mediaSelections?: import('@core/media/media-selection-queue').MediaSelectionQueue
  updateService: Pick<ServerUpdateService, 'check' | 'setChannel'>
  userDataDir: string
  trackAsyncWork?: <T>(operation: () => Promise<T>) => Promise<T>
  authorizeTaskWrite?: (task: DownloadTask) => Promise<void>
  authorizeTaskRemoval?: (task: DownloadTask) => Promise<void>
  authorizeOutputWrite?: (output: string) => Promise<void>
  authorizeRecheck?: (task: DownloadTask) => Promise<void>
  prepareStorageBinding?: import('@core/task/bt-storage-service').BtStorageServiceDeps['prepareStorageBinding']
  btStorageRuntime?: Pick<
    DurableFinalizeRuntime,
    'commit' | 'withArtifactLease' | 'hasPendingFinalization'
  >
  persistBtStorage?: (
    task: DownloadTask,
    sourceRoot: string,
    targetRoot: string
  ) => Promise<void>
  operationService?: OperationService
  supervisor: EngineSupervisor
  settingsManager: SettingsManager
  applyLocale?: (language: string) => Promise<void>
  geoipManager: Pick<GeoIPManager, 'triggerUpdate'>
  recoverFinalization?: (taskId: string, sha256?: string) => Promise<void>
  rpcClient: Aria2RpcClient
  adapter: EngineAdapter
  nativeFileMutation?: import('@core/task/native-artifact-mutation').NativeArtifactMutation
  persistTaskFiles?: SessionManager['persistTaskFiles']
  trackerManager: TrackerManager
  bridgeControl?: {
    setEnabled(enabled: boolean): Promise<void>
    restart(): Promise<void>
  }
  getMediaSegmentGids?: (taskId: string) => string[]
  cancelMedia?: (taskId: string) => Promise<void>
  engineBinaryPath: string
  finalNamePicker: FinalNamePicker
  mediaMetaStore: MediaMetaStore
  torrentMetaStore: TorrentMetaStore
  taskManager: TaskManager
  fileCleanupService: FileCleanupService
  fileCleanupForTask?: (task: DownloadTask) => FileCleanupService
  eventBus: EventBus
  proxyApplier: ReturnType<typeof createProxyApplier>
  appliedDownloadProxyPolicy: AppliedDownloadProxyPolicy
  motrixDatabase: MotrixDatabase
  notificationCenter: NotificationCenter
  taskPersistence: Pick<SessionManager, 'runExclusivePersistence'>
  pluginRegistry: PluginRegistry
  registryClient: RegistryClient
  hostVersion: string
  pluginStateStore: PluginStateStore
  pluginHost: PluginHost
  pluginInstaller: PluginInstaller
  pluginInstallService: ServerPluginInstallService
  pluginGrants: GrantsManager
  capabilityHost: CapabilityHost
  pluginActivation: ActivationDispatcher
  hookAuditLog?: HookAuditLog
  hookOrchestrator?: HookOrchestrator
  magnetTracker: MagnetTracker
  activityRecorder: TaskActivityRecorder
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
  downloadPathPolicy: ServerDownloadPathPolicy
  serverDirectoryService: Pick<
    ServerDirectoryService,
    'create' | 'resolvePreferenceDirectory'
  >
}

export function buildServerCommandHandlers(
  ctx: ServerCommandContext
): CommandHandlerMap {
  const {
    settingsManager,
    trackerManager,
    eventBus,
    notificationCenter,
    pluginHost,
    pluginInstallService,
    capabilityHost,
    magnetTracker,
    downloadPathPolicy,
  } = ctx

  const log = getLogger('server:commands')

  const { pageResolver, pageTransfers } = ctx

  const magnetTrackerAllowList = serverMagnetTrackers()
  const coreCommands = buildCoreCommandHandlers({
    ...ctx,
    magnetTrackerAllowList,
    log,
    prepareSaveDir: (requested: string) =>
      downloadPathPolicy.prepareSaveDir(requested),
    prepareSwapSaveDir: (requested: string) =>
      downloadPathPolicy.prepareSaveDir(requested),
    authorizeBtDirectory: async (directory: string) =>
      downloadPathPolicy.prepareSaveDir(directory),
    resolvePreferenceDirectory: (value) =>
      ctx.serverDirectoryService.resolvePreferenceDirectory(value),
    resolveFavoriteDirectory: (value) =>
      ctx.serverDirectoryService.resolvePreferenceDirectory(value),
    resolveDefaultDirectory: async (value) =>
      downloadPathPolicy.prepareSaveDir(
        await ctx.serverDirectoryService.resolvePreferenceDirectory(value)
      ),
    ...(pageResolver
      ? {
          resolveMedia: async (url, cookie, opts) => {
            const resolved = await pageResolver.resolve(url, cookie, opts)
            return (
              resolved ?? {
                kind: 'unavailable',
                message: settingsManager.getMedia().ytdlpEnabled
                  ? 'errors.task.create.mediaExtractionFailed'
                  : 'errors.task.create.mediaExtractionDisabled',
              }
            )
          },
        }
      : {}),
    ...(pageTransfers
      ? { dispatchMux: (task) => pageTransfers.mux.dispatch(task) }
      : {}),
    setUpdateChannel: () =>
      ctx.updateService.setChannel(settingsManager.getApp().updateChannel),
    prepareSettingsUpdate: async (_oldFull, partial) => {
      const pins = z
        .object({ tracker: z.object({ pinned: z.array(z.string()) }) })
        .safeParse(partial)
      if (
        pins.success &&
        pins.data.tracker.pinned.some(
          (url) => !magnetTrackerAllowList.includes(url)
        )
      )
        throw new AppError(ErrorCode.SettingsInvalid, 'settings.tracker.pinned')
      const saveDirPatch = serverSaveDirPatchSchema.safeParse(partial)
      if (
        saveDirPatch.success &&
        saveDirPatch.data.app?.defaultSaveDir !== undefined
      ) {
        const defaultSaveDir = await downloadPathPolicy.prepareSaveDir(
          saveDirPatch.data.app.defaultSaveDir
        )
        return {
          ...saveDirPatch.data,
          app: { ...saveDirPatch.data.app, defaultSaveDir },
        }
      }
      return partial
    },
    communityUpdatesOnly: true,
    stagePluginInstall: (payload) =>
      pluginInstallService.stage(payload, pluginHost),
  })

  return {
    ...(ctx.operationService ? operationHandlers(ctx.operationService) : {}),
    ...unsupportedLegacyImportCommands(),
    ...coreCommands.handlers,

    [Commands.OpenSettingsDirectory]: async (payload: unknown) => {
      z.undefined().parse(payload)
      return false
    },
    [Commands.CheckForUpdates]: async (payload: unknown) => {
      z.undefined().parse(payload)
      const operation = () => ctx.updateService.check()
      await (ctx.trackAsyncWork ? ctx.trackAsyncWork(operation) : operation())
      return { ok: true }
    },
    [Commands.DownloadUpdate]: async () => {
      throw new AppError(
        ErrorCode.AppUpdateManaged,
        'settings.about.webVersionNote'
      )
    },
    [Commands.InstallUpdate]: async () => {
      throw new AppError(
        ErrorCode.AppUpdateManaged,
        'settings.about.webVersionNote'
      )
    },
    [Commands.InstallFfmpeg]: async (payload: unknown) => {
      z.undefined().parse(payload)
      const operation = async () => {
        const result = await installServerFfmpeg(
          ctx.userDataDir,
          (status) => eventBus.emit(Events.FfmpegInstallStatusChanged, status),
          ctx.settingsManager.getProxy()
        )
        if (result.ok) {
          // 探测失败不能覆盖已提交的安装结果
          await capabilityHost.ffmpeg
            .refreshDetection(makeServerFfmpegDetect(ctx))
            .catch(() => {})
        }
        return result
      }
      return ctx.trackAsyncWork ? ctx.trackAsyncWork(operation) : operation()
    },
    [Commands.CreateServerDirectory]: async (request: unknown) =>
      ctx.serverDirectoryService.create(request),
    [Commands.SetDisclaimerLanguage]: async (payload: unknown) => {
      const language = languagePreferenceSchema.parse(payload)
      await settingsManager.setDisclaimerLanguage(language)
      await ctx.applyLocale?.(language)
      return { ok: true }
    },
    [Commands.AcceptDisclaimer]: async () => {
      await settingsManager.acceptDisclaimer()
      trackerManager.applySyncScheduleChange()
      return { ok: true }
    },
    [Commands.ReopenMagnetFileSelection]: async (taskId: string) => {
      const selection = await magnetTracker.getFileSelection(taskId)
      return { ok: true, selection: selection ?? null }
    },
    [Commands.RequestDefaultTorrentHandler]: async () => ({ ok: false }),

    [Commands.MarkNotificationRead]: async (id: string) =>
      notificationCenter.markRead(id),
    [Commands.MarkAllNotificationsRead]: async () =>
      notificationCenter.markAllRead(),
    [Commands.DeleteNotification]: async (id: string) =>
      notificationCenter.delete(id),
    [Commands.ClearNotifications]: async () => notificationCenter.clear(),
  }
}
