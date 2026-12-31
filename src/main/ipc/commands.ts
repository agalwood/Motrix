import { realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { BridgeReceiverError } from '@core/bridge-receiver/errors'
import type { AdaptedMux } from '@core/bridge-receiver/submit-download-adapter'
import type { DnsFallbackConsumer } from '@core/engine/aria2/dns-fallback'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import { EventBus } from '@core/events/event-bus'
import { canonicalizeSaveDir } from '@core/fs/canonicalize-save-dir'
import type { GeoIPManager } from '@core/geoip/geo-ip-manager'
import { buildCoreCommandHandlers } from '@core/host/commands'
import { getLogger } from '@core/logger'
import { withMediaToolFetch } from '@core/media/media-tool-fetch'
import { publicExtractorProxyOptions } from '@core/media/ytdlp/host-resolver'
import type { ManagedYtdlp } from '@core/media/ytdlp/managed-ytdlp'
import type { MediaResolver } from '@core/media/ytdlp/media-resolver'
import type { SpawnLike, YtdlpLocation } from '@core/media/ytdlp/ytdlp-locator'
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
import type { PluginStateStore } from '@core/plugin/state/plugin-state-store'
import type { BuiltinUpdater } from '@core/plugin/update/builtin-updater'
import type { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import type { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
import type { MotrixDatabase } from '@core/session/motrix-database'
import type { SessionManager } from '@core/session/session-manager'
import type { SettingsManager } from '@core/settings/settings-manager'
import type {
  TaskActionDeps,
  TaskTransitionRecordInput,
} from '@core/task/actions/shared'
import { authorizeBtDirectory } from '@core/task/bt-storage-service'
import type { CreateTaskDeps } from '@core/task/create-task-handler'
import type { FileCleanupService } from '@core/task/file-cleanup-service'
import type { FinalNamePicker } from '@core/task/final-name-picker'
import type { MediaMetaStore } from '@core/task/media-meta-store'
import type { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import type { TaskManager } from '@core/task/task-manager'
import type { TorrentMetaStore } from '@core/task/torrent-meta-store'
import { MagnetSelectionTimeout } from '@core/torrent/magnet-selection-timeout'
import type { MagnetTracker } from '@core/torrent/magnet-tracker'
import type { TorrentParser } from '@core/torrent/torrent-parser'
import type { TrackerManager } from '@core/tracker'
import { YtdlpDirectCoordinator } from '@core/ytdlp/ytdlp-direct-coordinator'
import { registerYtdlpRestartHandler } from '@core/ytdlp/ytdlp-direct-registry'
import {
  startYtdlpDownloads,
  type YtdlpDownloadDeps,
} from '@core/ytdlp/ytdlp-download'
import { searchYtdlp } from '@core/ytdlp/ytdlp-runner'
import { getYtdlpSearch } from '@core/ytdlp/ytdlp-session-store'
import { downloadSubtitles, withSubtitles } from '@core/ytdlp/ytdlp-subtitles'
import type { NatManager } from '@motrix/nat'
import nativeMessagingExtensions from '@shared/config/native-messaging-extensions.json'
import { INCOMPLETE_SUFFIX } from '@shared/constants/incomplete'
import { AppError, ErrorCode } from '@shared/errors'
import { EXTERNAL_URLS } from '@shared/external-urls'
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
  torrentBatchCreateOptionsSchema,
} from '@shared/schemas/add-task'
import { appImageNativeHostActionSchema } from '@shared/schemas/appimage-native-host'
import { closeCurrentWindowSchema } from '@shared/schemas/close-current-window'
import { filePickerOptionsSchema } from '@shared/schemas/file-picker'
import { REGISTRY_PLUGIN_ID_RE } from '@shared/schemas/registry'
import { rendererSubmissionSchema } from '@shared/schemas/renderer-submission'
import { showAddTaskWindowSchema } from '@shared/schemas/show-add-task-window'
import {
  ytdlpDownloadRequestSchema,
  ytdlpSearchRequestSchema,
} from '@shared/schemas/ytdlp'
import {
  CLI_INSTALL_PACKAGE_MANAGERS,
  type CliInstallRequest,
} from '@shared/types/cli-tool'
import { EngineState } from '@shared/types/engine'
import type { DownloadTask } from '@shared/types/task'
import type { TaskActivityRecorder } from '@shared/types/task-activity'
import type { TaskOccurrence } from '@shared/types/task-occurrence'
import { readYtdlpRestart } from '@shared/types/ytdlp-restart'
import {
  BrowserWindow,
  dialog,
  ipcMain,
  type OpenDialogOptions,
  type Rectangle,
  screen,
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
import { NatCommandHandlers } from './nat-commands'
import { applyNatPrivacyGate } from './nat-settings-gate'
import { registerTrustedIpcHandler } from './trusted-ipc'

const cliInstallRequestSchema = z
  .object({ packageManager: z.enum(CLI_INSTALL_PACKAGE_MANAGERS) })
  .strict()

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

const builtinUpdatePayloadSchema = z.object({
  pluginId: z.string().regex(REGISTRY_PLUGIN_ID_RE),
})
const builtinStagingPayloadSchema = z.object({
  stagingId: z.string().min(1),
})

export interface CommandContext {
  pageTransfers?: import('@core/media/page-transfers').PageTransfers
  mediaSelections?: import('@core/media/media-selection-queue').MediaSelectionQueue
  bindMediaCreate?: (
    fn: (req: TaskCreateRequest) => Promise<TaskCreateCommandResult>
  ) => void
  ytdlpInstaller: Pick<ManagedYtdlp, 'install' | 'cancel'>
  /** The yt-dlp binary and spawner the Yt-dlp tab searches with. */
  ytdlpSearchTool: {
    location: () => Promise<YtdlpLocation>
    spawn: SpawnLike
    ffmpegPath: () => Promise<string | null>
  }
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
  dnsFallback?: Pick<DnsFallbackConsumer, 'reset'>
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
  ytdlpResolveMedia: MediaResolver
  magnetTracker: MagnetTracker
  activityRecorder: TaskActivityRecorder
  persistTask: NonNullable<TaskActionDeps['persistTask']>
  persistTaskWithPluginMetadata?: NonNullable<
    CreateTaskDeps['persistTaskWithPluginMetadata']
  >
  persistTaskWithOccurrence?: (
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ) => Promise<void>
  occurrenceDispatcher?: Pick<OccurrenceDispatcher, 'dispatch'>
  recordTransition: (input: TaskTransitionRecordInput) => void | Promise<void>
  deleteParentTasks: NonNullable<TaskActionDeps['deleteParentTasks']>
  runTaskMutation: NonNullable<TaskActionDeps['runTaskMutation']>
  parentTaskCreated: (
    task: DownloadTask,
    persistParent: () => void | Promise<void>
  ) => Promise<void>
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

// Moves a window only as far as needed to fit inside the area.
function fitToWorkArea(next: Rectangle, area: Rectangle): Rectangle {
  const maxX = area.x + area.width - next.width
  const maxY = area.y + area.height - next.height
  return {
    ...next,
    x: Math.max(area.x, Math.min(next.x, maxX)),
    y: Math.max(area.y, Math.min(next.y, maxY)),
  }
}

export function buildCommandHandlers(ctx: CommandContext): CommandHandlerMap {
  const {
    cliToolService,
    sessionManager,
    settingsManager,
    protocolManager,
    windowManager,
    natManager,
    torrentParser,
    magnetTracker,
    taskManager,
    updateManager,
    contextStore,
    eventBus,
    motrixDatabase,
    pluginRegistry,
    pluginHost,
    pluginInstaller,
    pluginFetch,
    registryClient,
    hostVersion,
    builtinUpdater,
    userDataDir,
    bridgeManager,
    ytdlpResolveMedia,
  } = ctx

  const log = getLogger('commands')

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

  async function reactivateBuiltin(
    pluginId: string,
    wasActive: boolean
  ): Promise<boolean> {
    if (!wasActive) return false
    try {
      await pluginHost.activate(pluginId)
      return false
    } catch {
      return true
    }
  }

  const coreCommands = buildCoreCommandHandlers({
    ...ctx,
    log,
    taskPersistence: sessionManager,
    prepareSaveDir: canonicalizeSaveDir,
    authorizeBtDirectory,
    trackDirectoryHistoryWork: ctx.trackAsyncWork,
    bridgeControl: bridgeManager,
    setUpdateChannel: (channel) => updateManager.setChannel(channel),
    resolveMedia: async (url, cookieHeader, options) => {
      const resolve = bridgeManager.current?.resolveMedia ?? ytdlpResolveMedia
      const result = await resolve(url, cookieHeader, options)
      return (
        result ??
        mediaExtractionFailure(
          settingsManager.getMedia().ytdlpEnabled
            ? 'no-direct-stream'
            : 'disabled'
        )
      )
    },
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
    getMediaSegmentGids: (taskId: string) =>
      ctx.pageTransfers?.coordinator.getActiveSegmentGids(taskId) ??
      bridgeManager.current?.getMediaSegmentGids(taskId) ??
      [],
    cancelMedia: (id: string) =>
      ctx.pageTransfers?.coordinator.cancel(id) ??
      bridgeManager.current?.cancelMedia(id) ??
      Promise.resolve(),
    afterTaskCreated: async () => {
      try {
        await sessionManager.requestSave()
      } catch (err) {
        log.warn({ err }, 'post-create session save failed')
      }
    },
    mapCreateTaskError: (error) => {
      if (
        error instanceof AppError &&
        error.message === 'errors.task.create.mediaTaskProxyUnsupported'
      ) {
        return new AppError(
          error.code,
          i18n.t('errors.task.create.mediaTaskProxyUnsupported')
        )
      }
      return error
    },
    onGeneralSettingsSaved: (patch) => {
      if (
        patch.launchAtStartup !== undefined ||
        patch.showMainWindowAtLogin !== undefined
      ) {
        syncAutoLaunch(settingsManager.getApp().launchAtStartup)
      }
    },
    prepareSettingsUpdate: async (oldFull, partial) => {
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
      const partialObj = partial as Record<string, unknown> | null | undefined
      const natPartial = partialObj?.nat as
        | Record<string, unknown>
        | null
        | undefined
      return {
        ...partialObj,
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
    },
    applyHostSettingsEffects: async (oldFull, newFull, rawPartial) => {
      const partialObj = rawPartial as
        | { app?: { protocols?: { magnet?: unknown } } }
        | null
        | undefined
      const magnetPreferenceSubmitted =
        typeof partialObj?.app?.protocols?.magnet === 'boolean'

      if (oldFull.app.launchAtStartup !== newFull.app.launchAtStartup) {
        syncAutoLaunch(newFull.app.launchAtStartup)
      }

      let protocolAssociationApplied: boolean | undefined
      if (
        magnetPreferenceSubmitted ||
        oldFull.app.protocols.magnet !== newFull.app.protocols.magnet
      ) {
        const registration = protocolManager.register()
        if (registration?.magnetMatchesSetting !== null) {
          protocolAssociationApplied = registration?.magnetMatchesSetting
        }
        const appImageView = await reconcileAppImageIntegrationFromSettings({
          getMagnetEnabled: () => newFull.app.protocols.magnet,
        })
        if (
          appImageView.supported &&
          appImageView.decision === 'accepted' &&
          appImageView.owner === 'self'
        ) {
          protocolAssociationApplied = appImageView.status === 'healthy'
        }
      }

      return protocolAssociationApplied === undefined
        ? undefined
        : { protocolAssociationApplied }
    },
    resolveTaskIsPrivate: (task) => {
      const pair = motrixDatabase.getTask(task.id)
      return pair?.task.isPrivate ?? task.bt?.isPrivate ?? true
    },
    stagePluginInstall: async (payload) => {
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
        if (!entry.compatible) {
          throw new PluginEngineVersionTooOld(entry.engines.motrix, hostVersion)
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
      return pluginInstaller.stage(moextPath, toSourceInput(parsed), {
        expect,
        runtimeHost: pluginHost,
      })
    },
  })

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
  // For downloads that yt-dlp.exe runs itself. It must get the proxy or not run.
  const resolveYtdlpTools = async () => {
    const ffmpegPath = await ctx.ytdlpSearchTool.ffmpegPath()
    if (!ffmpegPath) {
      throw new AppError(
        ErrorCode.EngineFeatureUnavailable,
        i18n.t('settings.integration.media.ffmpegRequired')
      )
    }
    const found = await ctx.ytdlpSearchTool.location()
    const proxy = publicExtractorProxyOptions(settingsManager.getProxy())
    if (!found.available || !found.binaryPath || proxy.proxyUnsupportedReason) {
      throw new AppError(
        ErrorCode.EngineFeatureUnavailable,
        i18n.t('settings.integration.media.pipelineUnavailable')
      )
    }
    return { exe: found.binaryPath, ffmpegPath, proxy: proxy.proxy ?? '' }
  }
  const ytdlpDirect = new YtdlpDirectCoordinator({
    taskManager: ctx.taskManager,
    activityRecorder: ctx.activityRecorder,
    persistTask: ctx.persistTask,
    persistTaskWithOccurrence: ctx.persistTaskWithOccurrence,
    occurrenceDispatcher: ctx.occurrenceDispatcher,
    recordTransition: ctx.recordTransition,
    runTaskMutation: ctx.runTaskMutation,
    parentTaskCreated: ctx.parentTaskCreated,
    publishTaskUpdate: ctx.publishTaskUpdate,
    publishTaskUpdateNow: ctx.publishTaskUpdateNow,
    spawn: (command, args, options) =>
      ctx.ytdlpSearchTool.spawn(command, args, options),
    resolveTools: resolveYtdlpTools,
  })
  process.once('exit', () => ytdlpDirect.stopAll())
  const buildYtdlpDownloadDeps = (saveDir: string): YtdlpDownloadDeps => ({
    saveDir,
    proxySet: Boolean(
      publicExtractorProxyOptions(settingsManager.getProxy()).proxy
    ),
    pickName: (dir, desired) => ctx.finalNamePicker.pick(dir, desired),
    dispatch: async (adapted) => {
      const mux = bridgeManager.current?.muxPipeline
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
    dispatchAudio: async (job) => {
      const mux = bridgeManager.current?.muxPipeline
      if (!mux) {
        throw new AppError(
          ErrorCode.EngineFeatureUnavailable,
          i18n.t('settings.integration.media.pipelineUnavailable')
        )
      }
      try {
        return await mux.dispatchAudioOnly(job)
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
    dispatchHls: async (job) => {
      const mux = bridgeManager.current?.muxPipeline
      if (!mux) {
        throw new AppError(
          ErrorCode.EngineFeatureUnavailable,
          i18n.t('settings.integration.media.pipelineUnavailable')
        )
      }
      return await mux.dispatchHlsPlaylists(job)
    },
    dispatchDirect: async (job) =>
      ytdlpDirect.start({ ...job, ...(await resolveYtdlpTools()) }),
  })

  // Resume of an engine yt-dlp download that closing the app stopped: search
  // the page again, start a new task on the saved pieces, then remove the old
  // one. If the new one does not start, the old task stays.
  const restarting = new Set<string>()
  registerYtdlpRestartHandler(async (taskId) => {
    const task = ctx.taskManager.getById(taskId)
    const info = task ? readYtdlpRestart(task) : null
    if (!task || !info) return false
    // A second click must not start two downloads on the same pieces.
    if (restarting.has(taskId)) return true
    restarting.add(taskId)
    try {
      const tools = await resolveYtdlpTools()
      const found = await searchYtdlp(
        tools.exe,
        info.pageUrl,
        tools.proxy,
        ctx.ytdlpSearchTool.spawn
      )
      if (!found.ok) {
        const why =
          'message' in found && found.message ? found.message : found.reason
        throw new Error(
          `Could not search the page again (${why}). Try Resume later.`
        )
      }
      const search = getYtdlpSearch(found.searchId)
      if (!search) return false
      const list = info.rowId.startsWith('a-')
        ? (search.audio ?? [])
        : info.mode === 'webm'
          ? search.webm
          : search.mp4
      if (!list.some((c) => c.row.id === info.rowId)) {
        throw new Error(
          'This quality is no longer available. Remove the task and download again.'
        )
      }
      const saveDir = await canonicalizeSaveDir(task.saveDir)
      await ctx.supervisor.waitUntilReady()
      await ctx.waitForTasksReady?.()
      // The old task holds its file name with a ".motrix" file. Free it, so
      // the new task gets the same name.
      if (task.diskPath.endsWith(INCOMPLETE_SUFFIX)) {
        await rm(task.diskPath, { force: true })
      }
      const result = await startYtdlpDownloads(
        search,
        info.mode,
        [info.rowId],
        {
          ...buildYtdlpDownloadDeps(saveDir),
          ...(info.tmpDirName ? { resumeTmpDirName: info.tmpDirName } : {}),
        }
      )
      if (result.started === 0) {
        throw result.firstError ?? new Error('The download did not start.')
      }
      // The new task now uses the old name and pieces: remove only the old row.
      await coreCommands.removeTaskWith(
        taskId,
        { deleteWithFiles: false },
        {
          cancelMedia: () => Promise.resolve(),
          // A bus nobody listens to: no "file left behind" message.
          eventBus: new EventBus(),
        }
      )
      return true
    } finally {
      restarting.delete(taskId)
    }
  })

  const saveDirPickersInFlight = new WeakSet<WebContents>()

  return {
    ...(ctx.operationService
      ? desktopOperationHandlers(ctx.operationService)
      : {}),
    ...coreCommands.handlers,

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

    [Commands.YtdlpSearch]: async (payload: unknown) => {
      const { url } = ytdlpSearchRequestSchema.parse(payload)
      const media = settingsManager.getMedia()
      if (!media.ytdlpEnabled) return { ok: false, reason: 'failed' }
      const found = await ctx.ytdlpSearchTool.location()
      if (!found.available || !found.binaryPath)
        return {
          ok: false,
          reason: media.ytdlpBinaryPath.trim() ? 'not-found' : 'no-path',
        }
      const proxy = publicExtractorProxyOptions(settingsManager.getProxy())
      if (proxy.proxyUnsupportedReason) return { ok: false, reason: 'proxy' }
      return searchYtdlp(
        found.binaryPath,
        url,
        proxy.proxy,
        ctx.ytdlpSearchTool.spawn
      )
    },

    [Commands.YtdlpDownload]: async (payload: unknown) => {
      const req = ytdlpDownloadRequestSchema.parse(payload)
      const search = getYtdlpSearch(req.searchId)
      if (!search) return { ok: false, reason: 'expired' }
      await ctx.supervisor.waitUntilReady()
      await ctx.waitForTasksReady?.()
      const saveDir = await canonicalizeSaveDir(
        req.saveDir || settingsManager.getApp().defaultSaveDir
      )
      let deps = buildYtdlpDownloadDeps(saveDir)
      // Only tracks from this search count. Unknown keys are dropped.
      const wanted = new Set(req.subtitles ?? [])
      const tracks = (search.subtitles ?? []).filter((t) => wanted.has(t.key))
      if (tracks.length > 0 && search.url) {
        const found = await ctx.ytdlpSearchTool.location()
        const proxy = publicExtractorProxyOptions(settingsManager.getProxy())
        const exe = found.available ? found.binaryPath : null
        if (exe && !proxy.proxyUnsupportedReason) {
          const job = {
            exe,
            pageUrl: search.url,
            saveDir,
            tracks,
            proxy: proxy.proxy ?? '',
          }
          deps = withSubtitles(deps, (finalName) => {
            void downloadSubtitles(
              { ...job, finalName },
              ctx.ytdlpSearchTool.spawn
            )
          })
        }
      }
      const result = await startYtdlpDownloads(
        search,
        req.mode,
        req.rowIds,
        deps
      )
      // Nothing started: show the real reason (for example "ffmpeg required").
      if (result.started === 0 && result.firstError) throw result.firstError
      return {
        ok: true,
        started: result.started,
        failed: result.failed,
        firstTaskId: result.firstTaskId,
      }
    },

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

    [Commands.ParseTorrent]: async ({ base64 }: { base64: string }) =>
      torrentParser.parse(base64),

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

    [Commands.ReopenMagnetFileSelection]: async (taskId: string) => {
      await magnetTracker.reopenFileSelection(taskId)
      return { ok: true }
    },

    ...torrentCreatorHandlers(
      (sender) =>
        windowManager.getWindowIdBySender(sender) === 'create-torrent',
      coreCommands.directoryHistory.wrap(async (request) => {
        await coreCommands.activatePluginsForTask('bt', '')
        return coreCommands.createAndPersist(request)
      }),
      () => ctx.rendererRecovery?.supervisor.enterModal()
    ),

    [Commands.OpenSettingsDirectory]: async (payload: unknown) => {
      z.undefined().parse(payload)
      shell.showItemInFolder(settingsManager.getFilePath())
      return true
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
          await coreCommands.activatePluginsForTask('bt', '')
          const result = await coreCommands.createAndPersist({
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

      if (succeeded > 0) coreCommands.directoryHistory.record(options.saveDir)

      return {
        total: torrents.length,
        succeeded,
        failed,
        firstTaskId,
      }
    },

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
          eventBus.emit(Events.NavigateTo, options.navigateMainTo)
        }
      }
      return { ok: true }
    },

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

    [Commands.ResizeWindow]: async (
      sender: WebContents,
      params: { width: number; height: number }
    ) => {
      const win = BrowserWindow.fromWebContents(sender)
      if (win && !win.isDestroyed()) {
        const [currentWidth, currentHeight] = win.getSize()
        if (currentWidth !== params.width || currentHeight !== params.height) {
          if (windowManager.getWindowIdBySender(sender) === 'add-task') {
            // New Task: move only if the new size would not fit on screen.
            const bounds = win.getBounds()
            const { workArea } = screen.getDisplayMatching(bounds)
            const next = {
              ...bounds,
              width: params.width,
              height: params.height,
            }
            win.setBounds(fitToWorkArea(next, workArea), true)
          } else {
            // Electron #42258: setSize cannot shrink non-resizable windows on
            // Windows and Linux. Partial bounds preserve the window position.
            win.setBounds({ width: params.width, height: params.height }, true)
          }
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

    [Commands.UpdateMenuContext]: async (sender: WebContents, raw: unknown) => {
      if (windowManager.getWindowIdBySender(sender) !== 'main') {
        throw new Error('Blocked menu-context update from a non-main window')
      }
      const patch = MenuContextPatchSchema.parse(raw)
      contextStore.merge(patch)
      return { ok: true }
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
