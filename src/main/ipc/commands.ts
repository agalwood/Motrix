import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { BridgeReceiverError } from '@core/bridge-receiver/errors'
import type { AdaptedResolvedHls } from '@core/bridge-receiver/pipelines/hls-dash-pipeline'
import type { AdaptedMux } from '@core/bridge-receiver/submit-download-adapter'
import type { DnsFallbackConsumer } from '@core/engine/aria2/dns-fallback'
import { dnsModeToAsyncDns } from '@core/engine/aria2/dns-fallback'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import { ENGINE_READY_TIMEOUT_MS } from '@core/engine/engine-supervisor'
import type { EventBus } from '@core/events/event-bus'
import { cancelVerifiedFfmpegInstall } from '@core/ffmpeg/verified-install'
import { canonicalizeSaveDir } from '@core/fs/canonicalize-save-dir'
import type { GeoIPManager } from '@core/geoip/geo-ip-manager'
import { createUpdateGeoIPDatabaseHandler } from '@core/geoip/update-geo-ip-database'
import { getLogger } from '@core/logger'
import { withMediaToolFetch } from '@core/media/media-tool-fetch'
import { makeResolveMedia } from '@core/media/page-resolver'
import type { ManagedYtdlp } from '@core/media/ytdlp/managed-ytdlp'
import type { MediaResolver } from '@core/media/ytdlp/media-resolver'
import { publishEngineRestartRequired } from '@core/notifications/engine-restart-required'
import type { NotificationCenter } from '@core/notifications/notification-center'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import type { GrantsManager } from '@core/plugin/grants/grants-manager'
import type { HookAuditLog } from '@core/plugin/hooks/audit-log'
import type { HookOrchestrator } from '@core/plugin/hooks/hook-orchestrator'
import type { ActivationDispatcher } from '@core/plugin/host/activation-dispatcher'
import type { PluginHost } from '@core/plugin/host/plugin-host'
import {
  downloadGithubMoext,
  parseGithubSpec,
} from '@core/plugin/install/github-fetcher'
import type { PluginInstaller } from '@core/plugin/install/plugin-installer'
import {
  buildRegistryExpectation,
  type RegistryExpectation,
} from '@core/plugin/install/registry-expectation'
import type { SourceInput } from '@core/plugin/install/source-resolver'
import { downloadUrlMoext } from '@core/plugin/install/url-fetcher'
import { PluginEngineVersionTooOld } from '@core/plugin/manifest/errors'
import { PluginNetworkError } from '@core/plugin/network/plugin-network-error'
import type { OperationService } from '@core/plugin/operations/operation-service'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import type { RegistryClient } from '@core/plugin/registry/registry-client'
import { downloadRegistryMoext } from '@core/plugin/registry/registry-fetcher'
import { scanForUpdates } from '@core/plugin/registry/update-scan'
import type { PluginStateStore } from '@core/plugin/state/plugin-state-store'
import type { BuiltinUpdater } from '@core/plugin/update/builtin-updater'
import {
  type AppliedDownloadProxyPolicy,
  UNAVAILABLE_APPLIED_DOWNLOAD_PROXY_POLICY,
} from '@core/proxy/applied-download-proxy-policy'
import type { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
import type { MotrixDatabase } from '@core/session/motrix-database'
import type { SessionManager } from '@core/session/session-manager'
import { applySavedSettings } from '@core/settings/apply-saved-settings'
import { createDirectoryPreferencesHandlers } from '@core/settings/directory-preferences'
import { createSaveDownloadsSettingsHandler } from '@core/settings/downloads-settings'
import { createSaveGeneralSettingsHandler } from '@core/settings/general-settings'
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
  authorizeBtDirectory,
  BtStorageService,
} from '@core/task/bt-storage-service'
import {
  type CreateTaskDeps,
  handleCreateTask,
} from '@core/task/create-task-handler'
import { DirectResourceValidatorService } from '@core/task/direct-resource-validator'
import type { FileCleanupService } from '@core/task/file-cleanup-service'
import type { FinalNamePicker } from '@core/task/final-name-picker'
import type { MediaMetaStore } from '@core/task/media-meta-store'
import type { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import {
  admitTaskCreateRequest,
  taskCreateSourceFailure,
} from '@core/task/source-admission'
import { createTaskDirectoryHistory } from '@core/task/task-directory-history'
import type { TaskManager } from '@core/task/task-manager'
import type { TorrentMetaStore } from '@core/task/torrent-meta-store'
import { MagnetSelectionTimeout } from '@core/torrent/magnet-selection-timeout'
import type { MagnetTracker } from '@core/torrent/magnet-tracker'
import { swapMagnetMetadataForBt } from '@core/torrent/swap-magnet-metadata-for-bt'
import type { TorrentParser } from '@core/torrent/torrent-parser'
import type { TrackerManager } from '@core/tracker'
import type { NatManager } from '@motrix/nat'
import nativeMessagingExtensions from '@shared/config/native-messaging-extensions.json'
import { AppError, ErrorCode } from '@shared/errors'
import { EXTERNAL_URLS } from '@shared/external-urls'
import { classifyMediaUrl } from '@shared/lib/media-url'
import { Commands } from '@shared/protocol/commands'
import {
  makeProtocolFailure,
  makeProtocolSuccess,
} from '@shared/protocol/errors'
import { Events } from '@shared/protocol/events'
import type { CommandHandlerMap } from '@shared/protocol/handler-types'
import { OPERATION_CHANNELS } from '@shared/protocol/operation-channels'
import {
  type TaskCreateCommandResult,
  type TaskCreateRequest,
  taskCreateRequestSchema,
  torrentBatchCreateOptionsSchema,
} from '@shared/schemas/add-task'
import { appImageNativeHostActionSchema } from '@shared/schemas/appimage-native-host'
import { btStorageRequestSchema } from '@shared/schemas/bt-storage'
import {
  reAddTaskPayloadSchema,
  removeTasksPayloadSchema,
  taskIdsPayloadSchema,
} from '@shared/schemas/bulk-task-command'
import { closeCurrentWindowSchema } from '@shared/schemas/close-current-window'
import { filePickerOptionsSchema } from '@shared/schemas/file-picker'
import { moveTasksPayloadSchema } from '@shared/schemas/move-tasks'
import { PluginLogVerboseRequestSchema } from '@shared/schemas/plugin-logs'
import { checkPluginUpdatesPayloadSchema } from '@shared/schemas/plugin-update'
import { REGISTRY_PLUGIN_ID_RE } from '@shared/schemas/registry'
import { removeTaskPayloadSchema } from '@shared/schemas/remove-task'
import { rendererSubmissionSchema } from '@shared/schemas/renderer-submission'
import { showAddTaskWindowSchema } from '@shared/schemas/show-add-task-window'
import {
  taskTrackerApplySchema,
  taskTrackerEditSchema,
} from '@shared/schemas/task-tracker'
import {
  CLI_INSTALL_PACKAGE_MANAGERS,
  type CliInstallRequest,
} from '@shared/types/cli-tool'
import { EngineRecoveryAction, EngineState } from '@shared/types/engine'
import type { PluginInstallCompatibilityFailure } from '@shared/types/plugin-install'
import type { ProxySettings } from '@shared/types/settings'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus } from '@shared/types/task'
import { canRetryMagnetMetadata } from '@shared/types/task-actions'
import type { TaskActivityRecorder } from '@shared/types/task-activity'
import type { TaskOccurrence } from '@shared/types/task-occurrence'
import {
  BrowserWindow,
  dialog,
  ipcMain,
  type OpenDialogOptions,
  shell,
} from 'electron'
import { z } from 'zod'
import { getAppImageNativeHost } from '../bridge/appimage-native-host-electron'
import type { BridgeManager } from '../bridge/bridge-manager'
import type { CliToolService } from '../cli/cli-tool-service'
import { MenuContextPatchSchema } from '../commands/context-schema'
import type { ContextStore } from '../commands/context-store'
import type { AppUpdateService } from '../core/app-update-service'
import { i18n } from '../lib/i18n'
import { mediaExtractionFailure } from '../media/ytdlp-media-resolver'
import {
  enableAppImageIntegrationFromSettings,
  reconcileAppImageIntegrationFromSettings,
  removeAppImageIntegrationFromSettings,
} from '../platform/appimage-integration-host'
import { syncAutoLaunch } from '../platform/auto-launch'
import { setLinuxDefaultTorrentHandler } from '../platform/linux-default-apps'
import { getPortableProfile } from '../platform/portable-profile'
import type { createProtocolManager } from '../platform/protocol-manager'
import { resolveWindowsDefaultAppsSettingsUrl } from '../platform/windows-default-apps'
import { desktopOperationHandlers } from '../plugin/operation-commands'
import { installManagedFfmpeg } from '../plugin/verified-ffmpeg-electron'
import type { createMainProxyApplier } from '../proxy/wiring'
import type { createRendererRecoveryRuntime } from '../window/renderer-recovery-runtime'
import type { WindowManager } from '../window/window-manager'
import { torrentCreatorHandlers } from './commands/create-torrent'
import { createOpenTaskFileHandler } from './commands/open-task-file'
import { createRevealInFolderHandler } from './commands/reveal-in-folder'
import { createSetSelectedFilesHandler } from './commands/set-selected-files'
import { NatCommandHandlers } from './nat-commands'
import { applyNatPrivacyGate } from './nat-settings-gate'
import { registerTrustedIpcHandler } from './trusted-ipc'

const cliInstallRequestSchema = z
  .object({ packageManager: z.enum(CLI_INSTALL_PACKAGE_MANAGERS) })
  .strict()

export interface CommandContext {
  pageTransfers?: import('@core/media/page-transfers').PageTransfers
  mediaSelections?: import('@core/media/media-selection-queue').MediaSelectionQueue
  bindMediaCreate?: (
    fn: (req: TaskCreateRequest) => Promise<TaskCreateCommandResult>
  ) => void
  ytdlpInstaller: Pick<ManagedYtdlp, 'install' | 'cancel'>
  btStorageRuntime?: Pick<
    DurableFinalizeRuntime,
    'commit' | 'withArtifactLease' | 'hasPendingFinalization'
  >
  persistBtStorage?: (
    task: DownloadTask,
    sourceRoot: string,
    targetRoot: string
  ) => Promise<void>
  rendererRecovery?: ReturnType<typeof createRendererRecoveryRuntime>
  operationService?: OperationService
  cliToolService: Pick<CliToolService, 'install'>
  supervisor: EngineSupervisor
  /** Session latch of the auto DNS fallback — reset when dnsMode changes. */
  dnsFallback?: Pick<DnsFallbackConsumer, 'reset'>
  /**
   * Late-binds the DNS fallback consumer's task retry to the same
   * `reAddTask` deps bundle the ReAddTasks command uses, so the two
   * paths cannot drift. Called synchronously during handler construction.
   */
  bindTaskRetry?: (fn: (taskId: string) => Promise<unknown>) => void
  recoverFinalization?: (taskId: string, sha256?: string) => Promise<void>
  sessionManager: SessionManager
  settingsManager: SettingsManager
  applyLocale?: (language: string) => Promise<void>
  protocolManager: ReturnType<typeof createProtocolManager>
  windowManager: WindowManager
  natManager: NatManager
  torrentParser: TorrentParser
  adapter: EngineAdapter
  taskManager: TaskManager
  updateManager: AppUpdateService
  /**
   * Startup barrier: resolves once engine start + session restore have
   * settled (success or failure). createTask awaits it (after engine-ready)
   * before dispatching, so a create racing restore() can't be wiped by its
   * clear() + orphan re-adopt. Optional for back-compat with test contexts.
   */
  waitForTasksReady?: () => Promise<void>
  trackAsyncWork?: <T>(operation: () => Promise<T>) => Promise<T>
  trackerManager: TrackerManager
  contextStore: ContextStore
  finalNamePicker: FinalNamePicker
  mediaMetaStore: MediaMetaStore
  torrentMetaStore: TorrentMetaStore
  fileCleanupService: FileCleanupService
  eventBus: EventBus
  notificationCenter: Pick<NotificationCenter, 'notify'>
  motrixDatabase: MotrixDatabase
  geoipManager: GeoIPManager
  proxyApplier: ReturnType<typeof createMainProxyApplier>
  appliedDownloadProxyPolicy: AppliedDownloadProxyPolicy
  pluginRegistry: PluginRegistry
  pluginStateStore: PluginStateStore
  pluginHost: PluginHost
  pluginInstaller: PluginInstaller
  pluginFetch: typeof fetch
  registryClient: RegistryClient
  hostVersion: string
  builtinUpdater: BuiltinUpdater
  overlayDir: string
  pluginGrants: GrantsManager
  capabilityHost: CapabilityHost
  userDataDir: string
  pluginActivation: ActivationDispatcher
  hookAuditLog?: HookAuditLog
  hookOrchestrator?: HookOrchestrator
  bridgeManager: BridgeManager
  /**
   * yt-dlp backed media resolver, wired by the shell. Runs whenever the
   * bridge's own resolver chain is unavailable (bridge disabled / not yet
   * started), so desktop paste still extracts single-stream media sites.
   */
  ytdlpResolveMedia: MediaResolver
  magnetTracker: MagnetTracker
  activityRecorder: TaskActivityRecorder
  persistTask: NonNullable<TaskActionDeps['persistTask']>
  persistTaskWithPluginMetadata?: NonNullable<
    CreateTaskDeps['persistTaskWithPluginMetadata']
  >
  /**
   * Persist a task and (when non-null) its terminal occurrence in a single
   * durable transaction — used INSTEAD OF `persistTask` whenever a status
   * transition qualifies for one. Optional; absence degrades every task
   * action below to plain `persistTask` (no occurrence emitted).
   */
  persistTaskWithOccurrence?: (
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ) => Promise<void>
  /** Delivers a just-committed terminal occurrence to in-process consumers. */
  occurrenceDispatcher?: Pick<OccurrenceDispatcher, 'dispatch'>
  recordTransition: (input: TaskTransitionRecordInput) => void | Promise<void>
  deleteParentTasks: NonNullable<TaskActionDeps['deleteParentTasks']>
  runTaskMutation: NonNullable<TaskActionDeps['runTaskMutation']>
  parentTaskCreated: (
    task: DownloadTask,
    persistParent: () => void | Promise<void>
  ) => Promise<void>
  /** Coalesced / immediate TaskUpdated publication (TaskUpdatePublisher). */
  publishTaskUpdate: TaskActionDeps['publishTaskUpdate']
  publishTaskUpdateNow: TaskActionDeps['publishTaskUpdateNow']
}

function sendToAddTaskWindow(
  ctx: CommandContext,
  channel: string,
  ...args: unknown[]
): void {
  ctx.windowManager.open('add-task')
  if (
    ctx.rendererRecovery?.intents.deliver(
      'add-task',
      channel,
      undefined,
      () => args[0]
    )
  )
    return
  const win = ctx.windowManager.get('add-task')
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
}

// biome-ignore lint/suspicious/noExplicitAny: sender is typed at registration
type WebContents = any

export function buildCommandHandlers(ctx: CommandContext): CommandHandlerMap {
  const {
    cliToolService,
    supervisor,
    dnsFallback,
    bindTaskRetry,
    sessionManager,
    settingsManager,
    protocolManager,
    windowManager,
    natManager,
    torrentParser,
    magnetTracker,
    adapter,
    taskManager,
    updateManager,
    waitForTasksReady,
    trackerManager,
    contextStore,
    finalNamePicker,
    mediaMetaStore,
    torrentMetaStore,
    fileCleanupService,
    eventBus,
    notificationCenter,
    appliedDownloadProxyPolicy,
    motrixDatabase,
    geoipManager,
    proxyApplier,
    pluginRegistry,
    pluginStateStore,
    pluginHost,
    pluginInstaller,
    pluginFetch,
    registryClient,
    hostVersion,
    builtinUpdater,
    pluginGrants,
    capabilityHost,
    userDataDir,
    pluginActivation,
    hookAuditLog,
    hookOrchestrator,
    bridgeManager,
    ytdlpResolveMedia,
    activityRecorder,
    persistTask,
    persistTaskWithPluginMetadata,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    recordTransition,
    deleteParentTasks,
    runTaskMutation,
    parentTaskCreated,
    publishTaskUpdate,
    publishTaskUpdateNow,
  } = ctx

  const desktopMediaResolver = makeResolveMedia(
    pluginRegistry,
    pluginHost,
    ytdlpResolveMedia,
    'desktop',
    () => settingsManager.getEngine().userAgent
  )
  const createDeps: CreateTaskDeps = {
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
    prepareSaveDir: canonicalizeSaveDir,
    persistTask,
    persistTaskWithPluginMetadata,
    parentTaskCreated,
    rollbackTaskCreation: (taskId: string) =>
      sessionManager.runExclusivePersistence(() =>
        deleteParentTasks([taskId], () => {
          motrixDatabase.deleteTask(taskId)
        })
      ),
    runTaskMutation,
    // Cold-start gate: engine ready AND startup restore settled. A create
    // racing SessionManager.restore() gets wiped by its clear() and the gid
    // re-adopted as an engine orphan — see startupTasksSettled in main/index.
    waitForEngineReady: async () => {
      await supervisor.waitUntilReady(ENGINE_READY_TIMEOUT_MS)
      await waitForTasksReady?.()
    },
    assertEngineReady: () => supervisor.assertReady(),
    // Khi bridge tắt, desktop vẫn thử plugin trước yt-dlp qua cùng resolver.
    resolveMedia: async (url, cookieHeader, options) => {
      const resolve =
        bridgeManager.current?.resolveMedia ?? desktopMediaResolver
      const result = await resolve(url, cookieHeader, options)
      // Chỉ từ chối HTML khi URL được nhận diện hoặc người dùng chọn extraction.
      return (
        result ??
        (classifyMediaUrl(url) === 'video-page' ||
        options?.forcePageExtraction ||
        options?.exactHeight ||
        options?.sourceId
          ? mediaExtractionFailure(
              settingsManager.getMedia().ytdlpEnabled
                ? 'no-direct-stream'
                : 'disabled'
            )
          : null)
      )
    },
    dispatchHls: async (adapted: AdaptedResolvedHls) => {
      const pipeline =
        ctx.pageTransfers?.hls ?? bridgeManager.current?.hlsPipeline
      if (!pipeline)
        throw new AppError(
          ErrorCode.EngineFeatureUnavailable,
          i18n.t('settings.integration.media.pipelineUnavailable')
        )
      try {
        return await pipeline.dispatchResolved(adapted)
      } catch (error) {
        if (
          error instanceof BridgeReceiverError &&
          error.code === 'unsupported-kind'
        ) {
          throw new AppError(
            ErrorCode.EngineFeatureUnavailable,
            i18n.t('settings.integration.media.ffmpegRequired')
          )
        }
        throw error
      }
    },
    // Share the receiver's live FFmpeg check with desktop submissions.
    dispatchMux: async (adapted: AdaptedMux) => {
      const mux = ctx.pageTransfers?.mux ?? bridgeManager.current?.muxPipeline
      if (!mux) {
        throw new AppError(
          ErrorCode.EngineFeatureUnavailable,
          i18n.t('settings.integration.media.pipelineUnavailable')
        )
      }
      try {
        return await mux.dispatch(adapted)
      } catch (error) {
        if (
          error instanceof BridgeReceiverError &&
          error.code === 'unsupported-kind'
        ) {
          throw new AppError(
            ErrorCode.EngineFeatureUnavailable,
            i18n.t('settings.integration.media.ffmpegRequired')
          )
        }
        throw error
      }
    },
  }

  // Lazy closure over bridgeManager.current, mirroring resolveMedia/dispatchMux:
  // a media task (Mux/Hls) has engineTaskId '' and no aria2 handle, so pause/
  // resume act on the coordinator's live segment gids instead. Returns [] when
  // the bridge/coordinator is absent — pause/resume then reports a clear
  // "can't be paused" error rather than crashing on an empty gid.
  const getMediaSegmentGids = (taskId: string): string[] =>
    ctx.pageTransfers?.coordinator.getActiveSegmentGids(taskId) ??
    bridgeManager.current?.getMediaSegmentGids(taskId) ??
    []

  const log = getLogger('commands')

  // Shared by the singular AND plural task command handlers below — one
  // deps bundle per action family so the two arities cannot drift.
  const pauseResumeDeps = {
    onPauseRequested: (taskId: string) =>
      trackerManager.noteTaskControl?.(taskId, true),
    onResumeRequested: (taskId: string) =>
      trackerManager.noteTaskControl?.(taskId, false),
    taskManager,
    adapter,
    eventBus,
    log,
    getMediaSegmentGids,
    pauseMedia: (taskId: string, pauseGid: (gid: string) => Promise<void>) =>
      ctx.pageTransfers?.coordinator.pause(taskId, pauseGid) ??
      bridgeManager.current?.pauseMedia?.(taskId, pauseGid) ??
      Promise.resolve(false),
    resumeMedia: (taskId: string, resumeGid: (gid: string) => Promise<void>) =>
      ctx.pageTransfers?.coordinator.resume(taskId, resumeGid) ??
      bridgeManager.current?.resumeMedia?.(taskId, resumeGid) ??
      Promise.resolve(false),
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
          ...reAddDeps,
          runtime: ctx.btStorageRuntime,
          persistStorage: ctx.persistBtStorage,
          authorizeDirectory: authorizeBtDirectory,
        })
      : null
  createDeps.reuseExistingBt = (taskId) => reAddTask(taskId, reAddDeps)
  if (btStorage)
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
  // The DNS fallback consumer retries through the same deps bundle as
  // Commands.ReAddTasks so the automatic and user-initiated paths match.
  bindTaskRetry?.((id) => reAddTask(id, reAddDeps))
  const removeDeps = {
    discardMediaSelection: ctx.mediaSelections
      ? (id: string) => ctx.mediaSelections?.discardTask(id)
      : undefined,
    taskManager,
    adapter,
    log,
    fileCleanupService,
    mediaMetaStore,
    torrentMetaStore,
    eventBus,
    db: motrixDatabase,
    magnetTracker,
    taskPersistence: sessionManager,
    publishTaskUpdate,
    publishTaskUpdateNow,
    // Tear down the coordinator run for a media task (engineTaskId '') so
    // removing it never orphans the segment downloaders + ffmpeg.
    cancelMedia: (id: string) =>
      ctx.pageTransfers?.coordinator.cancel(id) ??
      bridgeManager.current?.cancelMedia(id) ??
      Promise.resolve(),
    deleteParentTasks,
    runTaskMutation,
  }

  const updatePluginConfigSchema = z.object({
    pluginId: z.string().min(1),
    patch: z.record(z.string(), z.unknown()),
  })
  const engineRecoverySchema = z.object({
    action: z.enum(EngineRecoveryAction),
    expectedPid: z.number().int().positive().optional(),
  })

  const installPluginPayloadSchema = z.discriminatedUnion('sourceType', [
    z.object({ sourceType: z.literal('github'), spec: z.string().min(1) }),
    z.object({ sourceType: z.literal('url'), url: z.string().min(1) }),
    z.object({
      sourceType: z.literal('local'),
      absPath: z.string().min(1),
      fileHash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    z.object({
      sourceType: z.literal('registry'),
      pluginId: z.string().regex(REGISTRY_PLUGIN_ID_RE),
    }),
  ])
  type InstallPluginPayload = z.infer<typeof installPluginPayloadSchema>
  type FetchedInstallPayload = Exclude<
    InstallPluginPayload,
    { sourceType: 'registry' }
  >

  const confirmPluginInstallPayloadSchema = z.object({
    stagingId: z.string().min(1),
    grants: z.record(z.string(), z.enum(['granted', 'denied'])),
  })

  const builtinUpdatePayloadSchema = z.object({
    pluginId: z.string().regex(REGISTRY_PLUGIN_ID_RE),
  })
  const builtinStagingPayloadSchema = z.object({
    stagingId: z.string().min(1),
  })

  // BuiltinUpdater owns deactivate + policy refresh + durable supersession
  // under PluginHost's admission barrier. Only best-effort reactivation is
  // left here; a committed overlay remains effective after restart.
  async function reactivateBuiltin(
    pluginId: string,
    wasActive: boolean
  ): Promise<boolean> {
    if (!wasActive) return false
    try {
      await pluginHost.activate(pluginId)
      return false
    } catch {
      return true // restartRequired
    }
  }

  function toSourceInput(p: InstallPluginPayload): SourceInput {
    switch (p.sourceType) {
      case 'github':
        return { type: 'github', spec: p.spec }
      case 'url':
        return { type: 'url', url: p.url }
      case 'local':
        return { type: 'local', absPath: p.absPath, fileHash: p.fileHash }
      case 'registry':
        return { type: 'registry', pluginId: p.pluginId }
    }
  }

  async function materializeMoext(p: FetchedInstallPayload): Promise<string> {
    const downloadDir = path.join(userDataDir, 'plugin-downloads')
    switch (p.sourceType) {
      case 'github': {
        const spec = parseGithubSpec(p.spec)
        const target = path.join(
          downloadDir,
          `${spec.owner}-${spec.repo}-${Date.now()}.moext`
        )
        await downloadGithubMoext(spec, target, pluginFetch)
        return target
      }
      case 'url': {
        const target = path.join(downloadDir, `download-${Date.now()}.moext`)
        await downloadUrlMoext(p.url, target, pluginFetch)
        return target
      }
      case 'local':
        return p.absPath
    }
  }

  /**
   * Create a task, then await a debounced session save so that
   * - the IPC return implies durability (a crash *after* form submit
   *   commits won't lose the task's identity row in motrix.db),
   * - bursty bulk creates (e.g. paste 100 URLs) collapse into a
   *   single SQLite transaction via requestSave coalescing,
   * - polling's `syncTaskFilesIfMissing` no longer races the 15s
   *   auto-save window — by the time the next poll tick fires, the
   *   parent task_metadata row exists and the FK constraint passes.
   */
  async function createAndPersist(
    request: Parameters<typeof handleCreateTask>[0],
    deps = createDeps,
    options?: Parameters<typeof handleCreateTask>[2]
  ): Promise<TaskCreateCommandResult> {
    let result: Awaited<ReturnType<typeof handleCreateTask>>
    try {
      result = await handleCreateTask(request, deps, options)
    } catch (error) {
      if (
        error instanceof AppError &&
        error.message === 'errors.task.create.mediaTaskProxyUnsupported'
      ) {
        throw new AppError(
          error.code,
          i18n.t('errors.task.create.mediaTaskProxyUnsupported')
        )
      }
      const conflict =
        taskCreateSourceFailure(error) ?? taskCreateConflictResult(error)
      if (conflict) return conflict
      throw error
    }
    try {
      await sessionManager.requestSave()
    } catch (err) {
      log.warn({ err }, 'post-create session save failed')
    }
    return result
  }

  // Plan C: plugins with `onTaskType:*` / `onProtocol:*` activation events
  // are *not* activated at startup (the only dispatch fired there is
  // `{kind:'startup'}`). They MUST be activated just-in-time when a task
  // arrives — otherwise their beforeCreate hooks never see the request.
  // Resolver plugins rely on this.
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

  // NAT handlers — rate-limited via TokenBucket
  const natHandlers = new NatCommandHandlers(natManager, {
    dialogConfirm: async (opts) => {
      const res = await dialog.showMessageBox({
        type: 'warning',
        title: opts.title,
        message: opts.message,
        detail: opts.detail,
        buttons: ['Cancel', 'Enable'],
        defaultId: 0,
        cancelId: 0,
      })
      return res.response === 1
    },
  })
  const saveDirPickersInFlight = new WeakSet<WebContents>()

  const directoryPreferences =
    createDirectoryPreferencesHandlers(settingsManager)
  const directoryHistory = createTaskDirectoryHistory({
    recordRecent: (path) =>
      directoryPreferences.mutate({ action: 'recordRecent', path }),
    runWork: ctx.trackAsyncWork,
  })

  ctx.bindMediaCreate?.(
    directoryHistory.wrap(async (raw) => {
      const req = taskCreateRequestSchema.parse(raw)
      if (req.type !== 'http' || !req.requestId)
        throw new Error('Missing selection parent')
      await activatePluginsForTask('http', req.uris[0])
      return createAndPersist(
        req,
        { ...createDeps, allowManualPageExtraction: true },
        { selectionTaskId: req.requestId }
      )
    })
  )

  return {
    ...(ctx.operationService
      ? desktopOperationHandlers(ctx.operationService)
      : {}),
    [Commands.PickFile]: async (sender: WebContents, value: unknown) => {
      const params = filePickerOptionsSchema.parse(value)
      if (saveDirPickersInFlight.has(sender)) return null
      saveDirPickersInFlight.add(sender)
      try {
        const parent = BrowserWindow.fromWebContents(sender)
        if (params.kind === 'save') {
          const options = {
            defaultPath: params.defaultPath,
            filters: params.extensions?.length
              ? [
                  {
                    name: i18n.t('directoryPicker.files'),
                    extensions: params.extensions,
                  },
                ]
              : undefined,
          }
          const result =
            parent && !parent.isDestroyed()
              ? await dialog.showSaveDialog(parent, options)
              : await dialog.showSaveDialog(options)
          return result.canceled ? null : (result.filePath ?? null)
        }
        const options: OpenDialogOptions = {
          properties: ['openFile'],
          defaultPath: params.defaultPath,
          filters: params.extensions?.length
            ? [
                {
                  name: i18n.t('directoryPicker.files'),
                  extensions: params.extensions,
                },
              ]
            : undefined,
        }
        const result =
          parent && !parent.isDestroyed()
            ? await dialog.showOpenDialog(parent, options)
            : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
      } finally {
        saveDirPickersInFlight.delete(sender)
      }
    },
    [Commands.InstallCliTool]: async (payload: unknown) =>
      cliToolService.install(
        cliInstallRequestSchema.parse(payload) as CliInstallRequest
      ),

    ...(ctx.mediaSelections
      ? {
          [Commands.MediaPreview]: (raw: unknown) =>
            ctx.mediaSelections!.preview(raw),
          [Commands.MediaSelection]: (raw: unknown) =>
            ctx.mediaSelections!.handle(raw),
        }
      : {}),
    [Commands.InstallYtdlp]: async (payload: unknown) => {
      z.undefined().parse(payload)
      const install = () =>
        withMediaToolFetch(settingsManager.getProxy(), (fetcher) =>
          ctx.ytdlpInstaller.install(fetcher)
        )
      return ctx.trackAsyncWork ? ctx.trackAsyncWork(install) : install()
    },
    [Commands.CancelYtdlpInstall]: async (payload: unknown) => {
      z.undefined().parse(payload)
      ctx.ytdlpInstaller.cancel()
    },
    [Commands.CancelFfmpegInstall]: async (payload: unknown) => {
      z.undefined().parse(payload)
      cancelVerifiedFfmpegInstall(userDataDir)
    },
    [Commands.InstallFfmpeg]: async (payload: unknown) => {
      z.undefined().parse(payload)
      const operation = () =>
        installManagedFfmpeg(
          userDataDir,
          (status) =>
            ctx.eventBus.emit(Events.FfmpegInstallStatusChanged, status),
          settingsManager.getProxy()
        )
      return ctx.trackAsyncWork ? ctx.trackAsyncWork(operation) : operation()
    },

    [Commands.ParseTorrent]: async ({ base64 }: { base64: string }) => {
      return torrentParser.parse(base64)
    },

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

    [Commands.HandleDroppedTorrent]: async ({
      base64,
      name,
    }: {
      base64: string
      name: string
    }) => {
      const meta = await torrentParser.parse(base64)
      sendToAddTaskWindow(ctx, Events.ProtocolTorrentFile, {
        payload: { name, dataBase64: base64 },
        meta,
      })
      return { ok: true }
    },

    [Commands.PauseTask]: async (taskId: string) => {
      await pauseTask(taskId, pauseResumeDeps)
      return { ok: true }
    },

    [Commands.ResumeTask]: async (taskId: string) => {
      await resumeTask(taskId, pauseResumeDeps)
      return { ok: true }
    },

    // Plural task commands (option C): one IPC request per multi-select
    // action. Per-task outcomes come back IPC-safe; the bulk close inside
    // runBulkTaskAction forces one immediate snapshot flush.
    [Commands.ChangeBtStorage]: async (rawPayload: unknown) => {
      const request = btStorageRequestSchema.parse(rawPayload)
      await supervisor.waitUntilReady(ENGINE_READY_TIMEOUT_MS)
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

    [Commands.SetSelectedFiles]: createSetSelectedFilesHandler({
      taskManager,
      engine: adapter,
      db: motrixDatabase,
      eventBus,
      runTaskMutation,
    }),

    [Commands.ReopenMagnetFileSelection]: async (taskId: string) => {
      await magnetTracker.reopenFileSelection(taskId)
      return { ok: true }
    },

    ...torrentCreatorHandlers(
      (sender) =>
        windowManager.getWindowIdBySender(sender) === 'create-torrent',
      directoryHistory.wrap(async (request) => {
        await activatePluginsForTask('bt', '')
        return createAndPersist(request)
      }),
      () => ctx.rendererRecovery?.supervisor.enterModal()
    ),
    [Commands.CreateTask]: directoryHistory.wrap(async (request: unknown) => {
      try {
        request = admitTaskCreateRequest(request)
      } catch (error) {
        const failure = taskCreateSourceFailure(error)
        if (failure) return failure
        throw error
      }
      // Activate plugins only after source admission, before task creation,
      // so beforeCreate hooks see the validated request (onTaskType/onProtocol
      // resolvers don't activate at startup).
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
              const targetSaveDir = await canonicalizeSaveDir(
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
          // Plan B Task 3: user confirmed file selection for a magnet
          // whose metadata resolved while a `magnet_metadata_resolution`
          // task already exists in DB. Swap the instance in place so
          // the task identity, name, and Downloads list position
          // survive — instead of creating a duplicate task.
          if (req.payload.kind === 'torrent-base64' && req.existingTaskId) {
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
                    saveDir: req.saveDir,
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
                return await swapMagnetMetadataForBt(
                  {
                    taskId: req.existingTaskId,
                    base64: req.payload.base64,
                    selectedFiles: req.selectedFiles,
                    saveDir: req.saveDir,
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
                      sessionManager.runExclusivePersistence(operation),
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
      return createAndPersist(request, {
        ...createDeps,
        allowManualPageExtraction: true,
      })
    }),

    [Commands.MutateDirectoryPreferences]: directoryPreferences.mutate,

    [Commands.SaveDownloadsSettings]: createSaveDownloadsSettingsHandler(
      settingsManager,
      {
        apply: async (oldEngine, result) => {
          await supervisor.applyDefaultSaveDir(
            settingsManager.getApp().defaultSaveDir
          )
          await supervisor.applyEngineSettings(
            oldEngine,
            settingsManager.getEngine()
          )
          if (result.requiresRestart)
            publishEngineRestartRequired(
              { eventBus, notificationCenter, log },
              result.changedRestartKeys ?? []
            )
        },
      }
    ),

    [Commands.SaveGeneralSettings]: createSaveGeneralSettingsHandler(
      settingsManager,
      {
        applySavedApp: async (patch) => {
          if (
            patch.launchAtStartup !== undefined ||
            patch.showMainWindowAtLogin !== undefined
          ) {
            syncAutoLaunch(settingsManager.getApp().launchAtStartup)
          }
          if (patch.defaultSaveDir !== undefined) {
            await supervisor.applyDefaultSaveDir(
              settingsManager.getApp().defaultSaveDir
            )
          }
        },
      }
    ),

    [Commands.OpenSettingsDirectory]: async (payload: unknown) => {
      z.undefined().parse(payload)
      shell.showItemInFolder(settingsManager.getFilePath())
      // The native reveal API does not report a completion result.
      return true
    },

    [Commands.UpdateSettings]: async (partial: unknown) => {
      const oldFull = settingsManager.get()

      // Apply privacy gate on the incoming partial before merging.
      const simulated = mergePartialForGate(oldFull, partial)
      const gated = await applyNatPrivacyGate({
        oldSettings: oldFull,
        newSettings: simulated,
        dialogConfirm: async (opts) => {
          const r = await dialog.showMessageBox({
            type: 'warning',
            title: opts.title,
            message: opts.message,
            detail: opts.detail,
            buttons: ['Cancel', 'Enable'],
            defaultId: 0,
            cancelId: 0,
          })
          return r.response === 1
        },
      })

      // Build a patched partial that reflects the user's dialog choice.
      const partialObj = partial as Record<string, unknown> | null | undefined
      const proxySubmitted =
        typeof partialObj === 'object' &&
        partialObj !== null &&
        Object.hasOwn(partialObj, 'proxy')
      const appPartial = partialObj?.app as
        | { protocols?: { magnet?: unknown } }
        | undefined
      const magnetPreferenceSubmitted =
        typeof appPartial?.protocols?.magnet === 'boolean'
      const natPartial = partialObj?.nat as
        | Record<string, unknown>
        | null
        | undefined
      const patched = {
        ...partialObj,
        // The confirmation snapshot can be stale by the time this write is
        // queued. Only replace submitted toggles; copying untouched flags can
        // re-enable external checks disabled by another window in the meantime.
        ...(natPartial && typeof natPartial === 'object'
          ? {
              nat: {
                ...natPartial,
                ...(Object.hasOwn(natPartial, 'natTypeDetectionEnabled')
                  ? {
                      natTypeDetectionEnabled:
                        gated.nat.natTypeDetectionEnabled,
                    }
                  : {}),
                ...(Object.hasOwn(natPartial, 'portReachabilityCheckEnabled')
                  ? {
                      portReachabilityCheckEnabled:
                        gated.nat.portReachabilityCheckEnabled,
                    }
                  : {}),
              },
            }
          : {}),
      }

      const result = await settingsManager.update(patched)
      return applySavedSettings(
        result,
        async () => {
          const newFull = settingsManager.get()

          const proxySettingsChanged = proxyChanged(
            oldFull.proxy,
            newFull.proxy
          )
          if (
            proxySettingsChanged ||
            proxySubmitted ||
            appliedDownloadProxyPolicy.snapshot() === null
          ) {
            await appliedDownloadProxyPolicy.applyTransition(() => {
              const latestProxy = settingsManager.get().proxy
              // A command-local old value cannot describe concurrent updates
              // across independent scopes. Stale commands do no work; the one
              // matching the latest persisted value idempotently reasserts all
              // proxy consumers, including aria2's explicit direct route.
              return proxyChanged(newFull.proxy, latestProxy)
                ? Promise.resolve({ downloadProxy: 'unchanged' } as const)
                : proxyApplier.applyAll(latestProxy)
            })
          }

          // Proxy state is security-sensitive and settings are already durable at
          // this point. Apply/fail-closed before unrelated shell side effects can
          // reject and otherwise leave aria2 on the previous non-null route.
          let protocolAssociationApplied: boolean | undefined

          if (oldFull.app.updateChannel !== newFull.app.updateChannel) {
            updateManager.setChannel(newFull.app.updateChannel)
          }

          if (oldFull.app.launchAtStartup !== newFull.app.launchAtStartup) {
            syncAutoLaunch(newFull.app.launchAtStartup)
          }
          if (
            oldFull.app.browserBridgeEnabled !==
            newFull.app.browserBridgeEnabled
          ) {
            await bridgeManager.setEnabled(newFull.app.browserBridgeEnabled)
          }
          if (oldFull.bridge.fixedPort !== newFull.bridge.fixedPort) {
            await bridgeManager.restart()
          }
          if (
            magnetPreferenceSubmitted ||
            oldFull.app.protocols.magnet !== newFull.app.protocols.magnet
          ) {
            const registration = protocolManager.register()
            if (registration?.magnetMatchesSetting !== null) {
              protocolAssociationApplied = registration?.magnetMatchesSetting
            }
            const appImageView = await reconcileAppImageIntegrationFromSettings(
              {
                getMagnetEnabled: () => newFull.app.protocols.magnet,
              }
            )
            if (
              appImageView.supported &&
              appImageView.decision === 'accepted' &&
              appImageView.owner === 'self'
            ) {
              protocolAssociationApplied = appImageView.status === 'healthy'
            }
          }

          if (
            oldFull.app.language !== newFull.app.language ||
            typeof (partial as { app?: { language?: unknown } } | null)?.app
              ?.language === 'string'
          ) {
            await ctx.applyLocale?.(settingsManager.get().app.language)
          }

          if (oldFull.app.defaultSaveDir !== newFull.app.defaultSaveDir) {
            await supervisor.applyDefaultSaveDir(newFull.app.defaultSaveDir)
          }

          if (
            oldFull.tracker.sourcesEnabled !== newFull.tracker.sourcesEnabled
          ) {
            await trackerManager.applySourcesChange(
              newFull.tracker.sourcesEnabled
            )
          }

          if (
            oldFull.tracker.blacklistEnabled !==
            newFull.tracker.blacklistEnabled
          ) {
            await trackerManager.applyBlacklistChange(
              newFull.tracker.blacklistEnabled
            )
          }

          if (
            JSON.stringify(oldFull.tracker.sources) !==
              JSON.stringify(newFull.tracker.sources) ||
            JSON.stringify(oldFull.tracker.blacklistSources) !==
              JSON.stringify(newFull.tracker.blacklistSources) ||
            oldFull.tracker.maxTrackerCount !==
              newFull.tracker.maxTrackerCount ||
            oldFull.tracker.probeEnabled !== newFull.tracker.probeEnabled ||
            oldFull.tracker.minSuccessRate !== newFull.tracker.minSuccessRate ||
            oldFull.tracker.healthyThresholdMs !==
              newFull.tracker.healthyThresholdMs
          ) {
            await trackerManager.applySelectionChange()
          }

          if (
            oldFull.tracker.autoSync !== newFull.tracker.autoSync ||
            oldFull.tracker.syncIntervalHours !==
              newFull.tracker.syncIntervalHours
          ) {
            trackerManager.applySyncScheduleChange()
          }

          await supervisor.applyEngineSettings(oldFull.engine, newFull.engine)

          if (oldFull.engine.dnsMode !== newFull.engine.dnsMode) {
            await supervisor.applyAsyncDns(
              dnsModeToAsyncDns(newFull.engine.dnsMode)
            )
            // Mode changes re-arm the auto fallback so a later switch back to
            // 'auto' starts optimistic again.
            dnsFallback?.reset()
          }

          if (result.requiresRestart) {
            publishEngineRestartRequired(
              { eventBus, notificationCenter, log },
              result.changedRestartKeys
            )
          }

          return protocolAssociationApplied === undefined
            ? result
            : { ...result, protocolAssociationApplied }
        },
        (err) =>
          log.warn({ err }, 'settings saved but runtime application failed')
      )
    },

    [Commands.RestartEngine]: async () => {
      await supervisor.restart()
      return { ok: true }
    },

    [Commands.RecoverEngine]: async (payload: unknown) => {
      return supervisor.recover(engineRecoverySchema.parse(payload))
    },

    [Commands.ConfirmPortSwitch]: async (newPort: number) => {
      await settingsManager.update({ engine: { rpcPort: newPort } })
      return { ok: true }
    },

    [Commands.NextTorrent]: async () => {
      const advanced = await protocolManager.nextTorrent()
      return { advanced }
    },

    [Commands.DownloadAllTorrents]: async (rawOptions: unknown) => {
      const options = torrentBatchCreateOptionsSchema.parse(rawOptions)
      const torrents = await protocolManager.downloadAllTorrents()
      let succeeded = 0
      let failed = 0
      let firstTaskId: string | null = null

      for (const [index, torrent] of torrents.entries()) {
        try {
          await activatePluginsForTask('bt', '')
          const result = await createAndPersist({
            type: 'bt',
            payload: {
              kind: 'torrent-base64',
              base64: torrent.payload.dataBase64,
            },
            selectedFiles:
              index === 0
                ? options.selectedFiles
                : torrent.meta.files.map((file) => file.index),
            saveDir: options.saveDir,
            dlLimit: options.dlLimit,
            ulLimit: options.ulLimit,
            seedRatio: options.seedRatio,
            displayName: torrent.meta.name,
          })
          if (
            result.outcome === 'conflict' ||
            result.outcome === 'invalid-source'
          ) {
            failed += 1
            continue
          }
          succeeded += 1
          firstTaskId ??= result.taskId
        } catch (err) {
          failed += 1
          log.warn(
            { err, torrent: torrent.payload.name },
            'batch torrent creation failed'
          )
        }
      }

      if (succeeded > 0) directoryHistory.record(options.saveDir)

      return {
        total: torrents.length,
        succeeded,
        failed,
        firstTaskId,
      }
    },

    // CloseCurrentWindow needs event.sender — the wrapper in registerCommandHandlers
    // passes sender as the first arg so this handler can resolve the window id.
    [Commands.CloseCurrentWindow]: async (
      sender: WebContents,
      rawOptions?: unknown
    ) => {
      const options = closeCurrentWindowSchema.parse(rawOptions ?? {})
      const id = windowManager.getWindowIdBySender(sender)
      if (id) {
        if (id === 'add-task') {
          protocolManager.resetDialogState()
        }
        windowManager.closeAndRecycle(id)
        if (
          options.showMain === true ||
          (options.showMain === 'if-visible' &&
            windowManager.get('main')?.isVisible())
        ) {
          windowManager.show('main')
        }
        if (options.navigateMainTo) {
          // Events.NavigateTo is forwarded to the main window only — see
          // src/main/ipc/events.ts. Emitting after closeAndRecycle/show
          // lets the closing child window atomically hand off the route
          // to the main React Router tree.
          eventBus.emit(Events.NavigateTo, options.navigateMainTo)
        }
      }
      return { ok: true }
    },

    // Operate only on the trusted window that originated each custom caption
    // control request. No renderer can target a different BrowserWindow.
    [Commands.MinimizeCurrentWindow]: async (sender: WebContents) => {
      const win = BrowserWindow.fromWebContents(sender)
      if (win && !win.isDestroyed() && win.isMinimizable()) {
        win.minimize()
      }
      return { ok: true }
    },

    [Commands.ToggleMaximizeCurrentWindow]: async (sender: WebContents) => {
      const win = BrowserWindow.fromWebContents(sender)
      if (
        win &&
        !win.isDestroyed() &&
        !win.isFullScreen() &&
        win.isMaximizable()
      ) {
        if (win.isMaximized()) {
          win.unmaximize()
        } else {
          win.maximize()
        }
      }
      return { ok: true }
    },

    [Commands.PickSaveDir]: async (
      sender: WebContents,
      params: { defaultPath?: string }
    ) => {
      if (saveDirPickersInFlight.has(sender)) return null

      saveDirPickersInFlight.add(sender)
      try {
        const options: OpenDialogOptions = {
          properties: ['openDirectory'],
          defaultPath: params.defaultPath,
        }
        const parent = BrowserWindow.fromWebContents(sender)
        const result =
          parent && !parent.isDestroyed()
            ? await dialog.showOpenDialog(parent, options)
            : await dialog.showOpenDialog(options)
        if (result.canceled || result.filePaths.length === 0) {
          return null
        }
        const selected = await realpath(result.filePaths[0]).catch(() => null)
        return selected ? { path: selected } : null
      } finally {
        saveDirPickersInFlight.delete(sender)
      }
    },

    // ResizeWindow needs event.sender — the wrapper in registerCommandHandlers
    // passes sender as the first arg so this handler can resolve the BrowserWindow.
    [Commands.ResizeWindow]: async (
      sender: WebContents,
      params: { width: number; height: number }
    ) => {
      const win = BrowserWindow.fromWebContents(sender)
      if (win && !win.isDestroyed()) {
        const [currentWidth, currentHeight] = win.getSize()
        if (currentWidth !== params.width || currentHeight !== params.height) {
          // Electron #42258: setSize cannot shrink non-resizable windows on
          // Windows and Linux. Partial bounds preserve the window position.
          win.setBounds({ width: params.width, height: params.height }, true)
        }
      }
      return { ok: true }
    },

    [Commands.ShowMainWindow]: async (payload: unknown) => {
      const options = z
        .object({ section: z.literal('media-tools') })
        .optional()
        .parse(payload)
      windowManager.show('main')
      if (options)
        eventBus.emit(
          Events.NavigateTo,
          '/settings/integration#integration-media'
        )
      return { ok: true }
    },

    [Commands.ShowAddTaskWindow]: async (rawPayload: unknown) => {
      const { prefill } = showAddTaskWindowSchema.parse(rawPayload ?? {})
      sendToAddTaskWindow(
        ctx,
        Events.SetAddTaskMode,
        prefill ?? { mode: 'links' }
      )
      return { ok: true }
    },

    [Commands.OpenExternal]: async (url: string) => {
      if (/^(https?|mailto):/i.test(url)) {
        await shell.openExternal(url)
      }
      return { ok: true }
    },

    [Commands.EnableAppImageIntegration]: async () =>
      enableAppImageIntegrationFromSettings({
        getMagnetEnabled: () => settingsManager.getApp().protocols.magnet,
      }),

    [Commands.ConfigureAppImageNativeHost]: async (raw: unknown) => {
      const action = appImageNativeHostActionSchema.parse(raw)
      const registry = bridgeManager.current?.registry
      return (
        (await getAppImageNativeHost()?.configure(
          action,
          registry
            ? {
                chromium: registry.listManifestIds('chromium'),
                firefox: registry.listManifestIds('firefox'),
              }
            : nativeMessagingExtensions,
          settingsManager.getApp().browserBridgeEnabled
        )) ?? { supported: false }
      )
    },

    [Commands.RemoveAppImageIntegration]: async () =>
      removeAppImageIntegrationFromSettings({
        getMagnetEnabled: () => settingsManager.getApp().protocols.magnet,
      }),

    [Commands.RequestDefaultTorrentHandler]: async () => {
      if (getPortableProfile())
        throw new AppError(
          ErrorCode.SettingsInvalid,
          i18n.t('settings.portable.integrationUnavailable')
        )
      if (process.platform === 'darwin') {
        // macOS has no central default-apps panel. The previous implementation
        // opened the General preference pane, which is unrelated to file
        // associations. Pending evaluation of native LSSetDefaultRoleHandler
        // bindings; for now we keep the (suboptimal) jump so the button does
        // something rather than nothing.
        await shell.openExternal(
          'x-apple.systempreferences:com.apple.preference.general'
        )
        return { ok: true, action: 'opened-settings' as const }
      }
      if (process.platform === 'win32') {
        try {
          await shell.openExternal(await resolveWindowsDefaultAppsSettingsUrl())
          return { ok: true, action: 'opened-settings' as const }
        } catch {
          await shell.openExternal(
            EXTERNAL_URLS.motrix.manual.defaultApplication
          )
          return { ok: true, action: 'opened-fallback' as const }
        }
      }
      try {
        await setLinuxDefaultTorrentHandler()
        return { ok: true, action: 'set' as const }
      } catch {
        await shell.openExternal(EXTERNAL_URLS.motrix.manual.defaultApplication)
        return { ok: true, action: 'opened-fallback' as const }
      }
    },

    [Commands.RevealInFolder]: createRevealInFolderHandler({
      shell,
      getTask: (taskId) => taskManager.getById(taskId),
    }),
    [Commands.OpenTaskFile]: createOpenTaskFileHandler({
      shell,
      getTask: (taskId) => taskManager.getById(taskId),
    }),

    [Commands.EnableNat]: async () => natHandlers.enable(),
    [Commands.DisableNat]: async () => natHandlers.disable(),
    [Commands.ForceRemapNat]: async () => natHandlers.forceRemap(),
    [Commands.RunNatDiagnostic]: async () => natHandlers.runDiagnostic(),
    [Commands.ExportNatBundle]: async () => natHandlers.exportBundle(),

    [Commands.CheckForUpdates]: async () => {
      await updateManager.check()
      return { ok: true }
    },

    [Commands.DownloadUpdate]: async () => {
      await updateManager.download()
      return { ok: true }
    },

    [Commands.InstallUpdate]: async () => {
      updateManager.install()
      return { ok: true }
    },

    [Commands.RetryTrackerSources]: async () =>
      trackerManager.syncAndCurate('retry'),

    [Commands.SyncTrackers]: async () => {
      log.info('syncTrackers: invoked')
      try {
        const result = await trackerManager.syncAndCurate()
        log.info(
          {
            totalFetched: result.totalFetched,
            totalHealthy: result.totalHealthy,
            totalCurated: result.totalCurated,
          },
          'syncTrackers: ok'
        )
        return result
      } catch (err) {
        log.error({ err }, 'syncTrackers: failed')
        throw err
      }
    },

    [Commands.ApplyTaskTrackerPlan]: async (raw: unknown) => {
      const { taskId, engineGid, fingerprint } =
        taskTrackerApplySchema.parse(raw)
      await trackerManager.applyTaskTrackerPlan(taskId, engineGid, fingerprint)
    },

    [Commands.SetTaskBtTracker]: async (raw: unknown) => {
      const { taskId, engineGid, trackers } = taskTrackerEditSchema.parse(raw)
      const task = taskManager.getByEngineTaskId(engineGid)
      if (!task || task.id !== taskId) throw new Error('Tracker task changed')
      await trackerManager.setBtTracker(taskId, engineGid, trackers)
    },

    [Commands.SyncTaskBtTracker]: async (params: { engineGid: string }) => {
      const task = taskManager.getByEngineTaskId(params.engineGid)
      if (!task) return
      const pair = motrixDatabase.getTask(task.id)
      const isPrivate = pair?.task.isPrivate ?? task.bt?.isPrivate ?? true
      await trackerManager.syncBtTracker(task.id, params.engineGid, isPrivate)
    },

    [Commands.UpdateMenuContext]: async (sender: WebContents, raw: unknown) => {
      if (windowManager.getWindowIdBySender(sender) !== 'main') {
        throw new Error('Blocked menu-context update from a non-main window')
      }
      const patch = MenuContextPatchSchema.parse(raw)
      contextStore.merge(patch)
      return { ok: true }
    },

    [Commands.UpdateGeoIPDatabase]: createUpdateGeoIPDatabaseHandler({
      geoipManager,
    }),

    [Commands.EnablePlugin]: async (id: string) => {
      await pluginHost.enable(id)
      const state = pluginStateStore.get(id)
      if (state) {
        eventBus.emit(Events.PluginStatusChanged, {
          id,
          status: state.status,
          enabled: state.enabled,
        })
      }
      eventBus.emit(Events.ContributionIndexChanged)
      return { ok: true }
    },

    [Commands.DisablePlugin]: async (id: string) => {
      await pluginHost.disable(id, 'plugin.user_disabled', 'disabled', {
        recordError: false,
      })
      const state = pluginStateStore.get(id)
      eventBus.emit(Events.PluginStatusChanged, {
        id,
        status: state?.status ?? 'disabled',
        enabled: false,
      })
      eventBus.emit(Events.ContributionIndexChanged)
      return { ok: true }
    },

    [Commands.UpdatePluginConfig]: async (payload: unknown) => {
      const parsed = updatePluginConfigSchema.parse(payload)
      const indexed = pluginRegistry.get(parsed.pluginId)
      if (!indexed) {
        throw new AppError(
          ErrorCode.PluginManifestInvalid,
          `unknown plugin: ${parsed.pluginId}`
        )
      }

      // Walk schema to collect secret-flagged field names.
      const schema = indexed.manifest.contributes?.configuration?.schema
      const properties =
        schema &&
        typeof schema === 'object' &&
        'properties' in schema &&
        schema.properties &&
        typeof schema.properties === 'object'
          ? (schema.properties as Record<string, unknown>)
          : {}
      const secretFields = new Set<string>()
      for (const [key, prop] of Object.entries(properties)) {
        if (
          prop &&
          typeof prop === 'object' &&
          (prop as { secret?: boolean }).secret === true
        ) {
          secretFields.add(key)
        }
      }

      // Build effective patch with secrets encrypted.
      const prior = settingsManager.get().plugins[parsed.pluginId] ?? {}
      const effective: Record<string, unknown> = {}
      const changes: Array<{ key: string; value: unknown; previous: unknown }> =
        []
      for (const [key, value] of Object.entries(parsed.patch)) {
        let stored: unknown = value
        if (secretFields.has(key) && typeof value === 'string') {
          if (!capabilityHost.secrets.available()) {
            throw new AppError(
              ErrorCode.PluginRuntimeFault,
              'secret store unavailable; cannot persist secret field'
            )
          }
          stored = await capabilityHost.secrets.encrypt(value)
        }
        effective[key] = stored
        changes.push({ key, value: stored, previous: prior[key] })
      }

      const nextConfig = { ...prior, ...effective }
      // Spec §7 L2319-2333 — appSettings.plugins[id] carries `config` ONLY.
      // Never write `enabled` here; that field lives exclusively in
      // plugin_state (managed by PluginStateStore). Co-locating them would
      // race with the circuit breaker and the user-driven enable/disable
      // toggle.
      await settingsManager.update({
        plugins: { [parsed.pluginId]: nextConfig },
      })

      // Emit + fire in-VM listeners.
      eventBus.emit(Events.PluginConfigChanged, {
        pluginId: parsed.pluginId,
        changes,
      })
      capabilityHost.configFor(parsed.pluginId).applyExternalChange(changes)

      return { ok: true }
    },

    [Commands.InstallPlugin]: async (payload: unknown) => {
      try {
        const parsed = installPluginPayloadSchema.parse(payload)
        let moextPath: string
        let expect: RegistryExpectation | undefined
        if (parsed.sourceType === 'registry') {
          const entry = await registryClient.get(parsed.pluginId, hostVersion)
          if (!entry) {
            const failure = registryClient.status().error
            if (failure) throw new PluginNetworkError(failure)
            throw new AppError(
              ErrorCode.PluginManifestInvalid,
              'plugin.install.registry_entry_missing'
            )
          }
          // The UI disables the button; main still enforces the gate
          // (viewable-but-not-installable is a contract, not a style).
          if (!entry.compatible) {
            throw new PluginEngineVersionTooOld(
              entry.engines.motrix,
              hostVersion
            )
          }
          moextPath = path.join(
            userDataDir,
            'plugin-downloads',
            `registry-${parsed.pluginId}-${Date.now()}.moext`
          )
          await downloadRegistryMoext(entry, moextPath, pluginFetch)
          expect = buildRegistryExpectation(entry)
        } else {
          moextPath = await materializeMoext(parsed)
        }
        const result = await pluginInstaller.stage(
          moextPath,
          toSourceInput(parsed),
          { expect, runtimeHost: pluginHost }
        )
        if (result.committed && result.pluginId) {
          eventBus.emit(Events.PluginInstalled, { pluginId: result.pluginId })
        } else {
          eventBus.emit(Events.PluginInstallConsentRequested, {
            stagingId: result.stagingId,
            consent: result.consent,
          })
        }
        return result
      } catch (error) {
        if (error instanceof PluginNetworkError)
          return { networkError: error.failure }
        if (error instanceof PluginEngineVersionTooOld) {
          return {
            incompatible: {
              required: error.required,
              hostVersion: error.hostVersion,
            },
          } satisfies PluginInstallCompatibilityFailure
        }
        throw error
      }
    },

    [Commands.CheckPluginUpdates]: async (payload: unknown) => {
      const parsed = checkPluginUpdatesPayloadSchema.parse(payload)
      await pluginHost.refreshSecurityPolicy?.(parsed?.force)
      if (parsed?.force) await registryClient.refresh()
      const entries = await registryClient.list(hostVersion)
      return scanForUpdates(pluginRegistry.list(), entries)
    },

    [Commands.InstallBuiltinUpdate]: async (payload: unknown) => {
      try {
        const parsed = builtinUpdatePayloadSchema.parse(payload)
        const entry = await registryClient.get(parsed.pluginId, hostVersion)
        if (!entry) {
          const failure = registryClient.status().error
          if (failure) throw new PluginNetworkError(failure)
        }
        if (entry?.origin !== 'builtin') {
          throw new AppError(
            ErrorCode.PluginManifestInvalid,
            'plugin.update.builtin_entry_missing'
          )
        }
        const effective = pluginRegistry.get(parsed.pluginId)?.manifest
        if (!effective) {
          throw new AppError(
            ErrorCode.PluginManifestInvalid,
            'plugin.update.builtin_entry_missing'
          )
        }
        const staged = await builtinUpdater.stage(entry, effective)
        if (staged.trustChanged) {
          return { needsConsent: true, ...staged }
        }
        const wasActive = pluginHost.isActive(parsed.pluginId)
        await builtinUpdater.commit(staged.stagingId)
        const restartRequired = await reactivateBuiltin(
          parsed.pluginId,
          wasActive
        )
        // Same event ConfirmPluginInstall emits after a community install
        // commits: usePlugins.onLifecycle refetches ListPlugins so the
        // plugin's version/status/source.type (builtin -> builtin-update)
        // update live, without a remount. Only on the committed path — a
        // needsConsent return above has not touched disk yet.
        eventBus.emit(Events.PluginInstalled, { pluginId: parsed.pluginId })
        return { ok: true, restartRequired }
      } catch (error) {
        if (error instanceof PluginNetworkError)
          return { networkError: error.failure }
        throw error
      }
    },

    [Commands.ConfirmBuiltinUpdate]: async (payload: unknown) => {
      const parsed = builtinStagingPayloadSchema.parse(payload)
      const stagedPluginId = builtinUpdater.pluginIdForStaging(parsed.stagingId)
      if (!stagedPluginId) {
        throw new AppError(
          ErrorCode.PluginManifestInvalid,
          'plugin.update.builtin_staging_not_found'
        )
      }
      const wasActive = pluginHost.isActive(stagedPluginId)
      const { pluginId } = await builtinUpdater.commit(parsed.stagingId)
      const restartRequired = await reactivateBuiltin(pluginId, wasActive)
      eventBus.emit(Events.PluginInstalled, { pluginId })
      return { ok: true, restartRequired }
    },

    [Commands.CancelBuiltinUpdate]: async (payload: unknown) => {
      const parsed = builtinStagingPayloadSchema.parse(payload)
      await builtinUpdater.cancel(parsed.stagingId)
      return { ok: true }
    },

    [Commands.RevertBuiltinToBundled]: async (payload: unknown) => {
      const parsed = builtinUpdatePayloadSchema.parse(payload)
      const wasActive = pluginHost.isActive(parsed.pluginId)
      await builtinUpdater.revert(parsed.pluginId)
      const restartRequired = await reactivateBuiltin(
        parsed.pluginId,
        wasActive
      )
      eventBus.emit(Events.PluginInstalled, { pluginId: parsed.pluginId })
      return { ok: true, restartRequired }
    },

    [Commands.ConfirmPluginInstall]: async (payload: unknown) => {
      const parsed = confirmPluginInstallPayloadSchema.parse(payload)
      const { pluginId } = await pluginInstaller.commit(
        parsed.stagingId,
        parsed.grants,
        pluginHost
      )
      eventBus.emit(Events.PluginInstalled, { pluginId })
      return { ok: true, pluginId }
    },

    [Commands.CancelPluginInstall]: async (payload: unknown) => {
      const parsed = z.object({ stagingId: z.string().min(1) }).parse(payload)
      await pluginInstaller.cancel(parsed.stagingId)
      return { ok: true }
    },

    [Commands.UpdatePluginGrants]: async (payload: unknown) => {
      const parsed = z
        .object({
          pluginId: z.string().min(1),
          patch: z.record(z.string(), z.enum(['granted', 'denied'])),
        })
        .parse(payload)
      const grants = await pluginGrants.updateGrants(
        parsed.pluginId,
        parsed.patch
      )
      // GrantsManager emits internally; commands.ts does not double-emit.
      return { ok: true, grants }
    },

    [Commands.UninstallPlugin]: async (payload: unknown) => {
      const parsed = z.object({ pluginId: z.string().min(1) }).parse(payload)
      await pluginInstaller.uninstall(parsed.pluginId, pluginHost)
      await settingsManager.removePluginConfig(parsed.pluginId)
      eventBus.emit(Events.PluginUninstalled, { pluginId: parsed.pluginId })
      return { ok: true }
    },

    [Commands.ClearPluginLogs]: async (payload: unknown) => {
      const parsed = z.object({ pluginId: z.string().min(1) }).parse(payload)
      await capabilityHost.clearLog(parsed.pluginId)
      return { ok: true }
    },

    [Commands.SetPluginLogVerbose]: async (payload: unknown) => {
      const parsed = PluginLogVerboseRequestSchema.parse(payload)
      capabilityHost.setLogVerbose(parsed.pluginId, parsed.verbose)
      return capabilityHost.getLogState(parsed.pluginId)
    },
  }
}

export function registerCommandHandlers(ctx: CommandContext): () => void {
  const handlers = buildCommandHandlers(ctx)
  const channels = Object.keys(handlers)
  const invoke = (operation: () => unknown): Promise<unknown> =>
    ctx.trackAsyncWork
      ? ctx.trackAsyncWork(async () => operation())
      : Promise.resolve().then(operation)

  const createTask = handlers[Commands.CreateTask]
  if (!createTask) throw new Error('CreateTask handler is not registered')
  const selectionTimeout = new MagnetSelectionTimeout({
    eventBus: ctx.eventBus,
    getSettings: () => ctx.settingsManager.getApp(),
    getTasks: () => ctx.taskManager.getAll(),
    isEngineReady: () => ctx.supervisor.getState() === EngineState.Ready,
    getSelection: (taskId) => ctx.magnetTracker.getFileSelection(taskId),
    createTask: async (request) =>
      (await createTask(request)) as TaskCreateCommandResult,
    notify: (input) => ctx.notificationCenter.notify(input),
    log: getLogger('magnet-selection-timeout'),
    runWork: ctx.trackAsyncWork,
  })
  if (ctx.waitForTasksReady) {
    void ctx.waitForTasksReady().then(
      () => {
        selectionTimeout.start()
        ctx.mediaSelections?.start()
      },
      (error: unknown) =>
        getLogger('magnet-selection-timeout').warn(
          { error },
          'Task restore failed'
        )
    )
  } else {
    ctx.mediaSelections?.start()
    selectionTimeout.start()
  }

  if (ctx.rendererRecovery) {
    const recovery = ctx.rendererRecovery
    channels.push(Commands.ExecuteRendererSubmission)
    registerTrustedIpcHandler(
      Commands.ExecuteRendererSubmission,
      (event, raw: unknown) => {
        const request = rendererSubmissionSchema.parse(raw)
        const id = recovery.supervisor.validate(
          event.sender,
          request.generation
        )
        const handler = handlers[request.channel]
        if (!handler) throw new Error('Submission handler is unavailable')
        return recovery.submissions.execute(id, request, () => {
          recovery.intents.clear(id)
          return invoke(() => handler(...request.args))
        })
      }
    )
  }

  for (const [channel, handler] of Object.entries(handlers)) {
    // Window-bound commands need event.sender — pass it as the first arg.
    if (
      channel === Commands.CloseCurrentWindow ||
      channel === Commands.MinimizeCurrentWindow ||
      channel === Commands.ToggleMaximizeCurrentWindow ||
      channel === Commands.PickSaveDir ||
      channel === Commands.PickTorrentSource ||
      channel === Commands.CreateTorrent ||
      channel === Commands.SaveTorrentFile ||
      OPERATION_CHANNELS.has(channel) ||
      channel === Commands.PickFile ||
      channel === Commands.ResizeWindow ||
      channel === Commands.UpdateMenuContext
    ) {
      registerTrustedIpcHandler(channel, (event, ...args) => {
        const leaveModal =
          channel === Commands.PickSaveDir || channel === Commands.PickFile
            ? ctx.rendererRecovery?.supervisor.enterModal()
            : undefined
        return invoke(() =>
          // biome-ignore lint/suspicious/noExplicitAny: sender forwarded explicitly
          (handler as any)(event.sender, ...args)
        ).finally(() => leaveModal?.())
      })
    } else if (channel === Commands.OpenTaskFile) {
      registerTrustedIpcHandler(channel, async (_event, ...args) => {
        try {
          await invoke(() => handler(...args))
          return makeProtocolSuccess(null)
        } catch (error) {
          // Electron serializes thrown errors as messages, dropping the code
          // needed to distinguish filesystem failures from OS app failures.
          return makeProtocolFailure(error)
        }
      })
    } else {
      registerTrustedIpcHandler(channel, async (_event, ...args) =>
        invoke(() => handler(...args))
      )
    }
  }
  return () => {
    void selectionTimeout.stopAndDrain()
    for (const channel of channels) {
      ipcMain.removeHandler(channel)
    }
  }
}

function proxyChanged(a: ProxySettings, b: ProxySettings): boolean {
  return JSON.stringify(a) !== JSON.stringify(b)
}

function mergePartialForGate<T>(base: T, partial: unknown): T {
  if (!partial || typeof partial !== 'object') return base
  const p = partial as Record<string, unknown>
  const merged = { ...base } as Record<string, unknown>
  if (p.nat && typeof p.nat === 'object') {
    merged.nat = {
      ...((base as Record<string, unknown>).nat as object),
      ...(p.nat as object),
    }
  }
  if (p.engine && typeof p.engine === 'object') {
    merged.engine = {
      ...((base as Record<string, unknown>).engine as object),
      ...(p.engine as object),
    }
  }
  if (p.app && typeof p.app === 'object') {
    merged.app = {
      ...((base as Record<string, unknown>).app as object),
      ...(p.app as object),
    }
  }
  return merged as T
}
