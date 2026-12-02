import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TaskActivityService, TaskActivityStore } from '@core/activity'
import {
  acquireBridgeDataDirLock,
  type BridgeDataDirLockHandle,
  type BridgeDataDirLockRecoveryAuthority,
} from '@core/bridge/bridge-data-dir-lock'
import { createExtensionIdentityResolver } from '@core/bridge/extension-identity-resolver'
import { FileRegistryStoreAdapter } from '@core/bridge/registry-store-adapter'
import { TrustedExtensionRegistry } from '@core/bridge/trusted-extension-registry'
import { BridgeReceiver } from '@core/bridge-receiver/bridge-receiver'
import { createDownloadDirectories } from '@core/bridge-receiver/download-directories'
import { Aria2Adapter } from '@core/engine/aria2/aria2-adapter'
import { Aria2ConfigBuilder } from '@core/engine/aria2/aria2-config-builder'
import { Aria2ProcessManager } from '@core/engine/aria2/aria2-process-manager'
import { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import { Aria2TrustStore } from '@core/engine/aria2/aria2-trust-store'
import { CompletedTaskStartupGuard } from '@core/engine/aria2/completed-task-startup-guard'
import { createDnsFallbackConsumer } from '@core/engine/aria2/dns-fallback'
import { JsonRpcProtocol } from '@core/engine/aria2/json-rpc-protocol'
import {
  PollingScheduler,
  type PollingTaskUpdateSource,
} from '@core/engine/aria2/polling-scheduler'
import { TASK_STATUS_FIELDS } from '@core/engine/aria2/task-status-fields'
import { translateRawToTask } from '@core/engine/aria2/translate'
import type { Aria2TaskStatus } from '@core/engine/aria2/types'
import { WebSocketTransport } from '@core/engine/aria2/web-socket-transport'
import {
  ENGINE_READY_TIMEOUT_MS,
  EngineSupervisor,
} from '@core/engine/engine-supervisor'
import { EventBus } from '@core/events/event-bus'
import { pathExists } from '@core/fs/path-exists'
import { GeoIPManager } from '@core/geoip/geo-ip-manager'
import { LocaleCoordinator } from '@core/i18n/locale-coordinator'
import {
  AsyncWorkTracker,
  createTaskInspectorActivityQuery,
  type RuntimeTransitionInput,
  TaskInspectorActivityRuntime,
  TaskInspectorActivityStore,
  taskInspectorActivityEnvironment,
} from '@core/inspector-activity'
import {
  getLegacyQuarantinedGids,
  hasLegacyImport,
} from '@core/legacy-import/legacy-task-policy'
import { newTaskId } from '@core/lib/ids'
import { getLogger, initLogger } from '@core/logger'
import { MediaSelectionQueue } from '@core/media/media-selection-queue'
import { MediaSelectionRecords } from '@core/media/media-selection-records'
import { makeResolveMedia } from '@core/media/page-resolver'
import { createPageTransfers } from '@core/media/page-transfers'
import { createShellYtdlpResolver } from '@core/media/ytdlp/host-resolver'
import { registerEngineCompatibilitySubscriber } from '@core/notifications/engine-compatibility-subscriber'
import { registerEngineFailureSubscriber } from '@core/notifications/engine-failure-subscriber'
import { NotificationCenter } from '@core/notifications/notification-center'
import { createNotificationOccurrenceConsumer } from '@core/notifications/occurrence-consumer'
import { projectActiveToLegacy } from '@core/plugin/capabilities/ffmpeg-detect'
import { wireCommandSystem } from '@core/plugin/commands/wire'
import { pluginSecretFields } from '@core/plugin/configuration-schema'
import { resolveFinalizeSidecarPath } from '@core/plugin/finalize/sidecar-path'
import { GrantsManager } from '@core/plugin/grants/grants-manager'
import { ActivationDispatcher } from '@core/plugin/host/activation-dispatcher'
import {
  PluginHost,
  parsePluginIdleDisposeMs,
} from '@core/plugin/host/plugin-host'
import { PluginInstaller } from '@core/plugin/install/plugin-installer'
import { PluginHttpClient } from '@core/plugin/network/plugin-http-client'
import { PluginRegistry } from '@core/plugin/plugin-registry'
import { RegistryClient } from '@core/plugin/registry/registry-client'
import { makePluginMediaPreview } from '@core/plugin/resolve-to-hls'
import type { PluginHookRuntime } from '@core/plugin/runtime/plugin-hook-runtime'
import { createPluginRuntime } from '@core/plugin/runtime/runtime-factory'
import { PluginRuntimeStartupCoordinator } from '@core/plugin/runtime/startup-coordinator'
import { PluginSecurityService } from '@core/plugin/security/security-service'
import { PluginStateStore } from '@core/plugin/state/plugin-state-store'
import { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import { ProxyBridgeManager } from '@core/proxy/proxy-bridge-manager'
import { MotrixDatabase } from '@core/session/motrix-database'
import { SessionManager } from '@core/session/session-manager'
import { SettingsManager } from '@core/settings/settings-manager'
import { SpeedLimitController } from '@core/speed-limit/speed-limit-controller'
import {
  SpeedHistoryStore,
  StatsAggregator,
  TaskSpeedHistoryStore,
  TransferStatsRuntime,
} from '@core/stats'
import {
  pauseTask as pauseTaskAction,
  reAddTask as reAddTaskAction,
  resumeTask as resumeTaskAction,
} from '@core/task/actions'
import {
  type FinalizeArtifactCommitRequest,
  finalizeTask,
} from '@core/task/actions/finalize-task'
import { removeTask } from '@core/task/actions/remove-task'
import { commitPolledTerminalTransition } from '@core/task/actions/shared'
import { CompletedEngineTaskCleanup } from '@core/task/completed-engine-task-cleanup'
import { handleCreateTask } from '@core/task/create-task-handler'
import { DirectResourceValidatorService } from '@core/task/direct-resource-validator'
import { FileCleanupServiceImpl } from '@core/task/file-cleanup-service'
import { FinalNamePickerImpl } from '@core/task/final-name-picker'
import { MediaMetaStoreImpl } from '@core/task/media-meta-store'
import {
  hasEngineTaskDelta,
  mergeEngineTask,
} from '@core/task/merge-engine-task'
import { createFailureLogConsumer } from '@core/task/occurrences/log-consumer'
import { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import { shouldSkipEngineCompletionFinalize } from '@core/task/should-skip-engine-completion-finalize'
import { slimTasksForBroadcast } from '@core/task/slim-task-for-broadcast'
import { TaskManager } from '@core/task/task-manager'
import {
  defaultRecoveryFs,
  TaskRecoveryServiceImpl,
} from '@core/task/task-recovery-service'
import { taskRowToDownloadTask } from '@core/task/task-row-to-download-task'
import { TaskUpdatePublisher } from '@core/task/task-update-publisher'
import { TorrentMetaStoreImpl } from '@core/task/torrent-meta-store'
import { reconcileFollowedMagnetTasks } from '@core/torrent/magnet-follow-reconciler'
import { MagnetSelectionTimeout } from '@core/torrent/magnet-selection-timeout'
import { MagnetTracker } from '@core/torrent/magnet-tracker'
import { shouldSkipForPendingMagnetMetadata } from '@core/torrent/metadata-task-filter'
import { TorrentParser } from '@core/torrent/torrent-parser'
import {
  TrackerManager,
  TrackerProber,
  TrackerStore,
  TrackerSyncer,
} from '@core/tracker'
import { TaskTrackerRepository } from '@core/tracker/task-tracker-repository'
import { resolveSupportedLocale } from '@shared/constants/locales'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import type { TaskCreateCommandResult } from '@shared/schemas/add-task'
import { synologyFileStationUrl } from '@shared/schemas/nas-files'
import { REGISTRY_CACHE_FILENAME } from '@shared/schemas/registry'
import { EngineState } from '@shared/types/engine'
import { getHiddenNotificationKinds } from '@shared/types/notification'
import type { AppSettings } from '@shared/types/settings'
import type { DownloadTask } from '@shared/types/task'
import { TaskType } from '@shared/types/task'
import pino from 'pino'
import packageJson from '../../package.json' with { type: 'json' }
import { ServerUpdateService } from './app-update-service'
import {
  bootstrapBridgeForServer,
  type ServerBridgeRuntime,
} from './bridge/bootstrap'
import {
  ServerBridgeManager,
  type ServerBridgeRuntimeFactory,
} from './bridge/manager'
import { diagnoseMdxpPublicUrl } from './bridge/public-url-diagnostic'
import { parseRemoteExtensionConfig } from './bridge/remote-extension-config'
import { logRemoteExtensionPairingReady } from './bridge/remote-extension-startup-log'
import {
  establishLinuxServerProcessOwnershipAuthority,
  establishServerProcessOwnershipAuthority,
  ServerProcessOwnershipError,
} from './bridge/server-process-ownership-authority'
import {
  createServerDownloadPathPolicy,
  resolveServerDefaultSaveDir,
} from './download-path-policy'
import {
  parseServerBoolean,
  parseServerPort,
  parseTorrentBodyLimit,
} from './environment'
import { createApp } from './http/app'
import { buildServerCommandHandlers } from './ipc/commands'
import { buildServerQueryHandlers } from './ipc/queries'
import { createServerMediaRuntime } from './media-runtime'
import { persistOperatorToken, provisionOperatorToken } from './operator-token'
import { FnosAccountAuthority } from './platform/fnos/accounts'
import { FnosFiles } from './platform/fnos/files'
import { registerFnosRoutes } from './platform/fnos/routes'
import { fnosRuntime, listenFnos } from './platform/fnos/runtime'
import { listenNasClientGateway } from './platform/nas/client-gateway'
import { NasFileRemover } from './platform/nas/file-remover'
import { registerNasFileRoutes } from './platform/nas/file-routes'
import {
  currentNasUser,
  nasIdentitySchema,
  runAsNasUser,
} from './platform/nas/identity'
import { NasRecoveryAccess } from './platform/nas/recovery-access'
import { NasTaskAccess } from './platform/nas/task-access'
import { createNodePlatformServices } from './platform/services'
import { SynologyAccounts } from './platform/synology/accounts'
import { probeDsmApi } from './platform/synology/api'
import { SynologyFiles } from './platform/synology/files'
import { synologyGateway } from './platform/synology/identity'
import {
  dsmDefaultSaveDir,
  dsmGatewayGroupId,
  listenSynology,
  synologyRuntime,
} from './platform/synology/runtime'
import { synologySettingsHandlers } from './platform/synology/settings'
import { SynologyTaskFiles } from './platform/synology/task-files'
import { createServerCapabilityHost } from './plugin/capability-host'
import {
  createServerCommunityPluginPolicy,
  parseAllowUnmanagedPlugins,
} from './plugin/community-policy'
import { startDevWatcher } from './plugin/dev-watcher'
import { makeServerFfmpegDetect } from './plugin/ffmpeg-detect-server'
import { ServerPluginInstallService } from './plugin/install-service'
import { resolveServerPluginsDir } from './plugin/plugins-dir'
import { serverBootstrapInstall } from './plugin/server-bootstrap-installer'
import { PluginUploadStore } from './plugin/upload-store'
import { createServerProxyApplier } from './proxy/wiring'
import { registerServerDiagnosticsRoute } from './routes/diagnostics'
import { registerPluginUploadRoute } from './routes/plugin-uploads'
import { registerTasksBulkRoutes } from './routes/tasks-bulk'
import { prepareServerRuntimeDirectories } from './runtime-directories'
import { serverHealthSnapshot } from './runtime-health'
import { ServerDirectoryService } from './server-directory-service'
import {
  createServerExitCoordinator,
  createServerShutdown,
  registerServerExitSignals,
  runServerStartup,
  type ServerShutdownActions,
} from './shutdown'
import { startServerEngine } from './start-engine'
import { createServerPersistTask } from './task-persistence'

let requestActiveServerExit: ((code: number) => Promise<void>) | null = null

async function main() {
  const fnos = fnosRuntime()
  const synology = synologyRuntime()
  const nas = fnos ?? synology
  const dsmAccounts = synology ? new SynologyAccounts() : undefined
  // ─── Logger ───────────────────────────────────────────────────
  initLogger(pino({ level: process.env.LOG_LEVEL ?? 'info' }))
  const log = getLogger('server')
  const dsmAuthority = synology ? await probeDsmApi() : undefined
  const torrentBodyLimitBytes = parseTorrentBodyLimit(
    process.env.MOTRIX_TORRENT_BODY_LIMIT_MIB
  )

  // ─── Platform ─────────────────────────────────────────────────
  const platform = createNodePlatformServices()
  const appVersion = process.env.MOTRIX_APP_VERSION ?? packageJson.version
  const runtimeDirectories = await prepareServerRuntimeDirectories({
    dataDir: platform.userDataDir,
    tempDirValue: process.env.MOTRIX_TEMP_DIR,
  })
  process.env.TMPDIR = runtimeDirectories.tempDir
  log.info(
    { platform, tempDir: runtimeDirectories.tempDir },
    'runtime directories ready'
  )

  // The cleanup coordinator exists before the first fallible acquisition.
  // Each resource replaces its no-op slot immediately when ownership is
  // obtained, so any later startup failure (or signal during startup) uses the
  // same idempotent teardown path.
  const shellAsyncWork = new AsyncWorkTracker()
  const pollingNotificationUnsubscribers: Array<() => void> = []
  let acceptingTransferStats = true
  const shutdownActions: ServerShutdownActions = {
    gateShellWork: () => {
      log.info('shutting down')
      acceptingTransferStats = false
      return shellAsyncWork.stopAndDrain()
    },
    stopPolling: () => {},
    closeIngress: () => {},
    closeBridge: () => {},
    unsubscribeProducers: () => {},
    drainDevWatcher: () => {},
    drainPluginHost: () => {},
    drainMagnet: () => {},
    stopGeoIP: () => {},
    drainSession: () => {},
    disposeActivity: () => {},
    disposeTransferStats: () => {},
    disposeTracker: () => {},
    stopSpeedLimit: () => {},
    stopEngine: () => {},
    closeDatabase: () => {},
  }
  const shutdown = createServerShutdown(shutdownActions, (err, label) => {
    log.warn({ err, label }, 'shutdown step failed')
  })
  let startupExitCode = 0
  const requestExit = createServerExitCoordinator(shutdown, (code) => {
    process.exit(Math.max(code, startupExitCode))
  })
  requestActiveServerExit = requestExit
  registerServerExitSignals(requestExit)

  const runShellAsyncWork = (
    label: string,
    operation: () => Promise<void>
  ): void => {
    if (!shellAsyncWork.isAccepting()) return
    void shellAsyncWork
      .run(async () => {
        if (!shellAsyncWork.isAccepting()) return
        await operation()
      })
      .catch((err) => {
        if (
          !shellAsyncWork.isAccepting() &&
          err instanceof Error &&
          err.message === 'AsyncWorkTracker is stopped'
        ) {
          return
        }
        log.warn({ err, label }, 'detached shell work failed')
      })
  }

  // ─── Core Services ────────────────────────────────────────────
  const eventBus = new EventBus({
    onListenerError: (channel, err) =>
      log.warn({ err, channel }, 'event listener threw'),
  })
  const serverDir = path.dirname(fileURLToPath(import.meta.url))
  const rendererDir =
    process.env.MOTRIX_RENDERER_DIR ??
    path.resolve(serverDir, '..', 'renderer-web')
  const nasSettings =
    synology && dsmAccounts
      ? await synologySettingsHandlers(synology.variable, dsmAccounts)
      : undefined
  if (synology && dsmAccounts && nasSettings) {
    const unavailable = nasSettings.unavailableRoots
    if (unavailable.length) {
      // Keep the task database, finalize journals and engine session untouched
      // until every grant can be checked. A fresh start applies any repairs.
      const recoveryApp = await createApp({
        basePath: process.env.MOTRIX_WEB_BASE_PATH,
        rendererDir,
        eventBus,
        nasGateway: {
          ...synologyGateway(synology.socketPath, dsmAccounts),
          capabilities: {
            settings: true,
            fileActions: false,
            torrentPicker: false,
            clientGateway: false,
          },
          unavailableDownloadRoots: unavailable,
        },
        clientPairing: { cli: false, extension: false },
        commandHandlers: nasSettings.commandHandlers,
        queryHandlers: nasSettings.queryHandlers,
        healthCheck: () => ({
          ok: shellAsyncWork.isAccepting(),
          status: 'storage-recovery',
          engine: { state: EngineState.Stopped },
        }),
      })
      shutdownActions.closeIngress = () => recoveryApp.close()
      if (!shellAsyncWork.isAccepting()) {
        await recoveryApp.close()
        return
      }
      await listenSynology(recoveryApp, synology.socketPath)
      if (!shellAsyncWork.isAccepting()) {
        await recoveryApp.close()
        return
      }
      log.warn(
        { count: unavailable.length },
        'DSM download folders unavailable; settings are available'
      )
      return
    }
  }
  const taskManager = new TaskManager()
  // Coalesces the per-commit TaskUpdated fan-out (see
  // docs/superpowers/specs/2026-08-07-task-updated-emit-coalescing-design.md).
  // Phase 1: only commitTaskUpdate routes through it, via the optional
  // publishTaskUpdate/publishTaskUpdateNow deps handed to task actions below.
  // Same slim projection as the desktop shell (option E).
  const taskUpdatePublisher = new TaskUpdatePublisher({
    taskManager: { getAll: () => slimTasksForBroadcast(taskManager.getAll()) },
    eventBus,
  })
  const publishTaskUpdate = () => taskUpdatePublisher.publish()
  const publishTaskUpdateNow = () => taskUpdatePublisher.publishNow()
  shutdownActions.flushTaskUpdates = () => taskUpdatePublisher.flush()
  const statsAggregator = new StatsAggregator()
  const speedHistoryStore = new SpeedHistoryStore()
  const taskSpeedHistoryStore = new TaskSpeedHistoryStore()

  eventBus.on(Events.TaskUpdated, (...args) => {
    const tasks = args[0]
    if (Array.isArray(tasks)) {
      taskSpeedHistoryStore.append(tasks as readonly DownloadTask[])
    }
  })

  // speedLimitController is assigned below, after supervisor is available.
  // The closure captures the variable by reference so changes after assignment
  // are visible here.
  let speedLimitController: SpeedLimitController | undefined
  let geoipManager: GeoIPManager | null = null

  const configuredDefaultSaveDir = resolveServerDefaultSaveDir(
    process.env,
    path.join(os.homedir(), 'Downloads')
  )
  const settingsManager = new SettingsManager(
    path.join(platform.userDataDir, 'settings.json'),
    {
      defaultSaveDir: configuredDefaultSaveDir,
      onChange: (old, updated) => {
        eventBus.emit(Events.SettingsChanged, { old, updated })
        if (
          old.media.ytdlpEnabled !== updated.media.ytdlpEnabled ||
          old.media.ytdlpBinaryPath !== updated.media.ytdlpBinaryPath ||
          old.media.selectBeforeDownload !== updated.media.selectBeforeDownload
        ) {
          eventBus.emit(Events.MediaToolsChanged)
        }
        if (
          old.app.notifyInAppOnComplete !== updated.app.notifyInAppOnComplete ||
          old.app.notifyInAppOnError !== updated.app.notifyInAppOnError ||
          old.app.notificationBadgeStyle !== updated.app.notificationBadgeStyle
        ) {
          eventBus.emit(Events.NotificationsChanged)
        }
        if (old.app.downloadsOpeningView !== updated.app.downloadsOpeningView) {
          eventBus.emit(Events.DownloadsOpeningViewChanged)
        }
        if (old.app.keepStatsBarVisible !== updated.app.keepStatsBarVisible) {
          eventBus.emit(Events.StatsBarVisibilityChanged, {
            keepStatsBarVisible: updated.app.keepStatsBarVisible,
          })
        }
        if (old.app.sidebarColor !== updated.app.sidebarColor) {
          eventBus.emit(Events.SidebarColorChanged, {
            sidebarColor: updated.app.sidebarColor,
          })
        }
        if (old.app.liquidGlassEffect !== updated.app.liquidGlassEffect) {
          eventBus.emit(Events.LiquidGlassChanged, {
            liquidGlassEffect: updated.app.liquidGlassEffect,
          })
        }
        if (old.app.byteUnitSystem !== updated.app.byteUnitSystem) {
          eventBus.emit(Events.ByteUnitSystemChanged, {
            byteUnitSystem: updated.app.byteUnitSystem,
          })
        }
        if (
          JSON.stringify(old.app.directoryPreferences) !==
          JSON.stringify(updated.app.directoryPreferences)
        ) {
          eventBus.emit(
            Events.DirectoryPreferencesChanged,
            structuredClone(updated.app.directoryPreferences)
          )
        }
        if (old.app.reduceMotion !== updated.app.reduceMotion) {
          eventBus.emit(Events.ReducedMotionChanged, {
            reduceMotion: updated.app.reduceMotion,
          })
        }
        if (
          speedLimitController &&
          JSON.stringify(old.speedLimit) !== JSON.stringify(updated.speedLimit)
        ) {
          void speedLimitController.recompute()
        }
        const activeGeoipManager = geoipManager
        if (
          activeGeoipManager &&
          (old.geoip.enabled !== updated.geoip.enabled ||
            old.geoip.source !== updated.geoip.source)
        ) {
          runShellAsyncWork('geoip settings update', () =>
            activeGeoipManager.onSettingsChanged(old.geoip, updated.geoip)
          )
        }
      },
    }
  )
  await settingsManager.load()
  const pluginHttpClient = new PluginHttpClient(() =>
    settingsManager.getProxy()
  )
  shutdownActions.closePluginNetwork = () => pluginHttpClient.close()
  if (!shellAsyncWork.isAccepting()) return
  const activeGeoipManager = new GeoIPManager({
    settingsManager,
    eventBus,
    dbPath: path.join(
      runtimeDirectories.dataDir,
      'geoip',
      'GeoLite2-Country.mmdb'
    ),
  })
  geoipManager = activeGeoipManager
  shutdownActions.stopGeoIP = () => activeGeoipManager.stop()
  const hasDefaultSaveDirOverride =
    !nas && Boolean(process.env.MOTRIX_DEFAULT_SAVE_DIR?.trim())
  const effectiveDefaultSaveDir = hasDefaultSaveDirOverride
    ? configuredDefaultSaveDir
    : synology
      ? dsmDefaultSaveDir(
          settingsManager.getApp().defaultSaveDir,
          configuredDefaultSaveDir,
          process.env.MOTRIX_ALLOWED_SAVE_DIRS
        )
      : settingsManager.getApp().defaultSaveDir
  const nasFiles =
    synology && dsmAccounts
      ? new SynologyFiles(synology.configFile, dsmAccounts)
      : fnos
        ? new FnosFiles(process.env, process.env.MOTRIX_FNOS_API_SOCKET)
        : undefined
  const downloadPathPolicy = nasFiles
    ? await nasFiles.policy(effectiveDefaultSaveDir)
    : await createServerDownloadPathPolicy({
        defaultSaveDir: effectiveDefaultSaveDir,
        allowedSaveDirsValue: process.env.MOTRIX_ALLOWED_SAVE_DIRS,
      })
  if (
    (hasDefaultSaveDirOverride || synology) &&
    settingsManager.getApp().defaultSaveDir !== effectiveDefaultSaveDir
  ) {
    await settingsManager.update({
      app: { defaultSaveDir: effectiveDefaultSaveDir },
    })
  }
  log.info(
    {
      defaultSaveDir: settingsManager.getApp().defaultSaveDir,
      allowedSaveDirs: downloadPathPolicy.allowedSaveDirs,
    },
    'download path contract ready'
  )
  if (!shellAsyncWork.isAccepting()) return
  const resolveServerLocale = (settingsLanguage: string) =>
    resolveSupportedLocale(
      settingsLanguage,
      process.env.MOTRIX_HOST_LANGUAGE,
      process.env.LANG
    )
  let hostLanguage = resolveServerLocale(settingsManager.getApp().language)
  let pluginLocaleTargets: {
    registry: PluginRegistry
    capabilityHost: { setLocale(locale: typeof hostLanguage): void }
  } | null = null
  const localeCoordinator = new LocaleCoordinator({
    initialLocale: hostLanguage,
    onAppliedLocale: (locale) => {
      hostLanguage = locale
    },
    applyLocale: async (locale, isCurrent) => {
      const targets = pluginLocaleTargets
      if (targets) {
        await targets.registry.setHostLanguageTransaction(locale, {
          commitHostLocale: () => {
            targets.capabilityHost.setLocale(locale)
          },
          rollbackHostLocale: (previousLanguage) => {
            targets.capabilityHost.setLocale(previousLanguage)
          },
          shouldCommit: isCurrent,
        })
      }
    },
    emitLocaleChanged: (language) => {
      eventBus.emit(Events.LocaleChanged, { language })
    },
  })
  const enqueueLocaleUpdate = (settingsLanguage: string) =>
    localeCoordinator.update(resolveServerLocale(settingsLanguage), true)
  eventBus.on(Events.SettingsChanged, (payload: unknown) => {
    const { old, updated } = payload as {
      old: AppSettings
      updated: AppSettings
    }
    if (old.app.language === updated.app.language) return
    runShellAsyncWork('locale update', () =>
      enqueueLocaleUpdate(updated.app.language)
    )
  })

  // ─── aria2 Infrastructure ─────────────────────────────────────
  const transport = new WebSocketTransport()
  const protocol = new JsonRpcProtocol(transport, {
    maxRequestBytes: torrentBodyLimitBytes,
  })
  const processManager = new Aria2ProcessManager({
    ownershipFilePath: path.join(platform.userDataDir, 'aria2-owner.json'),
  })
  const configBuilder = new Aria2ConfigBuilder(
    path.join(platform.extraResourceDir, 'aria2.conf'),
    platform.userDataDir,
    {
      supervisorPid: process.pid,
      rpcListenAll: parseServerBoolean(
        process.env.MOTRIX_ARIA2_RPC_LISTEN_ALL,
        'MOTRIX_ARIA2_RPC_LISTEN_ALL'
      ),
      rpcMaxRequestSizeBytes: torrentBodyLimitBytes,
    }
  )
  const trustStore = new Aria2TrustStore(platform.userDataDir)

  // ─── Database ─────────────────────────────────────────────────
  const db = new MotrixDatabase(path.join(platform.userDataDir, 'motrix.db'))
  shutdownActions.closeDatabase = () => db.close()
  db.init()
  const dsmTaskFiles = synology
    ? new SynologyTaskFiles(db, downloadPathPolicy)
    : undefined
  await dsmTaskFiles?.initialize()
  const nasTaskAccess = nasFiles
    ? new NasTaskAccess(nasFiles, downloadPathPolicy, dsmTaskFiles)
    : undefined

  // Delivers durably-persisted terminal/diagnosis occurrences to in-process
  // consumers (timeline, failure log); see the "occurrence consumer
  // registration" marker below, which runs before session restore, startup
  // recovery, and drainAtStartup().
  const occurrenceDispatcher = new OccurrenceDispatcher({
    listUndispatched: () => db.listUndispatchedOccurrences(),
    markDispatched: (occurrenceId) => db.markOccurrenceDispatched(occurrenceId),
    log,
  })
  const taskActivityService = new TaskActivityService(
    new TaskActivityStore(db.database),
    eventBus,
    {
      onError: (err, context) => {
        log.warn({ err, ...context }, 'task activity persistence failed')
      },
    }
  )
  const activityEnvironment = taskInspectorActivityEnvironment(process.env)
  const taskInspectorActivityRuntime = new TaskInspectorActivityRuntime(
    new TaskInspectorActivityStore(db.database),
    eventBus,
    {
      ...activityEnvironment.runtime,
      onError: (err, context) => {
        log.warn(
          { err, ...context },
          'task inspector activity persistence failed'
        )
      },
    }
  )
  shutdownActions.disposeActivity = () => taskInspectorActivityRuntime.dispose()
  const taskInspectorActivityQuery = createTaskInspectorActivityQuery(
    taskInspectorActivityRuntime,
    activityEnvironment.query
  )
  const transferStats = new TransferStatsRuntime(db.database, eventBus, {
    onError: (err) => {
      log.warn({ err }, 'transfer statistics persistence failed')
    },
  })
  shutdownActions.disposeTransferStats = () => {
    if (!transferStats.dispose()) {
      log.warn('transfer statistics final checkpoint failed')
    }
  }

  // ─── Plugin runtime ─────────────────────────────────────────
  const { pluginsDir, builtinDir, pluginImportRoots } =
    await resolveServerPluginsDir(platform.userDataDir)
  if (!shellAsyncWork.isAccepting()) return
  const pluginStateStore = new PluginStateStore(db.database)
  const devPath = process.env.MOTRIX_PLUGIN_DEV_PATH
  const pluginSecurity = new PluginSecurityService({
    fetchImpl: pluginHttpClient.fetch,
    cachePath: path.join(platform.userDataDir, 'plugin-security.json'),
  })
  await pluginSecurity.initialize()
  const pluginRegistry = new PluginRegistry({
    security: pluginSecurity,
    pluginsDir,
    builtinDir,
    stateStore: pluginStateStore,
    hostVersion: appVersion,
    hostLanguage,
    devPath,
    communityDirectoryPolicy: createServerCommunityPluginPolicy({
      allowUnmanagedPlugins: parseAllowUnmanagedPlugins(
        process.env.MOTRIX_ALLOW_UNMANAGED_PLUGINS
      ),
    }),
  })
  await pluginRegistry.discover()
  if (!shellAsyncWork.isAccepting()) return
  const pluginCapHost = await createServerCapabilityHost({
    appVersion,
    hostLanguage,
    db: db.database,
    userDataDir: platform.userDataDir,
    pluginsDir,
    settingsManager,
    configReader: (pluginId) => settingsManager.get().plugins[pluginId] ?? {},
    secretFieldsFor: (pluginId) =>
      pluginSecretFields(pluginRegistry.get(pluginId)?.manifest),
    manifestCommandIdsFor: (pluginId) => {
      const cmds = pluginRegistry.get(pluginId)?.manifest.contributes.commands
      return new Set(cmds?.map((c) => c.id) ?? [])
    },
    localeSnapshotFor: (pluginId) =>
      pluginRegistry.getLocaleDictionaries(pluginId),
  })
  const pluginGrants = new GrantsManager({
    registry: pluginRegistry,
    eventBus,
  })
  pluginLocaleTargets = {
    registry: pluginRegistry,
    capabilityHost: pluginCapHost,
  }
  await localeCoordinator.reconcile()
  if (!shellAsyncWork.isAccepting()) return
  const detectServerFfmpeg = makeServerFfmpegDetect({
    settingsManager,
    userDataDir: platform.userDataDir,
  })
  const detectPluginFfmpeg = async () =>
    projectActiveToLegacy(
      await pluginCapHost.ffmpeg.refreshDetection(detectServerFfmpeg)
    )
  const pluginHost = new PluginHost({
    security: pluginSecurity,
    onSecurityChanged: () => {
      eventBus.emit(Events.PluginSecurityChanged)
      eventBus.emit(Events.ContributionIndexChanged)
    },
    registry: pluginRegistry,
    stateStore: pluginStateStore,
    capabilityHost: pluginCapHost,
    workerScriptPath: path.join(
      serverDir,
      '../core/plugin/host/quick-js-worker.cjs'
    ),
    appVersion,
    runtime: 'server',
    hostLanguage,
    pluginGrants,
    ffmpegDetect: detectPluginFfmpeg,
    idleDisposeMs: parsePluginIdleDisposeMs(
      process.env.MOTRIX_PLUGIN_IDLE_DISPOSE_MS
    ),
  })
  shutdownActions.drainPluginHost = () => pluginHost.shutdown()
  pluginGrants.bindPolicyBarrier(
    pluginHost.applyPolicyMutation.bind(pluginHost)
  )
  // Wire Plan D: cross-plugin command safeguards (schema cache + rate limit
  // + caller throttle + chain depth + audit) and bind the invoker to the
  // capability host. Must run AFTER registry.discover() so manifest schemas
  // can be compiled at install time.
  const commandSystem = wireCommandSystem({
    registry: pluginRegistry,
    host: pluginHost,
    capabilityHost: pluginCapHost,
    pluginsDir,
  })

  const hostVersion = appVersion
  const registryClient = new RegistryClient({
    fetchImpl: pluginHttpClient.fetch,
    cachePath: path.join(platform.userDataDir, REGISTRY_CACHE_FILENAME),
  })
  const pluginInstaller = new PluginInstaller({
    security: pluginSecurity,
    pluginsDir,
    registry: pluginRegistry,
    stateStore: pluginStateStore,
    capabilityHost: pluginCapHost,
    hostVersion,
    schemaCache: commandSystem.schemas,
    ffmpegDetect: detectPluginFfmpeg,
  })
  const pluginUploadStore = new PluginUploadStore(
    path.join(pluginsDir, '_uploads')
  )
  await pluginUploadStore.cleanupExpired()
  shutdownActions.closeIngress = () => pluginUploadStore.dispose()
  const pluginInstallService = new ServerPluginInstallService({
    fetchImpl: pluginHttpClient.fetch,
    installer: pluginInstaller,
    registryClient,
    hostVersion,
    pluginsDir,
    allowedLocalRoots: pluginImportRoots,
    uploadStore: pluginUploadStore,
  })
  const bootstrapInstalls = await serverBootstrapInstall(
    pluginInstallService,
    pluginInstaller,
    process.env
  )
  if (bootstrapInstalls.rejected.length > 0) {
    throw new Error(
      `Declarative plugin installation failed: ${bootstrapInstalls.rejected
        .map(({ source, reason }) => `${source}: ${reason}`)
        .join('; ')}`
    )
  }
  if (bootstrapInstalls.accepted.length > 0) {
    log.info(
      { pluginIds: bootstrapInstalls.accepted },
      'declarative plugin installation complete'
    )
  }
  if (!shellAsyncWork.isAccepting()) return

  const pluginActivation = new ActivationDispatcher(pluginRegistry, pluginHost)
  let devWatcherHandle: { close(): Promise<void> } | null = null
  shutdownActions.drainDevWatcher = () => devWatcherHandle?.close()

  // ─── Engine + Session ─────────────────────────────────────────
  const engineSettings = settingsManager.getEngine()

  const rpcClient = new Aria2RpcClient(
    transport,
    protocol,
    engineSettings.rpcSecret
  )
  const adapter = new Aria2Adapter(rpcClient, undefined, () =>
    settingsManager.getEngine()
  )
  shutdownActions.unsubscribeProducers = () => {
    let firstError: unknown
    for (const unsubscribe of pollingNotificationUnsubscribers.splice(0)) {
      try {
        unsubscribe()
      } catch (err) {
        firstError ??= err
      }
    }
    try {
      adapter.dispose()
    } catch (err) {
      firstError ??= err
    }
    if (firstError !== undefined) {
      throw firstError
    }
  }
  const proxyBridge = new ProxyBridgeManager()
  const appliedDownloadProxyPolicy = new AppliedDownloadProxyPolicy()
  const supervisor = new EngineSupervisor(
    eventBus,
    settingsManager,
    processManager,
    configBuilder,
    trustStore,
    rpcClient,
    adapter,
    proxyBridge,
    appliedDownloadProxyPolicy
  )
  shutdownActions.stopEngine = async () => {
    try {
      await supervisor.stop()
    } finally {
      await proxyBridge.close()
    }
  }
  const mediaRuntime = createServerMediaRuntime({
    rpcClient,
    adapter,
    tempDir: runtimeDirectories.tempDir,
    detectFfmpeg: detectServerFfmpeg,
  })
  const sessionManager = new SessionManager(
    taskManager,
    rpcClient,
    db,
    adapter,
    mediaRuntime.tmpRoot,
    undefined,
    undefined,
    () => {
      const snapshot = appliedDownloadProxyPolicy.snapshot()
      return snapshot
        ? { ...snapshot, userAgent: settingsManager.getEngine().userAgent }
        : null
    }
  )
  supervisor.setSessionRecoveryStore(
    sessionManager.getEngineSessionRecoveryStore()
  )
  const nasRecoveryAccess = nasTaskAccess
    ? new NasRecoveryAccess({
        access: nasTaskAccess,
        policy: downloadPathPolicy,
        tempDir: runtimeDirectories.tempDir,
        getTask: (gid) => {
          const owners = db
            .getAllTasks()
            .filter((pair) =>
              pair.instances.some((instance) => instance.gid === gid)
            )
          return owners.length === 1
            ? taskRowToDownloadTask(owners[0].task, owners[0].instances)
            : undefined
        },
        getEnginePaths: async (gid) => {
          const state = await rpcClient.tellStatus(gid, ['dir', 'files'])
          return {
            directory: state.dir,
            files: state.files.map((file) => file.path),
          }
        },
      })
    : undefined
  if (nasRecoveryAccess)
    sessionManager.setRecoveryWriteAuthorization(
      nasRecoveryAccess.authorizeWrite
    )
  supervisor.setStartupGuard(
    new CompletedTaskStartupGuard({
      completedGids: () => sessionManager.getCompletedDirectEngineTaskIds(),
      heldGids: () =>
        new Set(
          db
            .getAllTasks()
            .flatMap((pair) => [...getLegacyQuarantinedGids(pair)])
        ),
      rpc: rpcClient,
      removeResult: (gid) => adapter.removeDownloadResult(gid),
      authorizeResume: nasRecoveryAccess?.authorizeResume,
    })
  )
  supervisor.setPreReadyMaintenance(() =>
    sessionManager.purgeEphemeralMediaRows()
  )
  shutdownActions.drainSession = () => sessionManager.stopAndDrain()
  const persistTask = createServerPersistTask(taskManager, sessionManager)
  let pluginHookRuntime: PluginHookRuntime | undefined
  const persistTaskWithOccurrence = (
    task: DownloadTask,
    occurrence: Parameters<SessionManager['persistTaskWithOccurrence']>[1]
  ) =>
    occurrence && pluginHookRuntime
      ? pluginHookRuntime.persistTerminal(task, occurrence)
      : sessionManager.persistTaskWithOccurrence(task, occurrence)
  const pluginRuntime = await createPluginRuntime({
    getTask: (id) => taskManager.getById(id),
    authorizeOperationPath: async (candidate) => {
      await new ServerDirectoryService(
        downloadPathPolicy
      ).resolvePreferenceDirectory(path.dirname(candidate))
    },
    activation: pluginActivation,
    registry: pluginRegistry,
    grants: pluginGrants,
    host: pluginHost,
    installer: pluginInstaller,
    capabilityHost: pluginCapHost,
    repository: db.durablePostDeliveries,
    persistTerminal: (task, occurrence, input) =>
      sessionManager.persistTerminalHookBoundary(task, occurrence, input),
    database: db.database,
    session: sessionManager,
    pluginsDir,
    auditLogPath: path.join(
      platform.userDataDir,
      'plugin-audit',
      'hooks.ndjson'
    ),
    finalizeSidecarPath: resolveFinalizeSidecarPath({
      extraResourceDir: platform.extraResourceDir,
      isDev: platform.isDev,
      platform: process.platform,
      arch: process.arch,
      runtimeRoot: path.resolve(serverDir, '..', '..'),
    }),
    acquireTaskMutationLease: (taskId) =>
      taskInspectorActivityRuntime.acquireTaskMutationLease(taskId),
    assertEngineQuiesced: async (taskId) => {
      if (supervisor.getState() !== EngineState.Ready) return
      const task = taskManager.getById(taskId)
      if (!task) return
      const active = await adapter.listActiveAndWaiting()
      if (active.some((entry) => entry.gid === task.engineTaskId)) {
        throw new Error(`engine writer is still active for task ${taskId}`)
      }
    },
  })
  pluginHookRuntime = pluginRuntime.hooks
  await pluginHost.enforceSecurityPolicy()
  pluginSecurity.start()
  const hookAuditLog = pluginRuntime.auditLog
  const hookOrchestrator = pluginRuntime.orchestrator
  const postDeliveryAbortController = new AbortController()
  let postDeliveryLoop: Promise<void> | undefined
  const finalizeFilesystemAdapter = pluginRuntime.finalizeFilesystem
  const durableFinalizeRuntime = pluginRuntime.finalize
  shutdownActions.drainPluginHost = async () => {
    postDeliveryAbortController.abort()
    await postDeliveryLoop
    try {
      await hookAuditLog.drain()
    } finally {
      await pluginHost.shutdown()
    }
  }
  shutdownActions.disposeFinalizeFs = () => finalizeFilesystemAdapter.dispose()

  // ─── Speed Limit Controller ───────────────────────────────────
  // Constructed immediately after supervisor so setEffectiveLimitsProvider
  // is registered before the first supervisor.start() call below.
  speedLimitController = new SpeedLimitController({
    getSettings: () => settingsManager.get().speedLimit,
    applyLimits: (limits) => supervisor.applySpeedLimits(limits),
    getEngineState: () => supervisor.getState(),
    emit: (channel, payload) => eventBus.emit(channel, payload),
  })
  shutdownActions.stopSpeedLimit = () => speedLimitController?.stop()
  supervisor.setEffectiveLimitsProvider(
    () => speedLimitController?.getEffective() ?? { download: 0, upload: 0 }
  )

  // When the engine reaches Ready (cold-start or reconnect), force a
  // limit push so aria2 starts with the correct effective limits.
  eventBus.on(
    Events.EngineRecovered as Parameters<typeof eventBus.on>[0],
    () => {
      void speedLimitController?.onEngineReady()
    }
  )

  // ─── Tracker ──────────────────────────────────────────────────
  const trackerStore = new TrackerStore(
    path.join(platform.userDataDir, 'tracker.json')
  )
  const trackerSyncer = new TrackerSyncer()
  const trackerProber = new TrackerProber()
  const trackerManager = new TrackerManager(
    settingsManager,
    rpcClient,
    eventBus,
    trackerSyncer,
    trackerProber,
    trackerStore,
    {
      runTaskMutation: (taskIds, operation) =>
        taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      pauseTask: (taskId) =>
        pauseTaskAction(taskId, {
          taskManager,
          adapter,
          eventBus,
          log,
          persistTask,
          persistTaskWithOccurrence,
          occurrenceDispatcher,
          recordTransition: (input) =>
            taskInspectorActivityRuntime.recordTransition(input),
          runTaskMutation: (taskIds, operation) =>
            taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
          publishTaskUpdate,
          publishTaskUpdateNow,
        }),
      resumeTask: (taskId) =>
        resumeTaskAction(taskId, {
          taskManager,
          adapter,
          eventBus,
          log,
          persistTask,
          persistTaskWithOccurrence,
          occurrenceDispatcher,
          recordTransition: (input) =>
            taskInspectorActivityRuntime.recordTransition(input),
          runTaskMutation: (taskIds, operation) =>
            taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
          publishTaskUpdate,
          publishTaskUpdateNow,
        }),
    },
    (settings) => proxyBridge.resolveForFetch(settings)
  )
  trackerManager.configureTaskTracking(
    adapter,
    taskManager,
    new TaskTrackerRepository(db.database)
  )

  shutdownActions.disposeTracker = () => trackerManager.stopAndDrain()

  // ─── Proxy Applier ────────────────────────────────────────────
  // Server runtime has no Electron session, so the applier is
  // constructed without `applyUpdateAppProxy`. The engine supervisor has
  // already prepared any cold-start SOCKS5 bridge; applyAll keeps runtime
  // scopes aligned and invalidates the tracker proxy cache.
  const proxyApplier = createServerProxyApplier(
    supervisor,
    trackerManager,
    proxyBridge
  )

  const createParent = (
    task: DownloadTask,
    persist: () => void | Promise<void>
  ) =>
    taskInspectorActivityRuntime.parentTaskCreated(
      task,
      dsmTaskFiles ? () => dsmTaskFiles.create(task, persist) : persist
    )

  const completedEngineTaskCleanup = new CompletedEngineTaskCleanup({
    taskManager,
    adapter,
    mintTaskId: newTaskId,
    persist: persistTaskWithOccurrence,
    adopt: (task, persist) => createParent(task, persist),
    publish: publishTaskUpdateNow,
    dispatch: (occurrence) => occurrenceDispatcher.dispatch(occurrence),
    runTaskMutation: (ids, operation) =>
      taskInspectorActivityRuntime.runTaskMutation(ids, operation),
    log,
  })

  // ─── Polling ──────────────────────────────────────────────────
  async function handlePolledTasks(
    rawTasks: Aria2TaskStatus[],
    source: PollingTaskUpdateSource
  ): Promise<void> {
    if (supervisor.getState() !== EngineState.Ready) return
    let dirty = false
    // 优先接力已完成并自动跟进真实 BT 子任务的磁力元数据记录，防止残留哈希命名磁力任务 (#2552, #2569)
    const followedResult = await reconcileFollowedMagnetTasks(rawTasks, {
      taskManager,
      persistTask,
      lookupFollowedTask: (gid) =>
        rpcClient.tellStatus(gid, TASK_STATUS_FIELDS),
      retireMetadataGid: (gid) => {
        void adapter.removeDownloadResult(gid).catch((err: unknown) => {
          log.warn(
            { err, gid },
            'failed to remove followed magnet metadata result'
          )
        })
      },
      log,
    })
    if (followedResult.dirty) dirty = true
    for (const raw of rawTasks) {
      if (followedResult.skippedGids.has(raw.gid)) continue
      if (mediaRuntime.isSegmentTask(raw)) continue
      if (shouldSkipForPendingMagnetMetadata(raw, magnetTracker)) {
        continue
      }
      // A remove/GID swap can complete after this poll's RPC captured the old
      // row but before reconciliation runs. Do not reinterpret that explicitly
      // retired ownership as a brand-new aria2 orphan.
      if (taskManager.isEngineTaskIdRetired(raw.gid)) {
        continue
      }

      const translated = translateRawToTask(raw)
      if (await completedEngineTaskCleanup.observe(translated)) {
        dirty = true
        continue
      }
      const existing = taskManager.getByEngineTaskId(raw.gid)
      if (existing) {
        const merged = mergeEngineTask(existing, translated)
        // No observable delta: nothing to store, nothing to publish. This
        // gate (mirroring the desktop shell) is what keeps an idle server
        // from broadcasting the full snapshot every poll tick.
        if (!hasEngineTaskDelta(existing, merged)) continue
        // A poll-detected transition into Completed/Error is committed
        // through the occurrence-aware durable path (task row + occurrence
        // row, one transaction) — this loop otherwise never persists a
        // task durably at all, so this is the only durable write for this
        // transition, not a replacement for a batch save. Awaited inline
        // and published only on success: a terminal status that reached
        // clients without its row on disk would revert on the next restart
        // with no occurrence ever recorded. Terminal-vs-not is owned by
        // commitPolledTerminalTransition itself — a non-terminal change
        // comes back as 'not-terminal' with nothing written.
        const outcome =
          existing.status !== merged.status
            ? await commitPolledTerminalTransition(existing.status, merged, {
                isCurrent: () => taskManager.getById(existing.id) === existing,
                persistTaskWithOccurrence,
                occurrenceDispatcher,
                publish: (task) => taskManager.set(task.id, task),
                runTaskMutation: (taskIds, operation) =>
                  taskInspectorActivityRuntime.runTaskMutation(
                    taskIds,
                    operation
                  ),
                log,
              })
            : 'not-terminal'
        // Nothing was published and nothing is durable: leave the prior
        // in-memory state alone so the next poll retries.
        if (outcome === 'persist-failed' || outcome === 'stale') continue
        if (outcome !== 'published') {
          if (taskManager.getById(existing.id) !== existing) continue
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
          // Persistence rejected before publication. The next poll can retry
          // adoption without exposing a task whose Activity parent is absent.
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
        dirty = true
      }
    }
    // Publish the FULL task snapshot (matching the desktop + every other
    // core site; the publisher snapshots getAll() at flush time). The MDXP
    // SSE firehose derives $/task/* per task from this array; a payload-less
    // emit would silently drop the per-task stream.
    const tasks = taskManager.getAll()
    if (source === 'authoritative-poll') {
      await taskInspectorActivityRuntime.recordAuthoritativeReconnectAnchors(
        tasks
      )
    }
    taskInspectorActivityRuntime.recordSamples(tasks)
    if (dirty) publishTaskUpdate()
  }

  const pollingScheduler = new PollingScheduler(
    rpcClient,
    eventBus,
    (stats) => {
      statsAggregator.update(stats)
      speedHistoryStore.append(stats)
      // A stopped scheduler may still finish an RPC that was already in
      // flight. Ignore that late sample once shutdown owns the final flush.
      if (acceptingTransferStats) transferStats.record(stats)
      eventBus.emit(Events.StatsUpdated, stats)
    },
    handlePolledTasks
  )
  shutdownActions.stopPolling = async () => {
    await Promise.all([
      pollingScheduler.stopAndDrain(),
      completedEngineTaskCleanup.stopAndDrain(),
    ])
  }

  // ─── Task lifecycle helpers ───────────────────────────────────
  const finalNamePicker = new FinalNamePickerImpl({
    exists: pathExists,
  })
  const torrentMetaStore = new TorrentMetaStoreImpl(
    runtimeDirectories.torrentsDir
  )
  const mediaMetaStore = new MediaMetaStoreImpl(
    path.join(platform.userDataDir, 'media')
  )
  await mediaMetaStore
    .pruneOrphans(db.getAllTasks().map(({ task }) => task.motrixId))
    .catch((err) => log.warn({ err }, 'Media metadata recovery failed'))
  const nasFileRemover = nasFiles
    ? new NasFileRemover(
        nasFiles,
        downloadPathPolicy,
        finalizeFilesystemAdapter,
        path.join(platform.userDataDir, 'nas-removals')
      )
    : undefined
  const fileCleanupService = new FileCleanupServiceImpl({
    async removePathRecursive(absPath: string): Promise<void> {
      if (nasFileRemover) await nasFileRemover.remove(absPath)
      else await fs.rm(absPath, { recursive: true, force: true })
    },
  })
  const fileCleanupForTask =
    dsmTaskFiles && nasFileRemover
      ? (task: DownloadTask) =>
          new FileCleanupServiceImpl({
            removePathRecursive: (file) =>
              nasFileRemover.remove(file, (selected) =>
                dsmTaskFiles.removalIdentity(task, file, selected)
              ),
          })
      : undefined
  // 注入运行期引擎与种子元数据查询能力，用于校验群晖 DSM 上未完成任务的合法删文件归属
  dsmTaskFiles?.setRuntimeDeps({
    getEngineTask: async (gid) => {
      if (!gid || supervisor.getState() !== EngineState.Ready) return null
      try {
        const raw = await rpcClient.tellStatus(gid, [
          'dir',
          'files',
          'infoHash',
        ])
        return {
          dir: raw.dir,
          files: raw.files.map((file) => file.path).filter(Boolean),
          infoHash: raw.infoHash || undefined,
        }
      } catch {
        return null
      }
    },
    readTorrentMeta: (metaPath) => torrentMetaStore.read(metaPath),
  })
  const torrentParser = new TorrentParser()
  const magnetTracker = new MagnetTracker(
    rpcClient,
    eventBus,
    settingsManager,
    db,
    taskManager,
    torrentParser,
    taskActivityService,
    {
      publishTaskUpdate,
      publishTaskUpdateNow,
      parentTaskCreated: (task, persistParent) =>
        createParent(task, persistParent),
      recordTransition: (input) =>
        taskInspectorActivityRuntime.recordTransition(input),
      deleteParentTask: (taskId, deleteParent) =>
        taskInspectorActivityRuntime.deleteParentTask(taskId, deleteParent),
      runTaskMutation: (taskIds, operation) =>
        taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      runExclusivePersistence: (operation) =>
        sessionManager.runExclusivePersistence(operation),
      torrentMetaDir: runtimeDirectories.torrentsDir,
      occurrenceDispatcher,
    }
  )
  shutdownActions.drainMagnet = () => magnetTracker.stopAndDrain()

  // Task 14: notificationCenter must exist before buildServerCommandHandlers/
  // buildServerQueryHandlers below (they take it in their context), which is
  // earlier than Task 13's `registerEngineFailureSubscriber` call — that call
  // stays right before supervisor.start() further down in startServer(); only
  // the construction (which depends on nothing engine-related — just db/
  // eventBus/log, all already available here) is hoisted this far up.
  const notificationCenter = new NotificationCenter({
    store: db,
    emit: eventBus.emit.bind(eventBus),
    log,
    getHiddenKinds: () => getHiddenNotificationKinds(settingsManager.getApp()),
  })

  // Auto DNS fallback: constructed here so the command context can reset
  // its latch; registered on the occurrence dispatcher further down with
  // the other consumers. The retry fn is late-bound by
  // buildServerCommandHandlers to the ReAddTasks deps bundle.
  let recoveryService: TaskRecoveryServiceImpl | undefined
  let dnsFallbackRetry: ((taskId: string) => Promise<unknown>) | undefined
  const dnsFallbackConsumer = createDnsFallbackConsumer({
    getDnsMode: () => settingsManager.get().engine.dnsMode,
    getTaskStatus: (id) => taskManager.getById(id)?.status ?? null,
    getTaskName: (id) => taskManager.getById(id)?.name ?? null,
    applyAsyncDns: (asyncDns) => supervisor.applyAsyncDns(asyncDns),
    reAddTask: (id) =>
      dnsFallbackRetry
        ? dnsFallbackRetry(id)
        : Promise.reject(new Error('dns fallback task retry not bound')),
    notify: (input) => notificationCenter.notify(input),
    log: getLogger('dns-fallback'),
  })

  const bridgeDataDir = path.join(platform.userDataDir, 'bridge')
  const bridgeIdentityResolver = createExtensionIdentityResolver({
    environment: 'production',
    developmentEntries: [],
  })
  const trustedExtensionRegistry = new TrustedExtensionRegistry(
    new FileRegistryStoreAdapter(path.join(bridgeDataDir, 'registry.json')),
    [...bridgeIdentityResolver.officialEntries]
  )
  let bridgeRegistryReady = false
  let bridgeProcessDataDirLock: BridgeDataDirLockHandle | null = null
  let bridgeDataDirLockRecoveryAuthority: BridgeDataDirLockRecoveryAuthority | null =
    null
  let bridgeOwnershipSetup: Promise<void> = Promise.resolve()
  let bridgeRuntimeFactory: ServerBridgeRuntimeFactory | null = null
  const bridgeManager = new ServerBridgeManager(
    trustedExtensionRegistry,
    async () => {
      if (bridgeRuntimeFactory === null) {
        throw new Error('Bridge runtime factory is not ready')
      }
      return bridgeRuntimeFactory()
    },
    () => bridgeRegistryReady
  )

  // ─── HTTP App ─────────────────────────────────────────────────
  const serverDirectoryService = new ServerDirectoryService(
    downloadPathPolicy,
    undefined,
    undefined,
    nasFiles
      ? (file) => nasFiles.authorizeFile(file, downloadPathPolicy)
      : undefined
  )
  const updateService = new ServerUpdateService({
    eventBus,
    currentVersion: appVersion,
    channel: settingsManager.getApp().updateChannel,
  })
  const pageTransfers = createPageTransfers({
    mediaMetaStore,
    taskManager,
    eventBus,
    publishTaskUpdate,
    publishTaskUpdateNow,
    activityRecorder: taskActivityService,
    resolveFfmpegBinaryPath: mediaRuntime.resolveFfmpegBinaryPath,
    pickName: (dir, name) => finalNamePicker.pick(dir, name),
    persist: persistTask,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    parentTaskCreated: createParent,
    recordTransition: (input) =>
      taskInspectorActivityRuntime.recordTransition(input),
    runTaskMutation: (ids, fn) =>
      taskInspectorActivityRuntime.runTaskMutation(ids, fn),
    segmentAria2: mediaRuntime.segmentAria2,
    tmpRoot: mediaRuntime.tmpRoot,
  })
  const pageResolver = createShellYtdlpResolver({
    getMediaSettings: () => ({
      ...settingsManager.getMedia(),
      ytdlpBinaryPath: '',
    }),
    getProxySettings: () => settingsManager.getProxy(),
    isMuxAvailable: mediaRuntime.ffmpegAvailable,
    describeFailure: (reason) =>
      reason === 'disabled'
        ? 'errors.task.create.mediaExtractionDisabled'
        : `errors.task.create.mediaExtractionFailed/${reason}`,
  })
  const resolveMedia = makeResolveMedia(
    pluginRegistry,
    pluginHost,
    pageResolver.resolve,
    'desktop',
    () => settingsManager.getEngine().userAgent
  )
  const nasAccounts =
    dsmAccounts ??
    (fnos?.accountSocketPath
      ? new FnosAccountAuthority(fnos.accountSocketPath)
      : undefined)
  let createSelectedTask!: (
    req: import('@shared/schemas/add-task').TaskCreateRequest
  ) => Promise<TaskCreateCommandResult>
  const selections = new MediaSelectionQueue({
    records: new MediaSelectionRecords(
      db,
      taskManager,
      publishTaskUpdate,
      pluginCapHost.secrets
    ),
    events: eventBus,
    userDataDir: platform.userDataDir,
    tool: pageResolver,
    pluginPreview: makePluginMediaPreview(
      pluginRegistry,
      pluginHost,
      () => settingsManager.getEngine().userAgent
    ),
    owner: () => {
      const u = currentNasUser()
      return u
        ? JSON.stringify([
            u.platform,
            u.userId,
            u.username,
            u.accountRevision ?? null,
          ])
        : ''
    },
    ...(nasAccounts
      ? {
          resumeOwner: async (
            owner: string,
            operation: () => Promise<void>
          ) => {
            const [platform, userId, username, revision] = JSON.parse(owner)
            const expected = nasIdentitySchema.parse({
              platform,
              userId,
              username,
              administrator: false,
              accountRevision: revision ?? undefined,
            })
            const current = await nasAccounts.resolve(
              expected,
              AbortSignal.timeout(5000)
            )
            if (
              !current ||
              current.platform !== expected.platform ||
              current.userId !== expected.userId ||
              current.username !== expected.username ||
              current.accountRevision !== expected.accountRevision
            )
              throw new Error('Account unavailable')
            return runAsNasUser(current, operation)
          },
        }
      : {}),
    validateRoute: (proxy) => {
      if (
        proxy?.trim() &&
        appliedDownloadProxyPolicy.snapshot()?.noProxy !== ''
      )
        throw new Error('proxy')
    },
    settings: () => settingsManager.getMedia(),
    task: (id) => taskManager.getById(id),
    directory: (dir) => downloadPathPolicy.prepareSaveDir(dir),
    create: (req) => createSelectedTask(req),
    runTaskMutation: (ids, operation) =>
      taskInspectorActivityRuntime.runTaskMutation(ids, operation),
    changed: () => eventBus.emit(Events.MediaSelectionChanged),
  })
  const commandHandlers = buildServerCommandHandlers({
    bindMediaCreate: (fn) => {
      createSelectedTask = fn
    },
    pageResolver,
    pageTransfers,
    mediaSelections: selections,
    updateService,
    userDataDir: platform.userDataDir,
    trackAsyncWork: (operation) => shellAsyncWork.run(operation),
    authorizeOutputWrite: nasTaskAccess?.authorizeOutputWrite,
    authorizeTaskWrite: nasTaskAccess?.authorizeWrite,
    authorizeTaskRemoval: nasTaskAccess?.authorizeRemoval,
    btStorageRuntime: durableFinalizeRuntime,
    authorizeRecheck: dsmTaskFiles?.checkDirectory.bind(dsmTaskFiles),
    prepareStorageBinding:
      dsmTaskFiles?.prepareStorageBinding.bind(dsmTaskFiles),
    persistBtStorage: (task, source, target) =>
      sessionManager.persistBtStorage(task, source, target),
    operationService: pluginRuntime.operations,
    mediaMetaStore,
    serverDirectoryService,
    supervisor,
    settingsManager,
    applyLocale: enqueueLocaleUpdate,
    geoipManager: activeGeoipManager,
    dnsFallback: dnsFallbackConsumer,
    bindTaskRetry: (fn) => {
      dnsFallbackRetry = fn
    },
    recoverFinalization: async (taskId, sha256) => {
      if (!recoveryService) throw new Error('Task recovery is not ready')
      try {
        const report = await recoveryService.recoverTaskById(taskId, sha256)
        if (report.errors.length > 0) throw new Error(report.errors[0].issue)
      } finally {
        publishTaskUpdateNow()
      }
    },
    rpcClient,
    adapter,
    trackerManager,
    bridgeControl: bridgeManager,
    getMediaSegmentGids: (taskId) =>
      pageTransfers.coordinator.getActiveSegmentGids(taskId),
    cancelMedia: (taskId) => pageTransfers.coordinator.cancel(taskId),
    resolveMedia,
    dispatchHls: (adapted) => pageTransfers.hls.dispatchResolved(adapted),
    pauseMedia: (taskId, pauseGid) =>
      pageTransfers.coordinator.pause(taskId, pauseGid),
    resumeMedia: (taskId, resumeGid) =>
      pageTransfers.coordinator.resume(taskId, resumeGid),
    aria2BinaryPath: platform.aria2BinaryPath,
    finalNamePicker,
    torrentMetaStore,
    taskManager,
    fileCleanupForTask,
    fileCleanupService,
    eventBus,
    proxyApplier,
    appliedDownloadProxyPolicy,
    motrixDatabase: db,
    notificationCenter,
    taskPersistence: sessionManager,
    pluginRegistry,
    registryClient,
    hostVersion,
    pluginStateStore,
    pluginHost,
    pluginInstaller,
    pluginInstallService,
    pluginGrants,
    capabilityHost: pluginCapHost,
    pluginActivation,
    hookAuditLog,
    hookOrchestrator,
    magnetTracker,
    activityRecorder: taskActivityService,
    persistTask,
    persistTaskWithPluginMetadata: pluginRuntime.persistTaskWithPluginMetadata,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    recordTransition: (input) =>
      taskInspectorActivityRuntime.recordTransition(input),
    deleteParentTasks: (taskIds, deleteParents) =>
      taskInspectorActivityRuntime.deleteParentTasks(taskIds, deleteParents),
    runTaskMutation: (taskIds, operation) =>
      taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
    parentTaskCreated: (task, persistParent) =>
      createParent(task, persistParent),
    publishTaskUpdate,
    publishTaskUpdateNow,
    downloadPathPolicy,
  })
  const createTask = commandHandlers[Commands.CreateTask]
  if (!createTask) throw new Error('CreateTask handler is not registered')
  const selectionTimeout = new MagnetSelectionTimeout({
    eventBus,
    getSettings: () => settingsManager.getApp(),
    getTasks: () => taskManager.getAll(),
    isEngineReady: () => supervisor.getState() === EngineState.Ready,
    getSelection: (taskId) => magnetTracker.getFileSelection(taskId),
    createTask: async (request) =>
      (await createTask(request)) as TaskCreateCommandResult,
    notify: (input) => notificationCenter.notify(input),
    log: getLogger('magnet-selection-timeout'),
  })
  shutdownActions.drainMagnet = async () => {
    await Promise.all([
      selections.stopAndDrain(),
      pageTransfers.coordinator.stopAndDrain(),
      selectionTimeout.stopAndDrain(),
      magnetTracker.stopAndDrain(),
    ])
  }
  const queryHandlers = buildServerQueryHandlers({
    detectYtdlp: () => {
      pageResolver.invalidate()
      return pageResolver.location()
    },
    updateService,
    getResolvedLanguage: () => hostLanguage,
    mediaMetaStore,
    serverDirectoryService,
    taskManager,
    statsAggregator,
    speedHistoryStore,
    transferStats,
    taskActivityService,
    taskSpeedHistoryStore,
    taskInspectorActivityRuntime: taskInspectorActivityQuery,
    supervisor,
    settingsManager,
    geoipManager: activeGeoipManager,
    trackerManager,
    engineAdapter: adapter,
    motrixDatabase: db,
    notificationCenter,
    pluginRegistry,
    capabilityHost: pluginCapHost,
    pluginGrants,
    registryClient,
    pluginsDir,
    hostVersion,
    userDataDir: platform.userDataDir,
    speedLimitController,
    downloadPathPolicy,
    environment: process.env,
  })

  // Operator (control-plane) secret — provisioned INDEPENDENTLY of the
  // (non-fatal) MDXP bridge so a bridge bootstrap failure can never lock the web
  // UI behind an unrecoverable in-memory token (Spec 9 / F1). Distinct from the
  // agent /mdxp localToken the bridge self-mints below.
  const operator = await provisionOperatorToken({
    dataDir: platform.userDataDir,
  })
  if (!shellAsyncWork.isAccepting()) return
  log.info(
    { source: operator.source, path: operator.path },
    'operator token provisioned'
  )

  const remoteExtensionConfig = parseRemoteExtensionConfig(process.env, {
    requireWebOperator: nas !== undefined,
  })
  let nasClientGateway:
    | Awaited<ReturnType<typeof listenNasClientGateway>>
    | undefined
  const app = await createApp({
    torrentCreator: {
      policy: downloadPathPolicy,
      authorizeFile: nasFiles
        ? (file) => nasFiles.authorizeFile(file, downloadPathPolicy)
        : undefined,
      createTask: async (request) =>
        (await createTask(request)) as TaskCreateCommandResult,
    },
    getHiddenNotificationKinds: () =>
      getHiddenNotificationKinds(settingsManager.getApp()),
    clientPairing: {
      cli: !nas || nasAccounts !== undefined,
      extension:
        (!nas || nasAccounts !== undefined) &&
        remoteExtensionConfig.status === 'enabled',
    },
    basePath: process.env.MOTRIX_WEB_BASE_PATH,
    fnosGateway: fnos,
    nasGateway:
      synology && dsmAccounts
        ? synologyGateway(synology.socketPath, dsmAccounts)
        : undefined,
    remoteExtensionConfig,
    torrentBodyLimitBytes,
    commandHandlers: { ...commandHandlers, ...nasSettings?.commandHandlers },
    queryHandlers: { ...queryHandlers, ...nasSettings?.queryHandlers },
    bridgeCommandHandlers: bridgeManager.bridgeCommandHandlers,
    bridgeQueryHandlers: bridgeManager.bridgeQueryHandlers,
    eventBus,
    pluginLogSource: pluginCapHost,
    rendererDir,
    operatorAuth: nas
      ? undefined
      : {
          operatorToken: operator.token,
          tokenSource: operator.source,
          persistToken: operator.path
            ? (token) => persistOperatorToken(operator.path as string, token)
            : undefined,
          publicUrl: process.env.MOTRIX_PUBLIC_URL,
          onEventSocketRejected: (detail) =>
            log.warn(detail, 'operator event connection rejected'),
        },
    healthCheck: () => ({
      ...serverHealthSnapshot({
        accepting: shellAsyncWork.isAccepting(),
        engine: supervisor.getStatus(),
      }),
      ...(dsmAuthority ? { nasAuthority: dsmAuthority } : {}),
    }),
  })
  shutdownActions.closeIngress = async () => {
    await nasClientGateway?.close()
    pluginUploadStore.dispose()
    await app.close()
  }
  if (!shellAsyncWork.isAccepting()) {
    pluginUploadStore.dispose()
    await app.close()
    return
  }

  registerPluginUploadRoute(app, pluginUploadStore)
  if (synology && nasFiles)
    registerNasFileRoutes(app, {
      files: nasFiles,
      policy: downloadPathPolicy,
      getTask: (id) => taskManager.getById(id),
      webBasePath: '/motrix',
      fileManagerUrl: synologyFileStationUrl,
      outputIdentity: dsmTaskFiles?.outputIdentity.bind(dsmTaskFiles),
    })
  if (fnos && nasFiles)
    registerFnosRoutes(app, nasFiles, downloadPathPolicy, (id) =>
      taskManager.getById(id)
    )
  registerServerDiagnosticsRoute(app, async () => ({
    generatedAt: Date.now(),
    health: serverHealthSnapshot({
      accepting: shellAsyncWork.isAccepting(),
      engine: supervisor.getStatus(),
    }),
    engine: await supervisor.diagnose(),
    media: {
      ffmpeg: await makeServerFfmpegDetect({
        settingsManager,
        userDataDir: runtimeDirectories.dataDir,
      })(),
      tempDir: runtimeDirectories.tempDir,
    },
    process: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      uid: process.getuid?.() ?? null,
    },
    storage: {
      dataDir: runtimeDirectories.dataDir,
      tempDir: runtimeDirectories.tempDir,
      torrentsDir: runtimeDirectories.torrentsDir,
      homeDir: runtimeDirectories.homeDir,
      settingsFile: path.join(runtimeDirectories.dataDir, 'settings.json'),
      databaseFile: path.join(runtimeDirectories.dataDir, 'motrix.db'),
      aria2SessionFile: path.join(runtimeDirectories.dataDir, 'aria2.session'),
      defaultSaveDir: settingsManager.getApp().defaultSaveDir,
      allowedSaveDirs: downloadPathPolicy.allowedSaveDirs,
    },
    plugins: {
      directory: pluginsDir,
      builtinDirectory: builtinDir,
      importRoots: pluginImportRoots,
      secretStoreAvailable: pluginCapHost.secrets.available(),
      installAvailable: true,
    },
    operatorAuth: { source: operator.source },
  }))

  registerTasksBulkRoutes(app, {
    resumeAll: nasFiles
      ? async () => {
          await commandHandlers[Commands.ResumeAllTasks]?.()
        }
      : undefined,
    taskManager,
    adapter,
    eventBus,
    log,
    persistTask,
    recordTransition: (input) =>
      taskInspectorActivityRuntime.recordTransition(input),
    runTaskMutation: (taskIds, operation) =>
      taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
    publishTaskUpdate,
    publishTaskUpdateNow,
  })

  // Startup itself is tracked below so a signal cannot race past cleanup and
  // publish a resource after its corresponding shutdown step has already run.
  shutdownActions.closeBridge = async () => {
    await bridgeOwnershipSetup
    await bridgeManager.shutdown()
    bridgeRegistryReady = false
    const dataDirLock = bridgeProcessDataDirLock
    bridgeProcessDataDirLock = null
    await dataDirLock?.release()
  }

  const startServer = async (): Promise<void> => {
    await activeGeoipManager.start()
    if (!shellAsyncWork.isAccepting()) {
      await activeGeoipManager.stop()
      return
    }
    log.info('GeoIPManager started')

    try {
      await pluginActivation.dispatch({ kind: 'startup' })
    } catch (err) {
      if (!shellAsyncWork.isAccepting()) {
        await pluginHost.shutdown()
        return
      }
      throw err
    }
    if (!shellAsyncWork.isAccepting()) {
      await pluginHost.shutdown()
      return
    }

    speedLimitController.start()

    if (devPath) {
      runShellAsyncWork('dev watcher start', async () => {
        const handle = await startDevWatcher(
          devPath,
          pluginRegistry,
          pluginHost,
          appVersion
        )
        if (!shellAsyncWork.isAccepting()) {
          await handle.close()
          return
        }
        devWatcherHandle = handle
      })
    }

    try {
      const initialProxySettings = settingsManager.getProxy()
      await appliedDownloadProxyPolicy.applyTransition(() =>
        proxyApplier.applyAll(initialProxySettings)
      )
    } catch (err) {
      log.warn({ err }, 'initial proxy apply failed')
    }
    if (!shellAsyncWork.isAccepting()) return
    if (settingsManager.getApp().checkForUpdatesOnLaunch) {
      runShellAsyncWork('automatic update check', () => updateService.check())
    }
    runShellAsyncWork('tracker manager init', async () => {
      try {
        await trackerManager.init()
      } catch (err) {
        log.warn(
          { err },
          'trackerManager init failed — continuing without tracker sync'
        )
      }
    })

    // ─── Engine Start & Session Restore ───────────────────────────
    log.info({ binaryPath: platform.aria2BinaryPath }, 'resolved aria2 binary')

    // Engine-incident notifications (Task 13): wired BEFORE supervisor.start()
    // runs, NOT next to the occurrence-consumer registration further down.
    // recordFailure() emits EngineFailureOccurred from inside the start()
    // call below, so a cold-start failure fires before the catch below even
    // runs. Wiring the subscriber only afterward would mean the very failure
    // this feature exists to surface — the first boot never reaching Ready —
    // has no subscriber and is silently dropped. Grace-clean stale
    // engine-scoped ledger rows FIRST (no replay source for an
    // EngineFailurePayload survives a boot — its incidentId is only unique
    // within the boot that produced it), THEN subscribe. `notificationCenter`
    // itself was constructed earlier (Task 14 needs it in
    // buildServerCommandHandlers/buildServerQueryHandlers, built before
    // startServer() runs) — reused here via closure.
    registerEngineFailureSubscriber({
      motrixDb: db,
      eventBus,
      notificationCenter,
      log,
    })
    registerEngineCompatibilitySubscriber({
      eventBus,
      notificationCenter,
      log,
    })

    // Discrete lifecycle transitions (including terminal media states) must be
    // durable before their coordinator resolves. save() is a serialized,
    // rejecting hard barrier, matching the Electron shell contract.
    // Reads live `EngineSettings` so user changes via the Settings UI
    // are honored on every reseed (per-finalize, not memoized). Units
    // match aria2's RPC contract: `seedTime` is minutes, `seedRatio` is
    // a unit-less share ratio.
    const buildFinalizeDeps = () => ({
      taskManager: {
        getById: (id: string) => taskManager.getById(id),
        getAll: () => taskManager.getAll(),
        set: (id: string, task: DownloadTask) => taskManager.set(id, task),
        setReservedEngineTaskOwner: (
          id: string,
          task: DownloadTask,
          engineTaskId: string
        ) => taskManager.setReservedEngineTaskOwner(id, task, engineTaskId),
        reserveEngineTaskId: (engineTaskId: string) =>
          taskManager.reserveEngineTaskId(engineTaskId),
        releaseEngineTaskIdReservation: (engineTaskId: string) =>
          taskManager.releaseEngineTaskIdReservation(engineTaskId),
        retireEngineTaskIdReservation: (engineTaskId: string) =>
          taskManager.retireEngineTaskIdReservation(engineTaskId),
        persist: persistTask,
      },
      persistTaskWithOccurrence,
      occurrenceDispatcher,
      publishTaskUpdate,
      publishTaskUpdateNow,
      adapter,
      fs: {
        renameAtomic: async (src: string, dst: string) => {
          await fs.rename(src, dst)
        },
        removePathRecursive: async (absPath: string) => {
          await fs.rm(absPath, { recursive: true, force: true })
        },
      },
      torrentMetaStore,
      authorizeDirectoryForTask:
        dsmTaskFiles?.checkDirectory.bind(dsmTaskFiles),
      recordInPlaceOutput: dsmTaskFiles?.recordOutput.bind(dsmTaskFiles),
      removeTaskOutput:
        dsmTaskFiles && nasFileRemover
          ? (task: DownloadTask, file: string) =>
              nasFileRemover.remove(file, (selected) =>
                dsmTaskFiles.removalIdentity(task, file, selected)
              )
          : undefined,
      settings: {
        get: () => {
          const engine = settingsManager.getEngine()
          return {
            bt: { seedTime: engine.seedTime, seedRatio: engine.seedRatio },
          }
        },
      },
      eventBus,
      activityRecorder: taskActivityService,
      orchestrator: hookOrchestrator,
      auditLog: hookAuditLog,
      recordTransition: (input: RuntimeTransitionInput) =>
        taskInspectorActivityRuntime.recordTransition(input),
      runTaskMutation: <T>(
        taskIds: readonly string[],
        operation: () => Promise<T>
      ) => taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      log,
      finalNamePicker,
      commitFinalizedArtifact: async (input: FinalizeArtifactCommitRequest) => {
        const post =
          input.occurrence?.type === 'terminal'
            ? await pluginHookRuntime.prepareTerminal(
                input.task,
                input.occurrence
              )
            : { postDeliveries: [], beforeCommit: () => undefined }
        await durableFinalizeRuntime.commit({
          ...input,
          postDeliveries: post.postDeliveries,
          beforeCommit: () => {
            input.beforeCommit?.()
            post.beforeCommit()
          },
        })
      },
    })

    const pluginStartup = new PluginRuntimeStartupCoordinator()
    try {
      // ─── occurrence consumer registration ─────────────────
      // Runs BEFORE restore()/recoverOnStartup(): both of those commit
      // terminal occurrences of their own, and an occurrence dispatched
      // with no consumer registered stays undispatched (see
      // OccurrenceDispatcher). Registering first lets those land live
      // instead of waiting a restart.
      occurrenceDispatcher.register('task-inspector-activity-timeline', (occ) =>
        taskInspectorActivityRuntime.recordOccurrence(occ)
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

      await pluginStartup.recoverFinalize(() =>
        durableFinalizeRuntime.recoverAll()
      )

      await pluginStartup.startEngine(() =>
        startServerEngine(supervisor, platform.aria2BinaryPath)
      )
      if (!shellAsyncWork.isAccepting()) return

      await appliedDownloadProxyPolicy.runWithSnapshot(
        async (_snapshot, lease) => {
          await sessionManager.restore(lease.assertCurrent, (snapshot) =>
            completedEngineTaskCleanup.observe(snapshot)
          )
          await sessionManager.recoverLegacyTaskLost(lease.assertCurrent)
        }
      )
      if (!shellAsyncWork.isAccepting()) return

      // Plan B: re-prime MagnetTracker's in-memory cache from the
      // restored db state so polling skips magnet metadata GIDs and
      // quarantine tombstones survive across restart.
      magnetTracker.primeFromDatabase()

      // Startup recovery: replay intent markers before polling/events
      // open so the renderer observes a self-healed state. See design
      // spec §6.6.
      recoveryService = new TaskRecoveryServiceImpl({
        hasPendingFinalization: (taskId) =>
          durableFinalizeRuntime.hasPendingFinalization(taskId),
        taskManager: {
          getAll: () => taskManager.getAll(),
          set: (id: string, task: DownloadTask) => taskManager.set(id, task),
          persist: persistTask,
        },
        persistTaskWithOccurrence,
        occurrenceDispatcher,
        db,
        adapter: {
          listActiveAndWaiting: () => adapter.listActiveAndWaiting(),
        },
        fs: defaultRecoveryFs,
        finalizeTask: (taskId, recoverySha256) =>
          finalizeTask(taskId, { ...buildFinalizeDeps(), recoverySha256 }),
        activityRecorder: taskActivityService,
        recordTransition: (input: RuntimeTransitionInput) =>
          taskInspectorActivityRuntime.recordTransition(input),
        runTaskMutation: <T>(
          taskIds: readonly string[],
          operation: () => Promise<T>
        ) => taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
        log,
      })

      const recoveredAnchorOrigins =
        taskInspectorActivityRuntime.captureRecoveredAnchorOrigins(
          taskManager.getAll()
        )
      const report = await recoveryService.recoverOnStartup()
      if (!shellAsyncWork.isAccepting()) return
      await taskInspectorActivityRuntime.recordRecoveredAnchors(
        taskManager.getAll(),
        recoveredAnchorOrigins
      )
      if (!shellAsyncWork.isAccepting()) return
      log.info({ report }, 'startup_recovery_done')
      // Publish the authoritative post-recovery snapshot (mirrors the
      // desktop shell). Recovery rewrites stopped-state rows that polling
      // never observes, and the poll tick is delta-gated — without this
      // one forced flush, a restored-then-repaired task would stay stale
      // for every push consumer until some unrelated change came along.
      publishTaskUpdateNow()
      if (report.warnings.length > 0 || report.errors.length > 0) {
        eventBus.emit(Events.ToastShow, {
          key: 'task.recovery.toast',
          params: { count: report.totalScanned },
        })
      }

      pluginStartup.markTasksRecovered()
      await pluginStartup.drainBeforeProducers({
        drainOccurrences: () => occurrenceDispatcher.drainAtStartup(),
        recoverAndDrainPostDeliveries: () =>
          pluginHookRuntime.recoverAndDrain(),
      })
      postDeliveryLoop = pluginHookRuntime.scheduler
        .start(postDeliveryAbortController.signal)
        .catch((err) => {
          if (!postDeliveryAbortController.signal.aborted) {
            log.error({ err }, 'plugin post-delivery scheduler stopped')
          }
        })

      pluginStartup.openProducers(() => {
        selectionTimeout.start()
        selections.start()
        adapter.onBtDownloadComplete((engineTaskId) => {
          runShellAsyncWork('BT finalize', async () => {
            const task = taskManager.getByEngineTaskId(engineTaskId)
            if (!task) return
            if (shouldSkipEngineCompletionFinalize(task)) return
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
            if (shouldSkipEngineCompletionFinalize(task)) return
            try {
              await finalizeTask(task.id, buildFinalizeDeps())
            } catch (err) {
              log.error({ err, taskId: task.id }, 'finalizeTask failed (HTTP)')
            }
          })
        })

        sessionManager.startAutoSave(engineSettings.sessionSaveInterval * 1000)

        pollingNotificationUnsubscribers.push(
          rpcClient.onDownloadStart((event) => {
            pollingScheduler.handleNotification('aria2.onDownloadStart', event)
          }),
          rpcClient.onDownloadPause((event) => {
            pollingScheduler.handleNotification('aria2.onDownloadPause', event)
          }),
          rpcClient.onDownloadComplete((event) => {
            pollingScheduler.handleNotification(
              'aria2.onDownloadComplete',
              event
            )
          }),
          rpcClient.onDownloadStop((event) => {
            pollingScheduler.handleNotification('aria2.onDownloadStop', event)
          }),
          rpcClient.onDownloadError((event) => {
            pollingScheduler.handleNotification('aria2.onDownloadError', event)
          }),
          rpcClient.onBtDownloadComplete((event) => {
            pollingScheduler.handleNotification(
              'aria2.onBtDownloadComplete',
              event
            )
          })
        )

        pollingScheduler.start()
      })
    } catch (err) {
      if (!shellAsyncWork.isAccepting()) return
      log.error({ err }, 'post-engine setup failed')
      throw err
    }

    // Do not expose command/query ingress until restore, transition recovery,
    // and recovered Activity anchors have settled. Otherwise an early request
    // can observe an empty/partial TaskManager or a false TaskNotFound.
    const port = parseServerPort(process.env.PORT, 'PORT', 8080)
    try {
      if (synology) {
        await listenSynology(app, synology.socketPath)
        nasClientGateway = await listenNasClientGateway({
          socketPath: synology.clientSocketPath,
          groupId: await dsmGatewayGroupId(),
          currentPort: () => bridgeManager.current?.port,
          extensionEnabled: () => remoteExtensionConfig.status === 'enabled',
        })
      } else if (fnos) await listenFnos(app, fnos.socketPath)
      else await app.listen({ port, host: '0.0.0.0' })
    } catch (err) {
      if (!shellAsyncWork.isAccepting()) return
      throw err
    }
    if (!shellAsyncWork.isAccepting()) {
      try {
        await app.close()
      } catch (err) {
        log.warn({ err }, 'late HTTP listener cleanup failed')
      }
      return
    }
    const serverUrl = nas
      ? `unix:${nas.socketPath}`
      : `http://localhost:${port}`
    log.info({ port, url: serverUrl }, `server listening at ${serverUrl}`)

    let bridgeSetupStage:
      | 'process-ownership'
      | 'bridge-data-lock'
      | 'trusted-extension-registry' = 'process-ownership'
    bridgeOwnershipSetup = (async () => {
      if (nas) {
        const authority = await establishLinuxServerProcessOwnershipAuthority({
          userDataDir: platform.userDataDir,
          assertControlPlaneOwnership: () =>
            app.server.listening && app.server.address() === nas.socketPath,
        })
        bridgeDataDirLockRecoveryAuthority = authority
        shutdownActions.releaseProcessOwnership = authority.release
      } else {
        bridgeDataDirLockRecoveryAuthority =
          await establishServerProcessOwnershipAuthority({
            userDataDir: platform.userDataDir,
            port,
            assertControlPlaneOwnership: () => {
              if (!app.server.listening) return false
              const address = app.server.address()
              return (
                typeof address === 'object' &&
                address !== null &&
                address.port === port
              )
            },
          })
      }
      bridgeSetupStage = 'bridge-data-lock'
      const dataDirLock = await acquireBridgeDataDirLock(bridgeDataDir, {
        recoverExisting: bridgeDataDirLockRecoveryAuthority,
      })
      if (!shellAsyncWork.isAccepting()) {
        await dataDirLock.release()
        return
      }
      bridgeProcessDataDirLock = dataDirLock
      bridgeSetupStage = 'trusted-extension-registry'
      try {
        await trustedExtensionRegistry.load()
      } catch (error) {
        bridgeProcessDataDirLock = null
        await dataDirLock.release()
        throw error
      }
      if (!shellAsyncWork.isAccepting()) {
        bridgeProcessDataDirLock = null
        await dataDirLock.release()
        return
      }
      bridgeRegistryReady = true
    })().catch((err) => {
      log.error(
        {
          err,
          stage: bridgeSetupStage,
          reason:
            err instanceof ServerProcessOwnershipError ? err.reason : undefined,
        },
        'bridge data ownership unavailable — trusted registry and MDXP bridge disabled'
      )
    })
    await bridgeOwnershipSetup
    if (!shellAsyncWork.isAccepting()) return
    // Older native packages have no protected account authority. Keep client
    // ingress closed until the lifecycle launcher supplies that endpoint.
    if (nas && !nasAccounts) return

    // ─── MDXP bridge (Spec 6) ─────────────────────────────────────
    // Agent-facing unary POST /mdxp + SSE GET /mdxp/events, on its OWN port
    // (default loopback:16801), separate from the Fastify web/RPC server above.
    // Non-fatal: a bind failure (e.g. port in use) must not take down the web UI.
    // The manager keeps every bridge:* RPC registered while this factory owns
    // only the optional listener/runtime portion.
    bridgeRuntimeFactory = async (): Promise<ServerBridgeRuntime> => {
      const removeTaskDeps = {
        discardMediaSelection: (id: string) => selections.discardTask(id),
        authorizeTaskRemoval: nasTaskAccess?.authorizeRemoval,
        cancelMedia: (taskId: string) =>
          pageTransfers.coordinator.cancel(taskId),
        taskManager,
        adapter,
        log,
        fileCleanupForTask,
        fileCleanupService,
        mediaMetaStore,
        torrentMetaStore,
        eventBus,
        db,
        magnetTracker,
        taskPersistence: sessionManager,
        publishTaskUpdate,
        publishTaskUpdateNow,
        deleteParentTasks: (
          taskIds: readonly string[],
          deleteParents: () => void | Promise<void>
        ) =>
          taskInspectorActivityRuntime.deleteParentTasks(
            taskIds,
            deleteParents
          ),
        runTaskMutation: <T>(
          taskIds: readonly string[],
          operation: () => Promise<T>
        ) => taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      }
      const createTaskDeps = {
        resolveMedia,
        dispatchHls: async (
          adapted: import('@core/bridge-receiver/pipelines/hls-dash-pipeline').AdaptedResolvedHls
        ) => {
          return pageTransfers.hls.dispatchResolved(adapted)
        },
        adapter,
        directResourceValidator: new DirectResourceValidatorService(),
        directResourceProxyPolicy: appliedDownloadProxyPolicy,
        settingsManager,
        finalNamePicker,
        torrentMetaStore,
        taskManager,
        eventBus,
        publishTaskUpdate,
        activityRecorder: taskActivityService,
        persistTask,
        persistTaskWithPluginMetadata:
          pluginRuntime.persistTaskWithPluginMetadata,
        parentTaskCreated: (
          task: DownloadTask,
          persistParent: () => void | Promise<void>
        ) => createParent(task, persistParent),
        rollbackTaskCreation: (taskId: string) =>
          sessionManager.runExclusivePersistence(() =>
            taskInspectorActivityRuntime.deleteParentTask(taskId, () => {
              db.deleteTask(taskId)
            })
          ),
        runTaskMutation: <T>(
          taskIds: readonly string[],
          operation: () => Promise<T>
        ) => taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
        waitForEngineReady: () =>
          supervisor.waitUntilReady(ENGINE_READY_TIMEOUT_MS),
        assertEngineReady: () => supervisor.assertReady(),
        prepareSaveDir: (requested: string) =>
          downloadPathPolicy.prepareSaveDir(requested),
        reuseExistingBt: (taskId: string) =>
          reAddTaskAction(taskId, {
            ...taskActionDeps,
            torrentMetaStore,
          }),
      }
      const taskActionDeps = {
        authorizeTaskWrite: nasTaskAccess?.authorizeWrite,
        authorizeTaskRemoval: nasTaskAccess?.authorizeRemoval,
        getMediaSegmentGids: (taskId: string) =>
          pageTransfers.coordinator.getActiveSegmentGids(taskId),
        pauseMedia: (
          taskId: string,
          pauseGid: (gid: string) => Promise<void>
        ) => pageTransfers.coordinator.pause(taskId, pauseGid),
        resumeMedia: (
          taskId: string,
          resumeGid: (gid: string) => Promise<void>
        ) => pageTransfers.coordinator.resume(taskId, resumeGid),
        onPauseRequested: (taskId: string) =>
          trackerManager.noteTaskControl(taskId, true),
        onResumeRequested: (taskId: string) =>
          trackerManager.noteTaskControl(taskId, false),
        taskManager,
        adapter,
        eventBus,
        log,
        persistTask,
        persistTaskWithOccurrence,
        occurrenceDispatcher,
        recordTransition: (input: RuntimeTransitionInput) =>
          taskInspectorActivityRuntime.recordTransition(input),
        runTaskMutation: <T>(
          taskIds: readonly string[],
          operation: () => Promise<T>
        ) => taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
        publishTaskUpdate,
        publishTaskUpdateNow,
        getDirectResourceProxyOptions: () => {
          const snapshot = appliedDownloadProxyPolicy.snapshot()
          return snapshot
            ? {
                ...snapshot,
                userAgent: settingsManager.getEngine().userAgent,
              }
            : null
        },
        directResourceProxyPolicy: appliedDownloadProxyPolicy,
      }
      const configuredMdxpPort = process.env.MOTRIX_MDXP_PORT?.trim()
      const fixedPort = settingsManager.get().bridge.fixedPort
      const mdxpPort = configuredMdxpPort
        ? parseServerPort(configuredMdxpPort, 'MOTRIX_MDXP_PORT', 16801, {
            allowZero: true,
          })
        : fixedPort === 'auto'
          ? 16801
          : fixedPort
      const mdxpHost =
        process.env.MOTRIX_MDXP_HOST ?? (nas ? '0.0.0.0' : '127.0.0.1')
      if (remoteExtensionConfig.status === 'invalid') {
        log.warn(
          {
            code: remoteExtensionConfig.diagnostic.code,
            variable: remoteExtensionConfig.diagnostic.variable,
          },
          'remote Extension configuration rejected; routes remain closed'
        )
      }
      const publicUrlWarning = diagnoseMdxpPublicUrl({
        mdxpHost,
        publicUrl: process.env.MOTRIX_PUBLIC_URL,
      })
      if (publicUrlWarning && !nas) {
        log.warn(
          {
            reason: publicUrlWarning.reason,
            publicOrigin: publicUrlWarning.origin,
          },
          'non-loopback MDXP bind has no usable MOTRIX_PUBLIC_URL; remote clients may not receive a usable approval URL'
        )
      }
      const dataDirLock = bridgeProcessDataDirLock
      if (
        dataDirLock === null ||
        bridgeDataDirLockRecoveryAuthority === null ||
        !bridgeRegistryReady
      ) {
        throw new Error('Bridge data ownership is unavailable')
      }
      const downloadDirectories = createDownloadDirectories({
        getSettings: () => settingsManager.getApp(),
        authorizeDirectory: async (path) =>
          (await downloadPathPolicy.authorizeDirectory(path)).canonicalPath,
      })
      const candidateBridgeRuntime = await bootstrapBridgeForServer({
        nasAccounts,
        userDataDir: platform.userDataDir,
        host: mdxpHost,
        port: mdxpPort,
        fixedPort,
        motrixVersion: appVersion,
        ffmpegAvailable: mediaRuntime.ffmpegAvailable,
        listMediaFormats: async (params, ctx) => {
          const mux = await mediaRuntime.ffmpegAvailable()
          ctx.requestSignal?.throwIfAborted()
          return pageResolver.listFormats(
            { url: params.url, audioExtractAvailable: mux, muxAvailable: mux },
            ctx.requestSignal
          )
        },
        eventBus,
        bridgeDataDirLockRecoveryAuthority,
        bridgeDataDirLock: dataDirLock,
        remoteExtensionConfig,
        trustedExtensionRegistry,
        createExtensionReceiver: ({ bridgeBus }) =>
          new BridgeReceiver({
            resolveMedia: makeResolveMedia(
              pluginRegistry,
              pluginHost,
              pageResolver.resolve,
              'extension',
              () => settingsManager.getEngine().userAgent
            ),
            mediaMetaStore,
            getDefaultSaveDir: () => settingsManager.getApp().defaultSaveDir,
            resolveSaveDir: downloadDirectories.resolveSelection,
            recordDirectory: (path) =>
              settingsManager.mutateDirectoryPreferences({
                action: 'recordRecent',
                path,
              }),
            pickName: (saveDir, desired) =>
              finalNamePicker.pick(saveDir, desired),
            createTask: (request, _deps, options) =>
              handleCreateTask(request, createTaskDeps, options),
            removeTask: async (taskId) => {
              if (!taskManager.getById(taskId)) return
              await removeTask(
                taskId,
                { deleteWithFiles: false },
                removeTaskDeps
              )
            },
            submitMagnetForFileSelection: async (uri, saveDir, sourceMeta) =>
              magnetTracker.submit(
                uri,
                await downloadPathPolicy.prepareSaveDir(saveDir),
                {
                  source: 'bridge',
                  sourceMeta,
                }
              ),
            isMagnetFileSelectionEnabled: () =>
              settingsManager.getApp().magnetFileSelection,
            eventBus,
            bridgeBus,
            localize: (code) => code,
            ffmpegBinaryPath: null,
            resolveFfmpegBinaryPath: mediaRuntime.resolveFfmpegBinaryPath,
            publishTaskUpdate,
            publishTaskUpdateNow,
            taskManager,
            activityRecorder: taskActivityService,
            segmentAria2: mediaRuntime.segmentAria2,
            tmpRoot: mediaRuntime.tmpRoot,
            sharedMedia: pageTransfers,
            persistTask,
            persistTaskWithOccurrence,
            occurrenceDispatcher,
            parentTaskCreated: (task, persistParent) =>
              createParent(task, persistParent),
            recordTransition: (input) =>
              taskInspectorActivityRuntime.recordTransition(input),
            runTaskMutation: (taskIds, operation) =>
              taskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
            waitForReady: () =>
              supervisor.waitUntilReady(ENGINE_READY_TIMEOUT_MS),
          }),
        // The web approval UI is a separate (Fastify) service; the operator points
        // device-code clients at it via MOTRIX_PUBLIC_URL. Unset → no URL printed.
        verificationUri: nas
          ? remoteExtensionConfig.status === 'enabled'
            ? remoteExtensionConfig.publicOperatorBaseUrl
            : undefined
          : process.env.MOTRIX_PUBLIC_URL,
        readHandlerDeps: {
          taskManager,
          statsAggregator,
          supervisor,
          getDownloadDirectories: downloadDirectories.list,
        },
        writeHandlerDeps: {
          taskManager,
          pauseTask: (taskId) => pauseTaskAction(taskId, taskActionDeps),
          resumeTask: (taskId) => resumeTaskAction(taskId, taskActionDeps),
          removeTask: (taskId, { deleteFiles }) =>
            removeTask(
              taskId,
              { deleteWithFiles: deleteFiles },
              removeTaskDeps
            ),
          createTask: (req) => handleCreateTask(req, createTaskDeps),
          parseTorrentFileCount: async (base64) =>
            (await torrentParser.parse(base64)).files.length,
        },
      })
      if (!shellAsyncWork.isAccepting()) {
        await candidateBridgeRuntime.shutdown()
        throw new Error('Bridge startup cancelled during Server shutdown')
      }
      log.info({ port: candidateBridgeRuntime.port }, 'MDXP bridge listening')
      logRemoteExtensionPairingReady(log, remoteExtensionConfig)
      return candidateBridgeRuntime
    }

    try {
      await bridgeManager.setEnabled(
        settingsManager.getApp().browserBridgeEnabled
      )
    } catch (err) {
      log.error({ err }, 'MDXP bridge bootstrap failed — continuing without it')
    }
  }

  await runServerStartup(
    () => shellAsyncWork.run(startServer),
    shutdown,
    () => {
      startupExitCode = 1
    }
  )
}

main().catch(async (err) => {
  console.error('fatal', err)
  if (requestActiveServerExit) {
    await requestActiveServerExit(1)
    return
  }
  process.exit(1)
})
