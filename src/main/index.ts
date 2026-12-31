import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { TaskActivityService, TaskActivityStore } from '@core/activity'
import { createPairedDownloadPolicy } from '@core/bridge/agent-download'
import { createDownloadDirectories } from '@core/bridge-receiver/download-directories'
import { Aria2SegmentClient } from '@core/download/aria2-segment-client'
import { Aria2Adapter } from '@core/engine/aria2/aria2-adapter'
import { Aria2ConfigBuilder } from '@core/engine/aria2/aria2-config-builder'
import { dnsNetworkSignature } from '@core/engine/aria2/aria2-network-dns'
import { Aria2ProcessManager } from '@core/engine/aria2/aria2-process-manager'
import { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import { Aria2TrustStore } from '@core/engine/aria2/aria2-trust-store'
import { CompletedTaskStartupGuard } from '@core/engine/aria2/completed-task-startup-guard'
import type { DnsFallbackConsumer } from '@core/engine/aria2/dns-fallback'
import { createDnsFallbackConsumer } from '@core/engine/aria2/dns-fallback'
import { JsonRpcProtocol } from '@core/engine/aria2/json-rpc-protocol'
import { PollingScheduler } from '@core/engine/aria2/polling-scheduler'
import { WebSocketTransport } from '@core/engine/aria2/web-socket-transport'
import { EngineSupervisor } from '@core/engine/engine-supervisor'
import { EventBus } from '@core/events/event-bus'
import { locateFfmpeg } from '@core/ffmpeg/ffmpeg-locator'
import {
  canonicalizeFinalizeCommitRequest,
  canonicalizeSaveDir,
} from '@core/fs/canonicalize-save-dir'
import { pathExists } from '@core/fs/path-exists'
import { GeoIPManager } from '@core/geoip/geo-ip-manager'
import {
  bindEngineCompletionAndPolling,
  createCoreRecoveryService,
  createFinalizeDepsFactory,
  registerCoreRuntimeSubscribers,
} from '@core/host/runtime/engine-wiring'
import { createPolledTasksHandler } from '@core/host/runtime/polled-tasks-reconciler'
import { dispatchSettingsChangedEvents } from '@core/host/runtime/settings-change-dispatcher'
import { LocaleCoordinator } from '@core/i18n/locale-coordinator'
import {
  createTaskInspectorActivityQuery,
  type RuntimeTransitionInput,
  TaskInspectorActivityRuntime,
  TaskInspectorActivityStore,
  taskInspectorActivityEnvironment,
} from '@core/inspector-activity'
import { LegacyBtActivationService } from '@core/legacy-import/bt-activation-service'
import { LegacyHttpActivationService } from '@core/legacy-import/http-activation-service'
import { LegacyImportService } from '@core/legacy-import/import-service'
import {
  getLegacyQuarantinedGids,
  hasLegacyImport,
} from '@core/legacy-import/legacy-task-policy'
import { newTaskId } from '@core/lib/ids'
import { getLogger } from '@core/logger'
import { MediaSelectionQueue } from '@core/media/media-selection-queue'
import { MediaSelectionRecords } from '@core/media/media-selection-records'
import {
  createPageTransfers,
  type PageTransfers,
} from '@core/media/page-transfers'
import type { MediaResolver } from '@core/media/ytdlp/media-resolver'
import { NotificationCenter } from '@core/notifications/notification-center'
import { projectActiveToLegacy } from '@core/plugin/capabilities/ffmpeg-detect'
import { wireCommandSystem } from '@core/plugin/commands/wire'
import type { NativeFinalizeFilesystemAdapter } from '@core/plugin/finalize/filesystem-adapter'
import { resolveFinalizeSidecarPath } from '@core/plugin/finalize/sidecar-path'
import { GrantsManager } from '@core/plugin/grants/grants-manager'
import type { HookAuditLog } from '@core/plugin/hooks/audit-log'
import type { HookOrchestrator } from '@core/plugin/hooks/hook-orchestrator'
import { ActivationDispatcher } from '@core/plugin/host/activation-dispatcher'
import {
  PluginHost,
  parsePluginIdleDisposeMs,
} from '@core/plugin/host/plugin-host'
import { PluginInstaller } from '@core/plugin/install/plugin-installer'
import { PluginHttpClient } from '@core/plugin/network/plugin-http-client'
import { PluginRegistry } from '@core/plugin/plugin-registry'
import { RegistryClient } from '@core/plugin/registry/registry-client'
import type { PluginHookRuntime } from '@core/plugin/runtime/plugin-hook-runtime'
import { createPluginRuntime } from '@core/plugin/runtime/runtime-factory'
import { PluginRuntimeStartupCoordinator } from '@core/plugin/runtime/startup-coordinator'
import { LibsodiumSecretStore } from '@core/plugin/secret-store-libsodium'
import { PluginSecurityService } from '@core/plugin/security/security-service'
import { PluginStateStore } from '@core/plugin/state/plugin-state-store'
import { BuiltinUpdater } from '@core/plugin/update/builtin-updater'
import { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import { ProxyBridgeManager } from '@core/proxy/proxy-bridge-manager'
import { createDownloadQueues } from '@core/queue/create-download-queues'
import type { DownloadQueueManager } from '@core/queue/download-queue-manager'
import {
  DownloadHandoffJournal,
  readHandoffActivationOwners,
} from '@core/session/download-handoff-journal'
import type { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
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
import { finalizeTask } from '@core/task/actions/finalize-task'
import { removeTask } from '@core/task/actions/remove-task'
import { countActiveDownloads } from '@core/task/active-downloads'
import { CompletedEngineTaskCleanup } from '@core/task/completed-engine-task-cleanup'
import { handleCreateTask } from '@core/task/create-task-handler'
import { DirectResourceValidatorService } from '@core/task/direct-resource-validator'
import { FileCleanupServiceImpl } from '@core/task/file-cleanup-service'
import { FinalNamePickerImpl } from '@core/task/final-name-picker'
import { MediaMetaStoreImpl } from '@core/task/media-meta-store'
import { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import { shouldEvictFromEngine } from '@core/task/should-evict-from-engine'
import { shouldTriggerTransitionSave } from '@core/task/should-trigger-transition-save'
import { slimTasksForBroadcast } from '@core/task/slim-task-for-broadcast'
import { TaskManager } from '@core/task/task-manager'
import type { TaskRecoveryServiceImpl } from '@core/task/task-recovery-service'
import { TaskUpdatePublisher } from '@core/task/task-update-publisher'
import { TorrentMetaStoreImpl } from '@core/task/torrent-meta-store'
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
import { type NatManager, NetworkMonitor } from '@motrix/nat'
import { APP_ID } from '@shared/constants'
import { DEFAULT_LOCALE, type SupportedLocale } from '@shared/constants/locales'
import { LEGACY_MIGRATION_INVITATION_ROUTE } from '@shared/lib/legacy-import-navigation'
import {
  ALL_DOWNLOADS_ROUTE,
  resolveTaskRoute,
} from '@shared/lib/task-navigation'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import {
  DEFAULT_BYTE_UNIT_PREFERENCE,
  resolveByteUnitSystem,
} from '@shared/schemas/byte-unit-system'
import { REGISTRY_CACHE_FILENAME } from '@shared/schemas/registry'
import { CliToolReason } from '@shared/types/cli-tool'
import { EngineState } from '@shared/types/engine'
import type { AppNotification } from '@shared/types/notification'
import { getHiddenNotificationKinds } from '@shared/types/notification'
import type { AppSettings } from '@shared/types/settings'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus, TaskType } from '@shared/types/task'
import type { TaskOccurrence } from '@shared/types/task-occurrence'
import {
  app,
  type BrowserWindow,
  dialog,
  ipcMain,
  autoUpdater as nativeAutoUpdater,
  powerMonitor,
  shell,
  systemPreferences,
} from 'electron'
import { bootstrapBridge, createNativeMessagingInstaller } from './bridge'
import { BridgeManager } from './bridge/bridge-manager'
import {
  activateDesktopHandoff,
  desktopDownloadHandoff,
} from './bridge/desktop-download-handoff'
import { isPackagedLinuxFlatpak } from './bridge/flatpak-environment'
import { resolvePackagedLinuxSnapEnvironment } from './bridge/snap-environment'
import { CliToolService } from './cli/cli-tool-service'
import { CommandRegistry } from './commands/command-registry'
import { ContextStore } from './commands/context-store'
import { registerAllCommands } from './commands/definitions'
import { KeybindingRegistry } from './commands/keybindings/keybinding-registry'
import type { CommandDeps } from './commands/types'
import { createAppUpdateService } from './core/app-update-service'
import {
  DevelopmentUpdateSimulator,
  shouldUseDevelopmentUpdateSimulator,
} from './core/development-update-simulator'
import { registerUpdateQuitPreparation } from './core/update-quit-preparation'
import { setupExceptionHandler } from './exception-handler'
import { registerApplicationMenuIpc } from './ipc/application-menu'
import { registerCommandHandlers } from './ipc/commands'
import { createRevealInFolderHandler } from './ipc/commands/reveal-in-folder'
import { registerDisclaimerIpc } from './ipc/disclaimer'
import { setupEventForwarding } from './ipc/events'
import { registerNotificationIpc } from './ipc/notifications'
import { registerQueryHandlers } from './ipc/queries'
import { registerTrustedIpcHandler } from './ipc/trusted-ipc'
import { setupLauncher } from './launcher'
import {
  defaultLegacyRoots,
  legacyPidRunning,
  registerLegacyImportIpc,
} from './legacy-import/desktop-import'
import { LegacyImportNavigation } from './legacy-import/navigation-state'
import { applyMainLocale, i18n } from './lib/i18n'
import { setupLogger } from './logger'
import { MainProcessWorkCoordinator } from './main-process-work-coordinator'
import { createYtdlpInstallation } from './media/ytdlp-installation'
import { createShellYtdlpResolver } from './media/ytdlp-media-resolver'
import { installAllMenubarContributions } from './menu/contributions'
import { suppressMacOSAutomaticFullscreenMenuItem } from './menu/macos-fullscreen-menu'
import { MenuManager } from './menu/menu-manager'
import { MenuRegistry } from './menu/menu-registry'
import { createNatManager } from './nat/nat-manager-factory'
import { createOsNotificationBridge } from './notifications/os-bridge'
import { DisclaimerGate } from './onboarding/disclaimer-gate'
import { setupAppImageIntegration } from './platform/appimage-integration-host'
import { syncAutoLaunch } from './platform/auto-launch'
import { setupCompletionShutdown } from './platform/completion-shutdown'
import { resolveDefaultSaveDirOptions } from './platform/default-save-dir'
import { resolveDesktopBackgroundPolicy } from './platform/desktop-background-policy'
import { resolveDistributionContext } from './platform/distribution-context'
import { setupDownloadProgress } from './platform/download-progress'
import { removePathRecursive, renameAtomic } from './platform/fs-helpers'
import { setupGraphicsRecovery } from './platform/graphics-recovery-runtime'
import { getMacUpdateInstallBlockReason } from './platform/mac-update-install-policy'
import { setupNativeThemeSync } from './platform/native-theme-sync'
import {
  getPortableProfile,
  PortableProfileError,
} from './platform/portable-profile'
import {
  portableEngineStateDirectory,
  relocatePortableProfile,
} from './platform/portable-relocation'
import { setupPowerManager } from './platform/power-manager'
import { createProtocolManager } from './platform/protocol-manager'
import { isElectronSelfUpdateSupported } from './platform/self-update-policy'
import { createElectronPlatformServices } from './platform/services'
import { setupSystemAccentColorSync } from './platform/system-accent-color'
import { removeTaskPath } from './platform/task-file-remover'
import { setupTray } from './platform/tray'
import { createElectronCapabilityHost } from './plugin/capability-host'
import { startDevWatcher } from './plugin/dev-watcher'
import {
  makeElectronFfmpegDetect,
  resolveElectronFfmpegEnvPath,
} from './plugin/ffmpeg-detect-electron'
import { resolvePluginHostLanguage } from './plugin/host-language'
import { resolvePluginsDir } from './plugin/plugins-dir'
import { resolveVerifiedFfmpeg } from './plugin/verified-ffmpeg-electron'
import { createMainProxyApplier } from './proxy/wiring'
import { QuitController } from './quit/quit-controller'
import {
  registerDevShutdownHandler,
  registerTerminationSignalHandlers,
} from './quit/termination-signals'
import {
  LiquidGlassController,
  shouldEnableLiquidGlassByDefault,
} from './window/liquid-glass'
import { MagnetSelectionQueue } from './window/magnet-selection-queue'
import { createRendererRecoveryRuntime } from './window/renderer-recovery-runtime'
import { initializeRendererUrlPolicy } from './window/renderer-url-policy'
import { WindowManager } from './window/window-manager'
import { resolveMainWindowStartupPlan } from './window/window-startup-plan'

// ─── Platform Early Setup ───────────────────────────────

suppressMacOSAutomaticFullscreenMenuItem(process.platform, systemPreferences)

const distributionContext = resolveDistributionContext({
  platform: process.platform,
  isPackaged: app.isPackaged,
  windowsStore: process.windowsStore,
})

if (process.platform === 'win32' && !distributionContext.isWindowsPackage) {
  app.setAppUserModelId(APP_ID)
}

// macOS shows the "Electron wants to use 'Motrix Safe Storage'" keychain
// prompt only when Chromium's OSCrypt touches the keychain AND the running
// binary's code signature doesn't match the keychain item's ACL — i.e. the
// ad-hoc-signed dev binary after an Electron upgrade. Signed release builds
// match their own ACL (and electronFuses.enableCookieEncryption is off), so
// end users never see it. There is no proper macOS runtime switch for this
// (use-mock-keychain is a test-only flag), so we intentionally do nothing
// here on darwin and rely on release signing.
// Linux differs: gnome-keyring/kwallet would prompt in production too. We no
// longer depend on the OS keychain (plugin secrets use the file-backed
// libsodium store), so force Chromium's basic password store to avoid the
// keyring prompt. `password-store=basic` is a documented production switch.
// See docs/specs/macos-keychain-and-signing.md.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('password-store', 'basic')
}

const platform = (() => {
  try {
    return createElectronPlatformServices(distributionContext)
  } catch (error) {
    if (error instanceof PortableProfileError) {
      dialog.showErrorBox(
        i18n.t('settings.portable.title'),
        i18n.t('settings.portable.startupError')
      )
      app.exit(1)
    }
    throw error
  }
})()
const portableProfile = getPortableProfile()
const rendererUrlPolicy = initializeRendererUrlPolicy({
  isPackaged: app.isPackaged,
  appPath: app.getAppPath(),
  devServerUrl: app.isPackaged ? null : process.env.VITE_DEV_SERVER_URL,
})

// Immutable startup capability must be available before onboarding or settings
// windows mount; late service registration can still be waiting on plugin IO.
registerTrustedIpcHandler(Queries.GetPortableMode, () => ({
  enabled: Boolean(portableProfile),
  dataDirectory: portableProfile?.dataDir,
}))
app.once('will-quit', () => ipcMain.removeHandler(Queries.GetPortableMode))

// ─── Logger ─────────────────────────────────────────────

const logDir = path.join(platform.userDataDir, 'logs')
setupLogger({ level: 'info', logDir, isDev: platform.isDev })
const log = getLogger('main')

// ─── Core Services ──────────────────────────────────────

const eventBus = new EventBus({
  onListenerError: (channel, err) =>
    log.warn({ err, channel }, 'event listener threw'),
})
const taskManager = new TaskManager()
let activeDownloadQueues: DownloadQueueManager | null = null
// Coalesces the per-commit TaskUpdated fan-out (see
// docs/superpowers/specs/2026-08-07-task-updated-emit-coalescing-design.md).
// Phase 1: only commitTaskUpdate routes through it, via the optional
// publishTaskUpdate/publishTaskUpdateNow deps handed to task actions below.
// The broadcast snapshot is projected through slimTasksForBroadcast
// (option E): static per-task tracker data stays in TaskManager and the
// per-task GetTaskDetail query, but leaves the hot full-list payload.
const taskUpdatePublisher = new TaskUpdatePublisher({
  taskManager: { getAll: () => slimTasksForBroadcast(taskManager.getAll()) },
  eventBus,
})
const publishTaskUpdate = () => taskUpdatePublisher.publish()
const publishTaskUpdateNow = () => taskUpdatePublisher.publishNow()
const statsAggregator = new StatsAggregator()
const speedHistoryStore = new SpeedHistoryStore()
const taskSpeedHistoryStore = new TaskSpeedHistoryStore()
const torrentParser = new TorrentParser()
let windowManager: WindowManager
let graphicsRuntime: ReturnType<typeof setupGraphicsRecovery> | undefined
let rendererRecovery:
  | ReturnType<typeof createRendererRecoveryRuntime>
  | undefined
let transferStats: TransferStatsRuntime | null = null
let taskActivityService: TaskActivityService | null = null
let taskInspectorActivityRuntime: TaskInspectorActivityRuntime | null = null

function requireTaskActivityService(): TaskActivityService {
  if (!taskActivityService) {
    throw new Error('TaskActivityService is not initialized')
  }
  return taskActivityService
}

eventBus.on(Events.TaskUpdated, (...args) => {
  const tasks = args[0]
  if (Array.isArray(tasks)) {
    taskSpeedHistoryStore.append(tasks as readonly DownloadTask[])
  }
})

const settingsPath = path.join(platform.userDataDir, 'settings.json')
log.info({ settingsPath }, 'resolved settings path')
const settingsSnapEnvironment =
  process.platform === 'linux'
    ? resolvePackagedLinuxSnapEnvironment({
        platform: 'linux',
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        env: process.env,
      })
    : null
const settingsFlatpakEnvironment =
  process.platform === 'linux' &&
  isPackagedLinuxFlatpak({
    platform: 'linux',
    isPackaged: app.isPackaged,
    env: process.env,
  })
const defaultSaveDirOptions = portableProfile
  ? { defaultSaveDir: portableProfile.downloadsDir }
  : resolveDefaultSaveDirOptions({
      snapEnvironment: settingsSnapEnvironment,
      getSystemDownloadsDir: () => app.getPath('downloads'),
      getHomeDir: homedir,
      ensureDirectory: (directory) => mkdirSync(directory, { recursive: true }),
      onSystemDownloadsDirError: (error, fallbackDir) =>
        log.warn(
          { err: error, fallbackDir },
          'system downloads directory unavailable; using home fallback'
        ),
    })
const cliToolService = new CliToolService({
  manualOnlyReason: portableProfile ? CliToolReason.Portable : undefined,
  directInstallSupported:
    !portableProfile &&
    !settingsFlatpakEnvironment &&
    settingsSnapEnvironment === null,
})
const settingsManager = new SettingsManager(settingsPath, {
  defaultByteUnitSystem: resolveByteUnitSystem(
    DEFAULT_BYTE_UNIT_PREFERENCE,
    process.platform
  ),
  liquidGlassEffectDefault: shouldEnableLiquidGlassByDefault({
    isDev: platform.isDev,
  }),
  ...defaultSaveDirOptions,
  onChange: (old, updated) => {
    if (old.app.hardwareAcceleration !== updated.app.hardwareAcceleration) {
      graphicsRuntime?.recovery.preferenceChanged(
        updated.app.hardwareAcceleration
      )
    }
    dispatchSettingsChangedEvents(old, updated, {
      eventBus,
      geoipManager,
      speedLimitController,
    })
    if (
      windowManager &&
      process.platform === 'darwin' &&
      old.app.liquidGlassEffect !== updated.app.liquidGlassEffect
    ) {
      setTimeout(() => windowManager?.recreate('main'), 100)
    }
    if (
      windowManager &&
      (old.app.lightweightMode !== updated.app.lightweightMode ||
        old.app.runMode !== updated.app.runMode)
    ) {
      // Let the settings IPC response reach its renderer before a newly
      // enabled policy is allowed to release any hidden window.
      setTimeout(() => windowManager?.reconcileWindowRetention(), 100)
    }
  },
})
const appliedDownloadProxyPolicy = new AppliedDownloadProxyPolicy()

// ─── aria2 Infrastructure ───────────────────────────────

const transport = new WebSocketTransport()
const protocol = new JsonRpcProtocol(transport)
const processManager = new Aria2ProcessManager({
  ownershipFilePath: path.join(platform.userDataDir, 'aria2-owner.json'),
})

log.info({ extraDir: platform.extraResourceDir }, 'resolved extra directory')

const configBuilder = new Aria2ConfigBuilder(
  path.join(platform.extraResourceDir, 'aria2.conf'),
  platform.userDataDir,
  {
    supervisorPid: process.pid,
    ...(portableProfile
      ? { persistenceDirectory: portableEngineStateDirectory(portableProfile) }
      : {}),
  }
)
const trustStore = new Aria2TrustStore(platform.userDataDir)

// ─── Database ───────────────────────────────────────────

const motrixDb = new MotrixDatabase(
  path.join(platform.userDataDir, 'motrix.db')
)

// Delivers durably-persisted terminal/diagnosis occurrences to in-process
// consumers (timeline, failure log, notification center); registered
// inside startEngineAndRestore() below, at the "occurrence consumer
// registration" marker. See the notificationCenter construction comment
// in initializeMainProcess (Phase 2) for the full must-reach
// registration/drain ordering rationale.
const occurrenceDispatcher = new OccurrenceDispatcher({
  listUndispatched: () => motrixDb.listUndispatchedOccurrences(),
  markDispatched: (occurrenceId) =>
    motrixDb.markOccurrenceDispatched(occurrenceId),
  log,
})

// ─── Task lifecycle helpers ─────────────────────────────

const finalNamePicker = new FinalNamePickerImpl()
const torrentMetaStore = new TorrentMetaStoreImpl(
  path.join(platform.userDataDir, 'torrents')
)
const mediaMetaStore = new MediaMetaStoreImpl(
  path.join(platform.userDataDir, 'media')
)
const fileCleanupService = new FileCleanupServiceImpl({
  removePathRecursive: (absPath) =>
    removeTaskPath(absPath, settingsManager.getApp().fileDeletionMode),
})

// ─── Late-Initialized (assigned in app.on('ready')) ─────

let rpcClient: Aria2RpcClient
let supervisor: EngineSupervisor
let pluginHttpClient: PluginHttpClient | undefined
let proxyBridge: ProxyBridgeManager
let speedLimitController: SpeedLimitController
let handoffJournal: DownloadHandoffJournal | undefined
let sessionManager: SessionManager
let completedEngineTaskCleanup: CompletedEngineTaskCleanup
let pollingScheduler: PollingScheduler
let aria2Adapter: Aria2Adapter
// Constructed in Phase 2 below (F4); see that construction site's comment
// for the full must-reach registration/drain ordering rationale.
let notificationCenter: NotificationCenter
// Constructed and registered in startEngineAndRestore; its task retry is
// late-bound by buildCommandHandlers to the ReAddTasks deps bundle.
let dnsFallbackConsumer: DnsFallbackConsumer | undefined
let recoveryService: TaskRecoveryServiceImpl | undefined
let dnsFallbackRetry: ((taskId: string) => Promise<unknown>) | undefined
let trayHandle: ReturnType<typeof setupTray> | null = null
let natManager: NatManager | null = null
let stopNatDiagnostics: (() => Promise<void>) | null = null
let trackerManager: TrackerManager | null = null
let menuManager: MenuManager | null = null
let osNotificationBridge: { dispose(): void } | null = null
let geoipManager: GeoIPManager | null = null
let pluginHost: PluginHost | null = null
let pluginHookRuntime: PluginHookRuntime | null = null
let hookAuditLog: HookAuditLog | null = null
let hookOrchestrator: HookOrchestrator | null = null
let durableFinalizeRuntime: DurableFinalizeRuntime | null = null
let finalizeFilesystemAdapter: NativeFinalizeFilesystemAdapter | null = null
let postDeliveryAbortController: AbortController | null = null
let postDeliveryLoop: Promise<void> | null = null
let devWatcherHandle: { close(): Promise<void> } | null = null
let bridgeManager: BridgeManager | null = null
let magnetTracker: MagnetTracker | null = null
let pageTransfers: PageTransfers | undefined
let mediaSelections: MediaSelectionQueue | undefined
let segmentClient: Aria2SegmentClient | null = null
let disposeIpcIngress: (() => void) | null = null
let legacyImportService: LegacyImportService | null = null
let legacyBtActivationService: LegacyBtActivationService | null = null
let legacyHttpActivationService: LegacyHttpActivationService | null = null
let pendingDisclaimerGate: DisclaimerGate | null = null
const mainProcessWork = new MainProcessWorkCoordinator()
const pollingNotificationUnsubscribers: Array<() => void> = []
// Media (hls/dash/mux) segment downloads run on the shared aria2 daemon and
// write under this root. The poll loop suppresses minting DownloadTasks for any
// row whose dir is here — a gid-timing-independent backstop against the
// segment-gid add/remove races that otherwise leak phantom "seg" tasks.
let mediaTmpRoot: string | null = null
let resolvedApplicationLocale: SupportedLocale = DEFAULT_LOCALE

// ─── Cleanup (shared by exception handler & quit) ───────

let cleanupPromise: Promise<void> | null = null

function performCleanup(): Promise<void> {
  // Fence engine exit handling before the first await. Windows may terminate
  // aria2 as soon as session end begins, before graceful cleanup reaches it.
  supervisor?.prepareForShutdown()

  // Release a first-run bootstrap waiting for legal consent before asking the
  // work coordinator to drain that bootstrap. This must happen synchronously
  // or declining/closing the disclaimer can deadlock shutdown.
  pendingDisclaimerGate?.cancel()
  pendingDisclaimerGate = null

  if (cleanupPromise) return cleanupPromise
  cleanupPromise = (async () => {
    const safely = async (
      label: string,
      action: () => void | Promise<void>
    ) => {
      try {
        await action()
      } catch (err) {
        log.warn({ err, label }, 'cleanup step failed')
      }
    }

    // Disable native menu ingress in the same synchronous shutdown turn.
    // Stale Electron MenuItem references are still guarded by mainProcessWork.
    menuManager?.disable()

    // Removing existing handlers and gating bootstrap/IPC must happen in the
    // same turn. Awaiting the synchronous removal first would yield a microtask
    // in which a Phase 2 continuation could install handlers after removal.
    const ingressClose = safely('ipc-ingress', () => disposeIpcIngress?.())
    disposeIpcIngress = null

    // Gate the ready bootstrap, IPC, startup restore, and detached shell work
    // synchronously. Cancellation-capable teardown must begin before awaiting
    // the drain: startup can be blocked on the engine/plugin/session that only
    // those teardown operations can release.
    void legacyBtActivationService?.drain()
    void legacyHttpActivationService?.drain()
    const acceptedWorkDrain = mainProcessWork.stopAndDrain()
    postDeliveryAbortController?.abort()
    await ingressClose
    const cancellationDrain = Promise.all([
      safely('download-queues', () => activeDownloadQueues?.stop()),
      safely('polling', () => pollingScheduler?.stopAndDrain()),
      safely('completed-engine-tasks', () =>
        completedEngineTaskCleanup?.stopAndDrain()
      ),
      // Accepted bridge requests may be waiting for engine readiness.
      // Let them drain in parallel with engine shutdown.
      safely('bridge', () => bridgeManager?.stop()),
      safely('rpc-notifications', () => {
        for (const unsubscribe of pollingNotificationUnsubscribers.splice(0)) {
          unsubscribe()
        }
        aria2Adapter?.dispose()
      }),
      safely('dev-watcher', async () => {
        const handle = devWatcherHandle
        devWatcherHandle = null
        await handle?.close()
      }),
      safely('plugin-network', () => pluginHttpClient?.close()),
      safely('plugin-host', async () => {
        await postDeliveryLoop
        postDeliveryLoop = null
        postDeliveryAbortController = null
        pluginHookRuntime = null
        const host = pluginHost
        try {
          await hookAuditLog?.drain()
        } finally {
          hookAuditLog = null
          hookOrchestrator = null
          pluginHost = null
          await host?.shutdown()
        }
      }),
      safely('media-selections', () => mediaSelections?.stopAndDrain()),
      safely('magnet', () => magnetTracker?.stopAndDrain()),
      safely('speed-limit', () => speedLimitController?.stop()),
      safely('geoip', () => geoipManager?.stop()),
      safely('nat', async () => {
        await stopNatDiagnostics?.()
        await natManager?.stop()
      }),
    ])
    // The bridge and the desktop share this coordinator. Its cancellation
    // removes aria2 rows and needs RPC until those removals finish.
    const mediaDrain = safely('media-transfers', () =>
      pageTransfers?.coordinator.stopAndDrain()
    )
    // Tracker edits pause active tasks while changing bt-tracker. Drain their
    // unconditional resume compensation while both Session persistence and
    // engine RPC are still available.
    await safely('tracker', () => trackerManager?.stopAndDrain())
    await mediaDrain
    await Promise.all([
      cancellationDrain,
      safely('session', () => sessionManager?.stopAndDrain()),
      safely('engine', () => supervisor?.stop()),
    ])
    await safely('finalize-filesystem', async () => {
      const adapter = finalizeFilesystemAdapter
      finalizeFilesystemAdapter = null
      durableFinalizeRuntime = null
      await adapter?.dispose()
    })
    await safely('proxy-bridge', () => proxyBridge?.close())
    await safely('main-process-work', () => acceptedWorkDrain)
    await safely('task-inspector-activity', () =>
      taskInspectorActivityRuntime?.dispose()
    )
    await safely('transfer-stats', () => {
      if (!transferStats) return
      const flushed = transferStats.dispose()
      transferStats = null
      if (!flushed) {
        log.warn('transfer statistics final checkpoint failed')
      }
    })
    await safely('legacy-bt-activation', () =>
      legacyBtActivationService?.drain()
    )
    await safely('legacy-http-activation', () =>
      legacyHttpActivationService?.drain()
    )
    await safely('legacy-import', () => legacyImportService?.drain())
    await safely('database', () => {
      if (motrixDb?.database.open) motrixDb.close()
    })
  })()
  return cleanupPromise
}

// ─── Window Manager & Protocol (must register before ready) ─

function loadWindowUrl(win: BrowserWindow, route: string) {
  const [pathname = '', query = ''] = route.split('?')
  const params = new URLSearchParams(query)
  params.set('locale', resolvedApplicationLocale)
  const localizedRoute = `${pathname}?${params.toString()}`
  return rendererUrlPolicy.loadWindow(win, localizedRoute)
}

// Durable UI intents are released only when the actual consumer is mounted.
function dispatchWhenReady(
  win: BrowserWindow,
  channel: string,
  payload: unknown,
  resolvePayload?: () => unknown
) {
  const id = (
    ['main', 'add-task', 'onboarding', 'create-torrent'] as const
  ).find((id) => windowManager?.get(id) === win)
  if (!id || win.isDestroyed()) return
  if (rendererRecovery?.intents.deliver(id, channel, payload, resolvePayload))
    return
  // Snapshot notifications have a query-on-mount consumer and need no replay.
  win.webContents.send(channel, resolvePayload ? resolvePayload() : payload)
}

// Notifications and protocol links share the same last-moment availability
// check, including the wait for a released main window to finish loading.
function navigateToTask(taskId: string) {
  runShellAsyncWork('task navigation', async () => {
    // A cold-start link can arrive before the persisted tasks are restored.
    await mainProcessWork.waitForStartup()
    if (!mainProcessWork.isAccepting()) return
    const win = windowManager?.get('main')
    if (!win || win.isDestroyed()) return
    dispatchWhenReady(win, Events.NavigateTo, ALL_DOWNLOADS_ROUTE, () =>
      resolveTaskRoute(taskId, taskManager.getById(taskId)?.status)
    )
  })
}

let protocolNoticeActive = false

const protocolManager = createProtocolManager({
  onShowMain: () => windowManager?.show('main'),
  onNavigate: (route) => {
    if (!windowManager) return
    windowManager.show('main')
    const win = windowManager.get('main')
    if (!win || win.isDestroyed()) return
    dispatchWhenReady(win, Events.NavigateTo, route)
  },
  onNotice: (notice) => {
    // Native feedback also works before the renderer subscribes. Coalesce
    // repeated external clicks while a notice is already on screen.
    if (protocolNoticeActive) return
    protocolNoticeActive = true
    runShellAsyncWork('protocol notice', async () => {
      try {
        if (!mainProcessWork.isAccepting()) return
        windowManager?.show('main')
        await dialog.showMessageBox({
          type: 'info',
          title: i18n.t('protocol.title'),
          message: i18n.t(`protocol.${notice}`),
        })
      } finally {
        protocolNoticeActive = false
      }
    })
  },
  settingsManager,
  torrentParser,
  // In an AppImage, appimage-integration owns the scheme defaults; don't let
  // Electron's setAsDefaultProtocolClient race it (see ProtocolManagerDeps).
  isAppImage: process.platform === 'linux' && Boolean(process.env.APPIMAGE),
  // External URL clicks (magnet/http(s)/ftp and
  // motrix://new-task?uri=...) open add-task with Links prefilled.
  onOpenAddTask: (params) => {
    if (!windowManager) return
    windowManager.show('add-task')
    const win = windowManager.get('add-task')
    if (!win || win.isDestroyed()) return
    dispatchWhenReady(win, Events.SetAddTaskMode, params)
  },
  // .torrent file association (and queue increments) ship a parsed
  // TorrentMeta to the add-task window — too rich for AddTaskUrlParams,
  // so this routes through ProtocolTorrentFile with the same
  // wait-for-ready guarantee.
  deliverToAddTask: (channel, payload) => {
    if (!windowManager) return
    windowManager.show('add-task')
    const win = windowManager.get('add-task')
    if (!win || win.isDestroyed()) return
    dispatchWhenReady(
      win,
      channel,
      payload,
      channel === Events.ProtocolTorrentFile
        ? () => protocolManager.getCurrentTorrentSnapshot()
        : undefined
    )
  },
  // motrix://plugins/<id> — navigation-only by contract
  // (.claude/rules/plugin-registry.md): open the marketplace detail route in
  // the main window. Dispatching directly (not via eventBus) keeps cold-start
  // deeplinks independent of setupEventForwarding registration order, and
  // NavigateTo is replay-buffered in the preload for the pre-subscribe gap.
  onOpenPluginDetail: (pluginId) => {
    if (!windowManager) return
    windowManager.show('main')
    const win = windowManager.get('main')
    if (!win || win.isDestroyed()) return
    dispatchWhenReady(win, Events.NavigateTo, `/plugins/${pluginId}`)
  },
  onOpenTaskDetail: (taskId) => {
    if (!windowManager) return
    windowManager.show('main')
    navigateToTask(taskId)
  },
})

setupExceptionHandler({
  isDev: platform.isDev,
  getWindow: () => windowManager?.get('main') ?? null,
  onFatalError: performCleanup,
})

const launcher = setupLauncher({
  onProtocolUrl: (url) => protocolManager.handle(url),
  onTorrentFile: (filePath) => {
    protocolManager.handleTorrentFile(filePath)
  },
  onShowWindow: () => {
    windowManager?.show('main')
  },
})

// Run synchronously before ready, after the launcher owns this profile.
// SettingsManager loads asynchronously after ready, which is too late for
// Electron's hardware acceleration switch.
if (app.hasSingleInstanceLock()) {
  graphicsRuntime = setupGraphicsRecovery(platform.userDataDir, settingsPath)
}

function runShellAsyncWork(
  label: string,
  operation: () => Promise<void>
): void {
  if (!mainProcessWork.isAccepting()) return
  void mainProcessWork
    .run(async () => {
      if (!mainProcessWork.isAccepting()) return
      await operation()
    })
    .catch((err) => {
      // stopAndDrain can win the small isAccepting() → run() race.
      if (
        !mainProcessWork.isAccepting() &&
        err instanceof Error &&
        err.message === 'AsyncWorkTracker is stopped'
      ) {
        return
      }
      log.warn({ err, label }, 'detached shell work failed')
    })
}

// ─── Polling Callback ───────────────────────────────────

function createMainPolledTasksHandler() {
  return createPolledTasksHandler({
    supervisor,
    rpcClient,
    taskManager,
    sessionManager,
    occurrenceDispatcher,
    persistTask,
    persistTaskWithOccurrence,
    publishTaskUpdate,
    log,
    retireMetadataGid: (gid) => {
      runShellAsyncWork('followed magnet metadata eviction', async () => {
        try {
          if (!mainProcessWork.isAccepting()) return
          await aria2Adapter.removeDownloadResult(gid)
        } catch (err) {
          log.warn(
            { err, gid },
            'failed to remove followed magnet metadata result'
          )
        }
      })
    },
    shouldSkipRawTask: (raw) =>
      shouldSkipForPendingMagnetMetadata(raw, magnetTracker) ||
      Boolean(segmentClient?.isSegmentGid(raw.gid)) ||
      Boolean(mediaTmpRoot && raw.dir.startsWith(mediaTmpRoot)),
    observeCompletedCleanup: async (translated) =>
      Boolean(await completedEngineTaskCleanup?.observe(translated)),
    runTaskMutation: (taskIds, operation) =>
      taskInspectorActivityRuntime
        ? taskInspectorActivityRuntime.runTaskMutation(taskIds, operation)
        : operation(),
    createParent: async (discoveredTask, persistParent) => {
      if (taskInspectorActivityRuntime) {
        await taskInspectorActivityRuntime.parentTaskCreated(
          discoveredTask,
          persistParent
        )
      } else {
        await persistParent()
      }
    },
    recordAuthoritativeReconnectAnchors: async (tasks) => {
      await taskInspectorActivityRuntime?.recordAuthoritativeReconnectAnchors(
        tasks
      )
    },
    recordSamples: (tasks) => {
      taskInspectorActivityRuntime?.recordSamples(tasks)
    },
    onExistingStatusChanged: (existing, merged, outcome) => {
      if (
        outcome === 'not-terminal' &&
        shouldTriggerTransitionSave(existing.status, merged.status)
      ) {
        void sessionManager
          .requestSave()
          .catch((err) =>
            log.warn({ err, taskId: existing.id }, 'transition save failed')
          )
      }
      if (
        !hasLegacyImport(existing) &&
        shouldEvictFromEngine(
          existing.status,
          merged.status,
          existing.type,
          existing
        )
      ) {
        runShellAsyncWork('terminal engine eviction', async () => {
          try {
            await sessionManager.requestSave()
            if (!mainProcessWork.isAccepting()) return
            await aria2Adapter.removeDownloadResult(merged.engineTaskId)
          } catch (err) {
            log.warn(
              { err, taskId: existing.id, gid: merged.engineTaskId },
              'terminal engine eviction failed'
            )
          }
        })
      }
    },
    onTaskFilesAvailable: (taskId, engineTaskId) => {
      runShellAsyncWork('task-files sync', () =>
        syncTaskFilesIfIncomplete(taskId, engineTaskId)
      )
    },
  })
}

async function syncTaskFilesIfIncomplete(
  taskId: string,
  engineTaskId: string
): Promise<void> {
  try {
    const persisted = motrixDb.getTaskFiles(taskId)
    // Magnet confirmation persists selected indices immediately, before the
    // replacement aria2 task has exposed real paths. Treat those placeholder
    // rows as missing so the first authoritative file list replaces them.
    if (persisted.length > 0 && persisted.every((file) => file.path !== '')) {
      return
    }
    // task_files has FK on task_metadata.motrix_id. The metadata row is
    // written by the periodic SessionManager.save() (15s default) — for
    // a freshly-created task, polling fires the file sync each tick from
    // T0 onwards, but the metadata row only lands at T0+15s at the
    // earliest. Until then any insert into task_files trips
    // SQLITE_CONSTRAINT_FOREIGNKEY. Bail out quietly here; the next tick
    // after the first auto-save flush will succeed.
    if (motrixDb.getTask(taskId) === null) return
    const live = await aria2Adapter.getTaskFiles(engineTaskId)
    if (!mainProcessWork.isAccepting()) return
    if (live.length === 0) return
    motrixDb.replaceTaskFiles(
      taskId,
      live.map((f) => ({
        fileIndex: f.index,
        path: f.path,
        size: f.size,
        selected: f.selected,
      }))
    )
    eventBus.emit(Events.TaskFilesUpdated, { taskId })
  } catch (err) {
    log.warn({ err, taskId }, 'task_files initial sync failed')
  }
}

function rebaseTaskFilePaths(
  taskId: string,
  sourceRoot: string,
  finalRoot: string
): void {
  const rows = motrixDb.getTaskFiles(taskId)
  let changed = false
  const rebased = rows.map((row) => {
    if (!row.path) return row
    const relative = path.relative(sourceRoot, row.path)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return row
    changed = true
    return {
      ...row,
      path: relative === '' ? finalRoot : path.join(finalRoot, relative),
    }
  })
  if (!changed) return
  motrixDb.replaceTaskFiles(taskId, rebased)
  eventBus.emit(Events.TaskFilesUpdated, { taskId })
}

// ─── Task persistence / finalize wiring ─────────────────

/**
 * `finalizeTask` and `TaskRecoveryService` expect a `taskManager` with
 * per-task `persist(task)` semantics. Our real `TaskManager` is
 * in-memory; durable persistence runs through `SessionManager.save()`
 * in batch. The shim writes the task back into `TaskManager` so polling
 * and subsequent reads see the mutation, and relies on the session
 * auto-save loop to flush to sqlite. Callers never await sqlite I/O on
 * the hot path.
 */
// Update the in-memory task and flush to motrix.db. finalizeTask /
// TaskRecoveryService call this on discrete state changes (completion, reseed,
// error, adopt), so persistence must NOT depend on the periodic auto-save —
// especially now that the auto-save is gated off while the engine is idle, and
// Downloading→Completed is not in TRANSITION_SAVE_PAIRS. This is also the
// hard durability barrier before rename/reseed side effects: saveTask() is
// serialized and rejects on SQLite failure, whereas requestSave() deliberately
// logs-and-resolves for fire-and-forget UI/polling snapshots.
function persistTask(task: DownloadTask): Promise<void> {
  return sessionManager.persistTask(task)
}

/**
 * Same durable barrier as `persistTask`, but additionally appends the task's
 * terminal occurrence (when non-null) to the outbox in the SAME SQLite
 * transaction. Passed as `persistTaskWithOccurrence` to every commit path
 * that can reach Completed/Error (finalize, recovery, magnet tracker, the
 * generic task-action deps) INSTEAD OF `persistTask`.
 */
function persistTaskWithOccurrence(
  task: DownloadTask,
  occurrence: TaskOccurrence | null
): Promise<void> {
  if (occurrence && pluginHookRuntime) {
    return pluginHookRuntime.persistTerminal(task, occurrence)
  }
  return sessionManager.persistTaskWithOccurrence(task, occurrence)
}

/**
 * Settings shim exposing the `{ bt: { seedTime, seedRatio } }` shape
 * `finalizeTask` expects. Reads the live `EngineSettings` so user
 * changes via the Settings UI are honored on every reseed (the
 * function is invoked per-finalize, not memoized).
 *
 * Units match aria2's RPC contract: `seedTime` is minutes, `seedRatio`
 * is a unit-less share ratio.
 */
function buildFinalizeDeps(adapter: Aria2Adapter) {
  return createFinalizeDepsFactory({
    taskManager,
    persistTask,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    publishTaskUpdate,
    publishTaskUpdateNow,
    adapter,
    fs: { renameAtomic, removePathRecursive },
    torrentMetaStore,
    rebaseTaskFilePaths,
    settingsManager,
    eventBus,
    getActivityRecorder: requireTaskActivityService,
    getHookRuntime: () => {
      if (!hookAuditLog || !hookOrchestrator) {
        throw new Error('plugin hook orchestrator is unavailable')
      }
      if (!durableFinalizeRuntime) {
        throw new Error('durable finalize runtime is unavailable')
      }
      return {
        orchestrator: hookOrchestrator,
        auditLog: hookAuditLog,
        pluginHookRuntime,
        durableFinalizeRuntime,
      }
    },
    recordTransition: (input: RuntimeTransitionInput) =>
      taskInspectorActivityRuntime?.recordTransition(input),
    runTaskMutation: (taskIds, operation) =>
      taskInspectorActivityRuntime
        ? taskInspectorActivityRuntime.runTaskMutation(taskIds, operation)
        : operation(),
    log,
    finalNamePicker,
    // 兼容符号链接保存目录（如 macOS 将 ~/Downloads 软链至外置盘）的存量任务落盘
    normalizeCommitRequest: canonicalizeFinalizeCommitRequest,
  })()
}

// ─── Engine Start & Session Restore ─────────────────────

// Resolved once the startup sequence (engine start → SessionManager.restore()
// → TaskRecoveryService → event/polling wiring) has fully settled — on both
// success AND failure paths (see the .finally at the call site, which is the
// only resolver). createTask paths (UI IPC + bridge submits) await this
// before dispatching to the engine: a create that races restore() puts its
// gid into aria2, restore's clear() then wipes the freshly-registered task,
// and Pass 1 re-adopts the gid as an engine orphan — name keeps the `.motrix`
// placeholder, source flips to 'user', sourceMeta is lost, and the taskId
// already acked to the extension points at a task that no longer exists.
async function startEngineAndRestore(
  sessionSaveInterval: number,
  adapter: Aria2Adapter
) {
  log.info({ binaryPath: platform.aria2BinaryPath }, 'resolved aria2 binary')

  // Engine-incident notifications (Task 13): wired BEFORE supervisor.start()
  // — same must-reach ordering as the occurrence consumers registered
  // below; see the notificationCenter construction comment in
  // initializeMainProcess (Phase 2) for the full rationale. Grace-clean
  // stale engine-scoped ledger rows FIRST (no replay source for an
  // EngineFailurePayload survives a boot — its incidentId is only unique
  // within the boot that produced it), THEN subscribe.
  dnsFallbackConsumer = createDnsFallbackConsumer({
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
  registerCoreRuntimeSubscribers({
    motrixDb,
    eventBus,
    notificationCenter,
    occurrenceDispatcher,
    taskManager,
    log,
    recordInspectorOccurrence: (occ) =>
      taskInspectorActivityRuntime?.recordOccurrence(occ),
    dnsFallbackConsumer,
  })

  const pluginStartup = new PluginRuntimeStartupCoordinator()
  await pluginStartup.recoverFinalize(async () => {
    if (!durableFinalizeRuntime) {
      throw new Error('durable finalize runtime is unavailable')
    }
    await durableFinalizeRuntime.recoverAll()
  })

  // Shutdown may have already stopped the engine while recovery was pending.
  if (!mainProcessWork.isAccepting()) return
  try {
    await supervisor.start(platform.aria2BinaryPath)
  } catch (err) {
    log.error({ err }, 'engine start failed')
    // F5: must-reach drain — see the notificationCenter construction
    // comment in initializeMainProcess (Phase 2) for the full rationale.
    await occurrenceDispatcher.drainAtStartup()
    return
  }

  if (supervisor.getState() !== EngineState.Ready) {
    log.error(
      { state: supervisor.getState(), error: supervisor.getLastError() },
      'engine not ready, skipping session restore'
    )
    // F5: same must-reach guarantee as the start()-throw branch above.
    await occurrenceDispatcher.drainAtStartup()
    return
  }

  try {
    await appliedDownloadProxyPolicy.runWithSnapshot(
      async (_snapshot, lease) => {
        if (handoffJournal) {
          const directories = createDownloadDirectories({
            getSettings: () => settingsManager.getApp(),
          })
          for (const taskId of handoffJournal.pendingActivations()) {
            try {
              await activateDesktopHandoff(
                handoffJournal,
                motrixDb,
                adapter,
                taskId,
                directories.resolveSelection
              )
            } catch {
              log.warn(
                { taskId },
                'download handoff activation remains pending'
              )
            }
          }
        }
        await legacyBtActivationService?.recover()
        await legacyHttpActivationService?.recover()
        await sessionManager.restore(
          lease.assertCurrent,
          (snapshot) => completedEngineTaskCleanup.observe(snapshot),
          readHandoffActivationOwners(motrixDb)
        )
        await sessionManager.recoverLegacyTaskLost(lease.assertCurrent)
      }
    )

    // Plan B: re-prime MagnetTracker's in-memory cache from the
    // restored db state so polling skips magnet metadata GIDs and
    // quarantine tombstones survive across restart.
    magnetTracker?.primeFromDatabase()

    // Backfill task_files for restored BT tasks that never had a chance
    // to sync (legacy tasks created before the auto-sync trigger landed,
    // or tasks where the prior session crashed before the trigger ran).
    // Fire-and-forget per task — TaskFilesUpdated events refresh the UI
    // when each completes; we don't block startup.
    for (const task of taskManager.getAll()) {
      if (!task.bt) continue
      if (task.fileCount === 0) continue
      runShellAsyncWork('startup task-files sync', () =>
        syncTaskFilesIfIncomplete(task.id, task.engineTaskId)
      )
    }

    // Run startup recovery BEFORE polling/event subscriptions open.
    // TaskRecoveryService scans tasks whose `transitionPhase !== Idle`
    // (or `status === Finalizing`) and replays the correct recovery
    // action (rename, reseed, adopt, mark completed/error) so the
    // renderer observes a self-healed state as soon as updates start
    // flowing. See design spec §6.6.
    const finalizeDepsFactory = () => buildFinalizeDeps(adapter)
    recoveryService = createCoreRecoveryService({
      canRecoverAutomatically: (task) =>
        !portableProfile ||
        task.errorDetailKey !== 'task.recovery.startup.portableExternalPath',
      hasPendingFinalization: async (taskId) =>
        (await durableFinalizeRuntime?.hasPendingFinalization(taskId)) ?? false,
      taskManager,
      persistTask,
      persistTaskWithOccurrence,
      occurrenceDispatcher,
      db: motrixDb,
      adapter,
      buildFinalizeDeps: finalizeDepsFactory,
      activityRecorder: requireTaskActivityService(),
      recordTransition: (input: RuntimeTransitionInput) =>
        taskInspectorActivityRuntime?.recordTransition(input),
      runTaskMutation: (taskIds, operation) =>
        taskInspectorActivityRuntime
          ? taskInspectorActivityRuntime.runTaskMutation(taskIds, operation)
          : operation(),
      log,
    })

    const recoveredAnchorOrigins =
      taskInspectorActivityRuntime?.captureRecoveredAnchorOrigins(
        taskManager.getAll()
      )
    const report = await recoveryService.recoverOnStartup()
    if (taskInspectorActivityRuntime && recoveredAnchorOrigins) {
      await taskInspectorActivityRuntime.recordRecoveredAnchors(
        taskManager.getAll(),
        recoveredAnchorOrigins
      )
    }
    log.info(
      { report, restoredTaskCount: taskManager.getAll().length },
      'startup_recovery_done'
    )
    if (report.warnings.length > 0 || report.errors.length > 0) {
      eventBus.emit(Events.ToastShow, {
        key: 'task.recovery.toast',
        params: { count: report.totalScanned },
      })
    }

    // Shutdown may have gated work while restore/recovery was awaiting SQLite
    // or filesystem operations. Do not install fresh producers after cleanup
    // already unsubscribed and stopped polling; the tracked startup promise
    // still settles so accepted queries can drain before Activity/DB teardown.
    if (!mainProcessWork.isAccepting()) return

    // The renderer can mount before Phase 3 starts and its first ListTasks IPC
    // can either wait on this restore or race handler registration entirely.
    // Publish the authoritative post-recovery snapshot as well as releasing
    // the query barrier so both paths converge on the restored task list.
    // publishNow: startup's first paint must not wait out the window.
    publishTaskUpdateNow()
    // Queues start only now: an unrestored task list would look empty.
    await activeDownloadQueues?.start()

    const activePluginHookRuntime = pluginHookRuntime
    if (!activePluginHookRuntime) {
      throw new Error('plugin hook runtime is unavailable')
    }
    pluginStartup.markTasksRecovered()
    await pluginStartup.drainBeforeProducers({
      drainOccurrences: () => occurrenceDispatcher.drainAtStartup(),
      recoverAndDrainPostDeliveries: () =>
        activePluginHookRuntime.recoverAndDrain(),
    })
    if (!postDeliveryLoop) {
      const controller = new AbortController()
      postDeliveryAbortController = controller
      postDeliveryLoop = activePluginHookRuntime.scheduler
        .start(controller.signal)
        .catch((err) => {
          if (!controller.signal.aborted) {
            log.error({ err }, 'plugin post-delivery scheduler stopped')
          }
        })
    }

    // Subscribe to engine completion events so newly-finished tasks
    // are finalized (rename `.motrix` → final name; BT re-adds with
    // `bt-seed-unverified=true`). These trigger AFTER recovery so
    // in-flight finalizes from a previous run are settled first and
    // we don't race a second finalize on the same task.
    pluginStartup.openProducers(() => {
      const unsubs = bindEngineCompletionAndPolling({
        adapter,
        rpcClient,
        pollingScheduler,
        taskManager,
        buildFinalizeDeps: finalizeDepsFactory,
        runShellAsyncWork,
        log,
        handleLegacyHttpComplete: async (task) => {
          if (!hasLegacyImport(task) || task.type !== TaskType.Http)
            return false
          await completedEngineTaskCleanup.observe({
            ...task,
            status: TaskStatus.Completed,
          })
          return true
        },
      })
      pollingNotificationUnsubscribers.push(...unsubs)

      sessionManager.startAutoSave(sessionSaveInterval * 1000)
      eventBus.on(Events.EngineActiveChanged, (active) => {
        sessionManager.setEngineActive(Boolean(active))
      })

      pollingScheduler.start()
    })
  } catch (err) {
    log.error({ err }, 'post-engine setup failed')
  }
}

// ─── Startup Sequence ───────────────────────────────────

async function initializeMainProcess(): Promise<void> {
  // ── Phase 1: Show window ASAP ─────────────────────────────
  // Only the minimum work needed before the window can open:
  // settings (for window bounds/run mode) and WindowManager.

  if (portableProfile) {
    if (!app.hasSingleInstanceLock()) return
    try {
      await relocatePortableProfile(portableProfile, motrixDb.database)
    } catch (error) {
      throw new PortableProfileError('Portable startup recovery failed', {
        cause: error,
      })
    }
  }
  await settingsManager.load()
  if (graphicsRuntime?.recovery.recoveredAtStartup) {
    await settingsManager.update({ app: { hardwareAcceleration: false } })
    graphicsRuntime.recovery.completeRecovery()
  }
  pluginHttpClient = new PluginHttpClient(() => settingsManager.getProxy())
  if (!mainProcessWork.isAccepting()) return

  let pluginLocaleTargets: {
    registry: PluginRegistry
    capabilityHost: { setLocale(locale: SupportedLocale): void }
  } | null = null
  let localeContextStore: ContextStore | null = null
  const localeCoordinator = new LocaleCoordinator({
    initialLocale: resolvedApplicationLocale,
    onAppliedLocale: (locale) => {
      // Window routes expose only a fully-published locale. A window created
      // during prepare starts on the previous locale and converges through
      // the buffered LocaleChanged event after commit.
      resolvedApplicationLocale = locale
    },
    applyLocale: async (locale, isCurrent) => {
      const targets = pluginLocaleTargets
      if (targets) {
        await targets.registry.setHostLanguageTransaction(locale, {
          beforeCommit: async () => {
            await applyMainLocale(locale)
          },
          commitHostLocale: () => {
            targets.capabilityHost.setLocale(locale)
          },
          rollbackHostLocale: async (previousLanguage) => {
            targets.capabilityHost.setLocale(previousLanguage)
            await applyMainLocale(previousLanguage)
          },
          shouldCommit: isCurrent,
        })
      } else {
        await applyMainLocale(locale)
      }
      if (!isCurrent()) return
      localeContextStore?.merge({ locale })
    },
    emitLocaleChanged: (language) => {
      eventBus.emit(Events.LocaleChanged, { language })
    },
  })

  const enqueueLocaleUpdate = (
    language: string,
    emitChange: boolean
  ): Promise<void> =>
    localeCoordinator.update(resolvePluginHostLanguage(language), emitChange)

  await enqueueLocaleUpdate(settingsManager.getApp().language, false)
  eventBus.on(Events.SettingsChanged, (payload: unknown) => {
    const { old, updated } = payload as {
      old: AppSettings
      updated: AppSettings
    }
    if (old.app.language === updated.app.language) return
    runShellAsyncWork('locale update', () =>
      enqueueLocaleUpdate(updated.app.language, true)
    )
  })

  // Apply env-driven settings overrides for e2e harnesses.
  //
  // - MOTRIX_RPC_PORT lets each test pick a free random port so it
  //   doesn't clash with a developer's running aria2 instance.
  // - MOTRIX_DEFAULT_SAVE_DIR redirects aria2's output away from the user's
  //   platform Downloads directory (SettingsManager.seedSentinels uses that
  //   when defaultSaveDir is empty), preventing test files from leaking into
  //   the developer's real download directory.
  //
  // Both are persisted into the (tmp) settings file under
  // MOTRIX_USER_DATA, which is itself per-test. They are merged into
  // a single update() call so the settings file is written once
  // rather than twice on startup.
  const enginePatch: Partial<{ rpcPort: number }> = {}
  const appPatch: Partial<{ defaultSaveDir: string }> = {}

  const rpcPortOverride = process.env.MOTRIX_RPC_PORT
  if (rpcPortOverride) {
    const port = Number.parseInt(rpcPortOverride, 10)
    if (Number.isFinite(port) && port > 0 && port < 65536) {
      enginePatch.rpcPort = port
    }
  }

  const defaultSaveDirOverride = process.env.MOTRIX_DEFAULT_SAVE_DIR
  if (defaultSaveDirOverride) {
    appPatch.defaultSaveDir = defaultSaveDirOverride
  }

  if (Object.keys(enginePatch).length > 0 || Object.keys(appPatch).length > 0) {
    await settingsManager.update({
      ...(Object.keys(enginePatch).length > 0 && { engine: enginePatch }),
      ...(Object.keys(appPatch).length > 0 && { app: appPatch }),
    })
    if (!mainProcessWork.isAccepting()) return
  }

  const engineSettings = settingsManager.getEngine()

  const gate = new DisclaimerGate({ settings: settingsManager })
  pendingDisclaimerGate = gate.isAccepted() ? null : gate
  const liquidGlass = new LiquidGlassController({ settingsManager })
  rendererRecovery = createRendererRecoveryRuntime({
    windows: () => windowManager,
    logDirectory: logDir,
    isMagnetSelectionPending: (taskId) =>
      taskManager.getById(taskId)?.status === TaskStatus.MetadataReady,
  })
  const magnetSelections = new MagnetSelectionQueue({
    canOpen: () =>
      mainProcessWork.isAccepting() &&
      gate.isAccepted() &&
      !rendererRecovery?.supervisor.isWindowOpen('add-task'),
    isPending: (id) =>
      taskManager.getById(id)?.status === TaskStatus.MetadataReady,
    read: async (id) => magnetTracker?.getFileSelection(id),
    show: (selection) => {
      windowManager.show('add-task')
      rendererRecovery?.intents.deliver(
        'add-task',
        Events.MagnetFileSelection,
        selection,
        () => selection
      )
    },
    onReadError: (taskId, error) =>
      log.warn({ taskId, error }, 'Could not reopen queued magnet selection'),
  })
  windowManager = new WindowManager({
    lifecycle: rendererRecovery.supervisor,
    canPrewarm: () => rendererRecovery?.supervisor.canPrewarm ?? true,
    deliverAddTask: (options) => {
      rendererRecovery?.intents.deliver(
        'add-task',
        Events.SetAddTaskMode,
        options
      )
    },
    onUserDismiss: (id) => {
      rendererRecovery?.intents.clear(id)
      rendererRecovery?.submissions.dismiss(id)
      if (id === 'add-task') {
        protocolManager.resetDialogState()
        magnetSelections.dismiss()
        // Let closeAndRecycle finish prewarming and handing focus back to main.
        setImmediate(() =>
          runShellAsyncWork('queued magnet selection', () =>
            magnetSelections.openNext()
          )
        )
      }
      if (id === 'onboarding' && !gate.isAccepted())
        requestForcedQuit('onboarding-window-closed')
    },
    settingsManager,
    preloadPath: path.join(__dirname, '../preload/preload.cjs'),
    loadUrl: loadWindowUrl,
    liquidGlass,
    rendererUrlPolicy,
    resolveOpenTarget: (requested) =>
      !gate.isAccepted() && requested !== 'onboarding'
        ? 'onboarding'
        : requested,
    // A query can be cancelled. Keep the engine available until Windows
    // confirms session end or normal app shutdown begins.
    onSessionEndQuery: () => quitController.markSessionEnding(),
    onSessionEnd: prepareForSessionEnd,
    retentionPolicy: {
      releaseMainOnDismiss: () => {
        const appSettings = settingsManager.getApp()
        return resolveDesktopBackgroundPolicy({
          lightweightMode: appSettings.lightweightMode,
          platform: process.platform,
          runMode: appSettings.runMode,
        }).releaseMainWindowWhenHidden
      },
      prewarmAddTask: () => !settingsManager.getApp().lightweightMode,
    },
  })
  // Apply the persisted theme before opening windows and keep native Linux
  // caption symbols readable over the renderer's changing title-bar surface.
  const nativeThemeSync = setupNativeThemeSync(
    eventBus,
    settingsManager,
    (dark) => windowManager.updateWindowControlsTheme(dark)
  )
  app.once('will-quit', () => nativeThemeSync.destroy())
  const systemAccentSync = setupSystemAccentColorSync(eventBus)
  app.once('will-quit', () => systemAccentSync.destroy())
  // Install forwarding before the onboarding window becomes interactive.
  // SetDisclaimerLanguage persists before its asynchronous locale transaction
  // completes; an immediate AcceptDisclaimer can open the main window in that
  // interval. Early forwarding guarantees the eventual LocaleChanged reaches
  // either the onboarding window or the newly-opened main window (whose
  // preload buffers it until React subscribes).
  setupEventForwarding(
    eventBus,
    windowManager,
    (selection) => magnetSelections.offer(selection),
    () => getHiddenNotificationKinds(settingsManager.getApp()),
    rendererRecovery.intents
  )

  // Subscribe before notification-center replay. Resolve task paths on click
  // so notifications follow any output moves made after download completion.
  const revealNotificationTask = createRevealInFolderHandler({
    shell,
    getTask: (taskId) => taskManager.getById(taskId),
  })
  osNotificationBridge = createOsNotificationBridge({
    subscribe: (channel, listener) =>
      eventBus.on(channel, (...args: unknown[]) =>
        listener(args[0] as AppNotification)
      ),
    getMainWindow: () => windowManager?.get('main') ?? null,
    showMainWindow: () => windowManager?.show('main'),
    getAppSettings: () => settingsManager.getApp(),
    translate: (key, params = {}) => i18n.t(key, params),
    getTaskStatus: (taskId) => taskManager.getById(taskId)?.status ?? null,
    navigateToTask,
    navigateToDownloads: () => {
      const win = windowManager?.get('main')
      if (!win || win.isDestroyed()) return
      dispatchWhenReady(win, Events.NavigateTo, ALL_DOWNLOADS_ROUTE)
    },
    revealTaskInFolder: async (taskId) => {
      await revealNotificationTask({ taskId })
    },
    log,
  })

  // OS logout/shutdown: skip the quit dialog so session end is never blocked.
  powerMonitor.on('shutdown', prepareForSessionEnd)
  powerMonitor.on('resume', () => {
    trackerManager?.notifyWake()
    pluginHost?.notifySecurityWake()
  })

  const legacyBackupRoot = path.join(
    platform.userDataDir,
    'legacy-import-backups'
  )
  const getLegacyImportService = () => {
    if (!gate.isAccepted())
      throw new Error('legacyImport.errors.consentRequired')
    if (!legacyImportService) {
      motrixDb.init()
      legacyImportService = new LegacyImportService({
        db: motrixDb,
        taskManager,
        backupRoot: legacyBackupRoot,
        isProcessRunning: legacyPidRunning,
        publishTasks: publishTaskUpdateNow,
      })
    }
    return legacyImportService
  }
  const legacyNavigation = new LegacyImportNavigation({
    hasConsent: () => gate.isAccepted() && mainProcessWork.isAccepting(),
    getService: getLegacyImportService,
    roots: portableProfile ? () => [] : defaultLegacyRoots,
    changed: () => {
      const mainWindow = windowManager?.get('main')
      if (mainWindow)
        dispatchWhenReady(
          mainWindow,
          Events.LegacyImportNavigationChanged,
          undefined
        )
    },
  })
  const navigateToMigration = () => {
    const mainWindow = windowManager?.get('main')
    if (mainWindow)
      dispatchWhenReady(
        mainWindow,
        Events.NavigateTo,
        LEGACY_MIGRATION_INVITATION_ROUTE
      )
  }
  const finishLegacyChoice = () => {
    legacyNavigation.finishInvitation()
  }
  const getLegacyBtActivationService = () => {
    if (!legacyBtActivationService) {
      getLegacyImportService()
      legacyBtActivationService = new LegacyBtActivationService({
        db: motrixDb,
        taskManager,
        adapter,
        backupRoot: legacyBackupRoot,
        isProcessRunning: legacyPidRunning,
        publishTasks: publishTaskUpdateNow,
        runTaskMutation: (taskIds, operation) =>
          taskInspectorActivityRuntime
            ? taskInspectorActivityRuntime.runTaskMutation(taskIds, operation)
            : operation(),
        runExclusivePersistence: (operation) =>
          sessionManager
            ? sessionManager.runExclusivePersistence(operation)
            : Promise.resolve().then(operation),
      })
    }
    return legacyBtActivationService
  }
  const getLegacyHttpActivationService = () => {
    if (!legacyHttpActivationService) {
      getLegacyImportService()
      legacyHttpActivationService = new LegacyHttpActivationService({
        proxyPolicy: appliedDownloadProxyPolicy,
        db: motrixDb,
        taskManager,
        adapter,
        backupRoot: legacyBackupRoot,
        isProcessRunning: legacyPidRunning,
        publishTasks: publishTaskUpdateNow,
        runTaskMutation: (taskIds, operation) =>
          taskInspectorActivityRuntime
            ? taskInspectorActivityRuntime.runTaskMutation(taskIds, operation)
            : operation(),
        runExclusivePersistence: (operation) =>
          sessionManager
            ? sessionManager.runExclusivePersistence(operation)
            : Promise.resolve().then(operation),
      })
    }
    return legacyHttpActivationService
  }
  const disposeLegacyImportIpc = registerLegacyImportIpc({
    getActivationService: getLegacyBtActivationService,
    getHttpActivationService: getLegacyHttpActivationService,
    getService: getLegacyImportService,
    hasConsent: () => gate.isAccepted() && mainProcessWork.isAccepting(),
    getTask: (taskId) => taskManager.getById(taskId),
    backupRoot: legacyBackupRoot,
    finishInvitation: finishLegacyChoice,
    getNavigationState: () => legacyNavigation.getState(),
    onSourceDetected: () => legacyNavigation.sourceDetected(),
    waitForTasksReady: () => mainProcessWork.waitForStartup(),
    runAcceptedMutation: (operation) => mainProcessWork.run(operation),
  })
  const beginLegacyInvitation = (): void => {
    runShellAsyncWork('legacy-import-discovery', async () => {
      await legacyNavigation.detect()
      if (
        !legacyNavigation.getState().invitationPending ||
        !gate.isAccepted() ||
        !mainProcessWork.isAccepting()
      )
        return
      legacyNavigation.finishInvitation()
      windowManager?.open('main', { show: true })
      navigateToMigration()
    })
  }
  const disposeDisclaimerIpc = registerDisclaimerIpc({
    gate,
    onAccepted: beginLegacyInvitation,
    getResolvedLanguage: () => resolvedApplicationLocale,
    applyLocale: (language) => enqueueLocaleUpdate(language, true),
    settings: settingsManager,
    windowManager,
    canContinue: () => mainProcessWork.isAccepting(),
    quitApp: () => requestForcedQuit('disclaimer-declined'),
  })
  disposeIpcIngress = () => {
    disposeDisclaimerIpc()
    disposeLegacyImportIpc()
  }

  if (gate.isAccepted()) {
    const runMode = settingsManager.getApp().runMode
    const backgroundPolicy = resolveDesktopBackgroundPolicy({
      lightweightMode: settingsManager.getApp().lightweightMode,
      platform: process.platform,
      runMode,
    })
    const mainWindowPlan = resolveMainWindowStartupPlan({
      openedAtLogin: launcher.wasOpenedAtLogin,
      showMainWindowAtLogin: settingsManager.getApp().showMainWindowAtLogin,
      runMode,
      releaseWhenHidden: backgroundPolicy.releaseMainWindowWhenHidden,
    })
    if (mainWindowPlan.create)
      windowManager.open('main', { show: mainWindowPlan.show })
    launcher.markWindowReady()
    beginLegacyInvitation()
  } else {
    windowManager.open('onboarding')

    // A second launch must also be able to restore a minimized onboarding
    // window while download ingress is still waiting for legal acceptance.
    launcher.markWindowReady()
  }
  const decision = await gate.waitForDecision()
  if (decision !== 'accepted' || !mainProcessWork.isAccepting()) return
  if (!mainProcessWork.isAccepting()) return
  disposeDisclaimerIpc()
  if (pendingDisclaimerGate === gate) pendingDisclaimerGate = null

  if (!mainProcessWork.isAccepting()) return
  syncAutoLaunch(settingsManager.getApp().launchAtStartup)
  protocolManager.register()

  // Linux AppImage self-integration (desktop entry, icon, URL-scheme handlers).
  // No-op on other platforms/packagings; deferred so the one-time consent
  // dialog never blocks startup.
  runShellAsyncWork('appimage-integration', () =>
    setupAppImageIntegration({
      getMagnetEnabled: () => settingsManager.getApp().protocols.magnet,
    })
  )

  // ── Phase 2: Initialize services while renderer loads ─────
  // The renderer needs time to load JS bundles and render React.
  // Use that window to set up IPC handlers and core services.

  const networkMonitor = new NetworkMonitor()
  rpcClient = new Aria2RpcClient(
    transport,
    protocol,
    engineSettings.rpcSecret,
    // Route metrics can change on Windows while all interfaces stay up.
    () =>
      dnsNetworkSignature(
        process.platform === 'win32'
          ? networkMonitor.snapshot().hash
          : undefined
      )
  )
  aria2Adapter = new Aria2Adapter(rpcClient, undefined, () =>
    settingsManager.getEngine()
  )
  const adapter = aria2Adapter
  proxyBridge = new ProxyBridgeManager()
  supervisor = new EngineSupervisor(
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

  // Construct SpeedLimitController immediately after supervisor so
  // setEffectiveLimitsProvider is registered before the first
  // supervisor.start() inside startEngineAndRestore().
  speedLimitController = new SpeedLimitController({
    getSettings: () => settingsManager.get().speedLimit,
    applyLimits: (limits) => supervisor.applySpeedLimits(limits),
    getEngineState: () => supervisor.getState(),
    emit: (channel, payload) => eventBus.emit(channel, payload),
  })
  supervisor.setEffectiveLimitsProvider(() =>
    speedLimitController.getEffective()
  )
  speedLimitController.start()

  // When the engine reaches Ready (cold-start or reconnect), force a
  // limit push so aria2 starts with the correct effective limits.
  // EngineRecovered is emitted by EngineSupervisor on every
  // Ready-state transition (see EngineSupervisor.setState).
  eventBus.on(
    Events.EngineRecovered as Parameters<typeof eventBus.on>[0],
    () => {
      void speedLimitController.onEngineReady()
    }
  )

  if (!legacyImportService) motrixDb.init()
  try {
    const override = process.env.MOTRIX_DOWNLOAD_HANDOFF
    const enabled = override === undefined || override === '1'
    if (
      enabled ||
      motrixDb.database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_instance'"
        )
        .get()
    ) {
      handoffJournal = new DownloadHandoffJournal(
        motrixDb,
        await LibsodiumSecretStore.create({
          userDataDir: platform.userDataDir,
        }),
        () => enabled
      )
    }
  } catch {
    log.warn('download handoff ledger unavailable')
  }
  getLegacyBtActivationService()
  getLegacyHttpActivationService()
  legacyImportService?.setPersistenceLane((operation) =>
    sessionManager
      ? sessionManager.runExclusivePersistence(operation)
      : Promise.resolve().then(operation)
  )
  await mediaMetaStore
    .pruneOrphans(motrixDb.getAllTasks().map(({ task }) => task.motrixId))
    .catch((err) => log.warn({ err }, 'Media metadata recovery failed'))

  const activityEnvironment = taskInspectorActivityEnvironment(process.env)
  const activeTaskInspectorActivityRuntime = new TaskInspectorActivityRuntime(
    new TaskInspectorActivityStore(motrixDb.database),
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
  taskInspectorActivityRuntime = activeTaskInspectorActivityRuntime
  const activeTaskInspectorActivityQuery = createTaskInspectorActivityQuery(
    activeTaskInspectorActivityRuntime,
    activityEnvironment.query
  )
  const activeTaskActivityService = new TaskActivityService(
    new TaskActivityStore(motrixDb.database),
    eventBus,
    {
      onError: (err, context) => {
        log.warn({ err, ...context }, 'task activity persistence failed')
      },
    }
  )
  taskActivityService = activeTaskActivityService
  const activeTransferStats = new TransferStatsRuntime(
    motrixDb.database,
    eventBus,
    {
      onError: (err) => {
        log.warn({ err }, 'transfer statistics persistence failed')
      },
    }
  )
  transferStats = activeTransferStats

  // ─── Plugin runtime ─────────────────────────────────────
  const { pluginsDir, builtinDir } = await resolvePluginsDir(platform)
  if (!mainProcessWork.isAccepting()) return
  const pluginStateStore = new PluginStateStore(motrixDb.database)
  const pluginBootstrapLocale = resolvedApplicationLocale
  // Signed builtin hot-update overlay dir (2026-07-18 design §5). Declared
  // here (ahead of the RegistryClient/builtin-updater construction further
  // down) because PluginRegistry needs it immediately for overlay-aware
  // manifest resolution.
  const overlayDir = path.join(platform.userDataDir, 'builtin-updates')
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
    overlayDir,
    stateStore: pluginStateStore,
    hostVersion: app.getVersion(),
    hostLanguage: pluginBootstrapLocale,
    devPath,
  })
  await pluginRegistry.discover()
  if (!mainProcessWork.isAccepting()) return
  const pluginCapHost = await createElectronCapabilityHost({
    appVersion: app.getVersion(),
    hostLanguage: pluginBootstrapLocale,
    db: motrixDb.database,
    userDataDir: app.getPath('userData'),
    pluginsDir,
    settingsManager,
    manifestFor: (pluginId) => pluginRegistry.get(pluginId)?.manifest,
    localeSnapshotFor: (pluginId) =>
      pluginRegistry.getLocaleDictionaries(pluginId),
  })
  pluginLocaleTargets = {
    registry: pluginRegistry,
    capabilityHost: pluginCapHost,
  }
  // Settings may change while plugin discovery/capability construction awaits.
  // Reconcile after attaching targets so manifests and runtime snapshots cannot
  // remain on the stale bootstrap locale.
  await localeCoordinator.reconcile()
  if (!mainProcessWork.isAccepting()) return
  const pluginGrants = new GrantsManager({
    registry: pluginRegistry,
    eventBus,
  })
  const detectElectronFfmpeg = makeElectronFfmpegDetect({
    settingsManager,
    userDataDir: app.getPath('userData'),
  })
  const detectPluginFfmpeg = async () =>
    projectActiveToLegacy(
      await pluginCapHost.ffmpeg.refreshDetection(detectElectronFfmpeg)
    )
  const activePluginHost = new PluginHost({
    security: pluginSecurity,
    onSecurityChanged: () => {
      eventBus.emit(Events.PluginSecurityChanged)
      eventBus.emit(Events.ContributionIndexChanged)
    },
    registry: pluginRegistry,
    stateStore: pluginStateStore,
    capabilityHost: pluginCapHost,
    workerScriptPath: path.join(
      __dirname,
      '../core/plugin/host/quick-js-worker.cjs'
    ),
    appVersion: app.getVersion(),
    runtime: 'electron',
    hostLanguage: resolvedApplicationLocale,
    pluginGrants,
    ffmpegDetect: detectPluginFfmpeg,
    idleDisposeMs: parsePluginIdleDisposeMs(
      process.env.MOTRIX_PLUGIN_IDLE_DISPOSE_MS
    ),
  })
  pluginHost = activePluginHost
  pluginGrants.bindPolicyBarrier(
    activePluginHost.applyPolicyMutation.bind(activePluginHost)
  )
  // Wire Plan D: cross-plugin command safeguards (schema cache + rate limit
  // + caller throttle + chain depth + audit) and bind the invoker to the
  // capability host. Must run AFTER registry.discover() so manifest schemas
  // can be compiled at install time.
  const commandSystem = wireCommandSystem({
    registry: pluginRegistry,
    host: activePluginHost,
    capabilityHost: pluginCapHost,
    pluginsDir,
  })

  const pluginActivation = new ActivationDispatcher(
    pluginRegistry,
    activePluginHost
  )
  try {
    await pluginActivation.dispatch({ kind: 'startup' })
  } catch (err) {
    if (!mainProcessWork.isAccepting()) {
      await activePluginHost.shutdown()
      return
    }
    throw err
  }
  if (!mainProcessWork.isAccepting()) {
    await activePluginHost.shutdown()
    return
  }

  if (devPath) {
    runShellAsyncWork('dev watcher start', async () => {
      const handle = await startDevWatcher(
        devPath,
        pluginRegistry,
        activePluginHost,
        app.getVersion()
      )
      if (!mainProcessWork.isAccepting()) {
        await handle.close()
        return
      }
      devWatcherHandle = handle
    })
  }

  const pluginInstaller = new PluginInstaller({
    security: pluginSecurity,
    pluginsDir,
    registry: pluginRegistry,
    stateStore: pluginStateStore,
    capabilityHost: pluginCapHost,
    hostVersion: app.getVersion(),
    schemaCache: commandSystem.schemas,
    ffmpegDetect: detectPluginFfmpeg,
  })

  // Media (hls/dash/mux) segment downloads write under this root. Compute it
  // here so SessionManager.restore() can skip aria2-restored segment downloads
  // (phantom-task guard); the bridge bootstrap reuses the same value for the
  // coordinator's tmpRoot and the poll loop's suppression.
  const mediaTmpDir = portableProfile
    ? path.join(portableProfile.workDir, 'media')
    : path.join(app.getPath('temp'), 'motrix-media')
  mediaTmpRoot = mediaTmpDir
  sessionManager = new SessionManager(
    taskManager,
    rpcClient,
    motrixDb,
    adapter,
    mediaTmpDir,
    undefined,
    undefined,
    () => {
      const snapshot = appliedDownloadProxyPolicy.snapshot()
      return snapshot
        ? { ...snapshot, userAgent: settingsManager.getEngine().userAgent }
        : null
    }
  )
  completedEngineTaskCleanup = new CompletedEngineTaskCleanup({
    taskManager,
    adapter,
    mintTaskId: newTaskId,
    persist: persistTaskWithOccurrence,
    adopt: (task, persist) =>
      activeTaskInspectorActivityRuntime.parentTaskCreated(task, persist),
    publish: publishTaskUpdateNow,
    dispatch: (occurrence) => occurrenceDispatcher.dispatch(occurrence),
    prepareFiles: (task) =>
      syncTaskFilesIfIncomplete(task.id, task.engineTaskId),
    // Cleanup owns the mutation lock across its exact-owner check and retry.
    finalizeLegacyHttp: (taskId) =>
      finalizeTask(taskId, {
        ...buildFinalizeDeps(adapter),
        runTaskMutation: undefined,
      }),
    runTaskMutation: (ids, operation) =>
      activeTaskInspectorActivityRuntime.runTaskMutation(ids, operation),
    log,
  })
  supervisor.setSessionRecoveryStore(
    sessionManager.getEngineSessionRecoveryStore()
  )
  supervisor.setStartupGuard(
    new CompletedTaskStartupGuard({
      completedGids: () => sessionManager.getCompletedDirectEngineTaskIds(),
      heldGids: () =>
        new Set(
          motrixDb
            .getAllTasks()
            .flatMap((pair) => [...getLegacyQuarantinedGids(pair)])
        ),
      rpc: rpcClient,
      removeResult: (gid) => adapter.removeDownloadResult(gid),
    })
  )
  supervisor.setPreReadyMaintenance(() =>
    sessionManager.purgeEphemeralMediaRows()
  )
  const pluginRuntime = await createPluginRuntime({
    getTask: (id) => taskManager.getById(id),
    activation: pluginActivation,
    registry: pluginRegistry,
    grants: pluginGrants,
    host: activePluginHost,
    installer: pluginInstaller,
    capabilityHost: pluginCapHost,
    repository: motrixDb.durablePostDeliveries,
    persistTerminal: (task, occurrence, input) =>
      sessionManager.persistTerminalHookBoundary(task, occurrence, input),
    database: motrixDb.database,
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
    }),
    assertEngineQuiesced: async (taskId) => {
      const task = taskManager.getById(taskId)
      if (!task) return
      const active = await adapter.listActiveAndWaiting()
      if (active.some((entry) => entry.gid === task.engineTaskId)) {
        throw new Error(`engine writer is still active for task ${taskId}`)
      }
    },
  })
  hookAuditLog = pluginRuntime.auditLog
  hookOrchestrator = pluginRuntime.orchestrator
  pluginHookRuntime = pluginRuntime.hooks
  finalizeFilesystemAdapter = pluginRuntime.finalizeFilesystem
  durableFinalizeRuntime = pluginRuntime.finalize
  pollingScheduler = new PollingScheduler(
    rpcClient,
    eventBus,
    (stats) => {
      statsAggregator.update(stats)
      speedHistoryStore.append(stats)
      // PollingScheduler.stop() cancels future polls but cannot abort an RPC
      // already in flight. The nullable lifecycle reference prevents a late
      // completion from recording after Transfer has been disposed.
      transferStats?.record(stats)
      eventBus.emit(Events.StatsUpdated, stats)
    },
    createMainPolledTasksHandler()
  )

  const natStack = createNatManager({
    networkMonitor,
    eventBus,
    settingsManager,
    isEngineReady: () => supervisor.getState() === EngineState.Ready,
  })
  natManager = natStack.manager
  stopNatDiagnostics = natStack.stopDiagnostics
  natStack.startDiagnostics()
  log.info('NatManager constructed')

  const startupGeoipManager = new GeoIPManager({
    settingsManager,
    eventBus,
    dbPath: path.join(platform.userDataDir, 'geoip', 'GeoLite2-Country.mmdb'),
  })
  geoipManager = startupGeoipManager
  await startupGeoipManager.start()
  if (!mainProcessWork.isAccepting()) {
    await startupGeoipManager.stop()
    return
  }
  log.info('GeoIPManager started')

  // MagnetTracker owns the metadata-only magnet flow used when the user
  // wants to choose files after magnet metadata resolves. It persists
  // pending metadata fetches to MotrixDatabase so they survive restart
  // (Plan B), and mirrors them into TaskManager so the Downloads list
  // shows a row in fetching_metadata state immediately on submit.
  const activeMagnetTracker = new MagnetTracker(
    rpcClient,
    eventBus,
    settingsManager,
    motrixDb,
    taskManager,
    torrentParser,
    activeTaskActivityService,
    {
      publishTaskUpdate,
      publishTaskUpdateNow,
      parentTaskCreated: (task, persistParent) =>
        activeTaskInspectorActivityRuntime.parentTaskCreated(
          task,
          persistParent
        ),
      recordTransition: (input) =>
        activeTaskInspectorActivityRuntime.recordTransition(input),
      deleteParentTask: (taskId, deleteParent) =>
        activeTaskInspectorActivityRuntime.deleteParentTask(
          taskId,
          deleteParent
        ),
      runTaskMutation: (taskIds, operation) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      runExclusivePersistence: (operation) =>
        sessionManager.runExclusivePersistence(operation),
      torrentMetaDir: path.join(platform.userDataDir, 'torrents'),
      metadataWorkDir: portableProfile?.workDir,
      canRestoreTask: (task) =>
        !portableProfile ||
        task.errorDetailKey !== 'task.recovery.startup.portableExternalPath',
      occurrenceDispatcher,
    }
  )
  magnetTracker = activeMagnetTracker

  // UpdateManager owns the renderer-facing snapshot while retaining raw
  // updater events for diagnostics. Downloads and installation remain
  // user-triggered even when the optional launch check is enabled.
  // electron-builder writes app-update.yml only for distributable
  // targets (dmg/zip/nsis) — dir builds and dev runs cannot update
  // themselves, so report 'unsupported' instead of letting
  // checkForUpdates surface a raw ENOENT for the missing file.
  const hasUpdateMetadata =
    app.isPackaged &&
    (await pathExists(path.join(process.resourcesPath, 'app-update.yml')))
  const updateSimulatorEnabled = shouldUseDevelopmentUpdateSimulator({
    isPackaged: app.isPackaged,
    value: process.env.MOTRIX_UPDATE_SIMULATOR,
  })
  const developmentUpdateSimulator = updateSimulatorEnabled
    ? new DevelopmentUpdateSimulator({
        currentVersion: app.getVersion(),
        onQuitAndInstall: () => app.quit(),
      })
    : null
  const updatesSupported =
    !distributionContext.isWindowsPackage &&
    (Boolean(portableProfile) ||
      updateSimulatorEnabled ||
      isElectronSelfUpdateSupported({
        hasUpdateMetadata,
        isPackaged: app.isPackaged,
        isWindowsPackage: distributionContext.isWindowsPackage,
        isSnap: settingsSnapEnvironment !== null,
      }))
  if (developmentUpdateSimulator) {
    log.info('development update simulator enabled')
    registerUpdateQuitPreparation({
      updater: developmentUpdateSimulator,
      markForceQuit: () => quitController.markForceQuit(),
      setWillQuit: (value) => windowManager?.setWillQuit(value),
    })
  }
  if (!mainProcessWork.isAccepting()) return
  const updateManager = await createAppUpdateService({
    eventBus,
    currentVersion: app.getVersion(),
    channel: settingsManager.getApp().updateChannel,
    isWindowsPackage: distributionContext.isWindowsPackage,
    supported: updatesSupported,
    getInstallBlockReason: () =>
      portableProfile
        ? 'portable'
        : getMacUpdateInstallBlockReason({
            platform: process.platform,
            isPackaged: app.isPackaged,
            execPath: process.execPath,
            temporaryDirectory: app.getPath('temp'),
          }),
    loadUpdater: async () => {
      if (developmentUpdateSimulator) return developmentUpdateSimulator
      const updater = (await import('electron-updater')).default.autoUpdater
      if (portableProfile)
        updater.setFeedURL({
          provider: 'generic',
          url: 'https://dl.motrix.app/releases/',
        })
      return updater
    },
    getManagedMessage: () => i18n.t('settings.about.update.managedDescription'),
  })
  if (!mainProcessWork.isAccepting()) return

  const downloadQueues = createDownloadQueues({
    userDataDir: platform.userDataDir,
    supervisor,
    settingsManager,
    actions: {
      taskManager,
      adapter,
      eventBus,
      log,
      persistTask,
      persistTaskWithOccurrence,
      occurrenceDispatcher,
      recordTransition: (input) =>
        activeTaskInspectorActivityRuntime.recordTransition(input),
      runTaskMutation: (taskIds, operation) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      publishTaskUpdate,
      publishTaskUpdateNow,
      // A queue stop or start supersedes a tracker edit's pause lease.
      onPauseRequested: (taskId) =>
        trackerManager?.noteTaskControl(taskId, true),
      onResumeRequested: (taskId) =>
        trackerManager?.noteTaskControl(taskId, false),
    },
  })
  await downloadQueues.load()
  activeDownloadQueues = downloadQueues

  const trackerStorePath = path.join(platform.userDataDir, 'tracker.json')
  const trackerStore = new TrackerStore(trackerStorePath)
  const trackerSyncer = new TrackerSyncer()
  const trackerProber = new TrackerProber()
  trackerManager = new TrackerManager(
    settingsManager,
    rpcClient,
    eventBus,
    trackerSyncer,
    trackerProber,
    trackerStore,
    {
      runTaskMutation: (taskIds, operation) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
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
            activeTaskInspectorActivityRuntime.recordTransition(input),
          runTaskMutation: (taskIds, operation) =>
            activeTaskInspectorActivityRuntime.runTaskMutation(
              taskIds,
              operation
            ),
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
            activeTaskInspectorActivityRuntime.recordTransition(input),
          runTaskMutation: (taskIds, operation) =>
            activeTaskInspectorActivityRuntime.runTaskMutation(
              taskIds,
              operation
            ),
          publishTaskUpdate,
          publishTaskUpdateNow,
        }),
    },
    (settings) => proxyBridge.resolveForFetch(settings)
  )
  trackerManager.configureTaskTracking(
    adapter,
    taskManager,
    new TaskTrackerRepository(motrixDb.database)
  )

  const proxyApplier = createMainProxyApplier(
    supervisor,
    trackerManager,
    proxyBridge
  )
  const initialProxySettings = settingsManager.getProxy()
  const proxyReady = mainProcessWork
    .run(() =>
      appliedDownloadProxyPolicy.applyTransition(() =>
        proxyApplier.applyAll(initialProxySettings)
      )
    )
    .catch((err) => log.warn({ err }, 'initial proxy apply failed'))

  if (
    updatesSupported &&
    !updateSimulatorEnabled &&
    settingsManager.getApp().checkForUpdatesOnLaunch
  ) {
    runShellAsyncWork('automatic update check', async () => {
      await proxyReady
      if (!mainProcessWork.isAccepting()) return
      await updateManager.check()
    })
  }

  const contextStore = new ContextStore()
  contextStore.merge({ locale: resolvedApplicationLocale })
  localeContextStore = contextStore

  const commandRegistry = new CommandRegistry()
  const menuRegistry = new MenuRegistry()
  const keybindingRegistry = new KeybindingRegistry()

  const commandDeps: CommandDeps = {
    recoverInterface: () => rendererRecovery?.recoverFocused(),
    queueControl: activeDownloadQueues ?? undefined,
    taskManager,
    settingsManager,
    adapter,
    windowManager,
    eventBus,
    log,
    updateManager,
    protocolManager,
    fileCleanupService,
    torrentMetaStore,
    motrixDatabase: motrixDb,
    taskPersistence: sessionManager,
    magnetTracker: activeMagnetTracker,
    persistTask,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    recordTransition: (input) =>
      activeTaskInspectorActivityRuntime.recordTransition(input),
    deleteParentTasks: (taskIds, deleteParents) =>
      activeTaskInspectorActivityRuntime.deleteParentTasks(
        taskIds,
        deleteParents
      ),
    runTaskMutation: (taskIds, operation) =>
      activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
    publishTaskUpdate,
    publishTaskUpdateNow,
  }

  registerAllCommands(commandRegistry, commandDeps)
  installAllMenubarContributions(menuRegistry)

  menuManager = new MenuManager({
    commandRegistry,
    menuRegistry,
    keybindingRegistry,
    contextStore,
    commandDeps,
    trackAsyncWork: (operation) => mainProcessWork.run(operation),
    onCommandError: (err) => {
      if (!mainProcessWork.isAccepting()) return
      log.warn({ err }, 'menu command tracking failed')
    },
    onApplicationMenuSet: () => {
      if (process.platform !== 'win32' && process.platform !== 'linux') return
      for (const win of windowManager.getAllWindows()) {
        win.setAutoHideMenuBar(false)
        win.setMenuBarVisibility(false)
      }
    },
  })
  menuManager.install()

  const nativeMessagingInstaller = createNativeMessagingInstaller()
  // yt-dlp backed media resolver, shared by the bridge (extension submit
  // path) and the desktop Add-Task path so both reuse one cached binary
  // probe. `isMuxAvailable` reads the bridge lazily: a two-stream resolution
  // is only offered when the mux pipeline can run it, otherwise yt-dlp is
  // asked for a single progressive stream that needs no FFmpeg mux.
  const ytdlpInstallation = createYtdlpInstallation(
    platform.userDataDir,
    (status) => {
      eventBus.emit(Events.YtdlpInstallStatusChanged, status)
      if (status.phase === 'installed') eventBus.emit(Events.MediaToolsChanged)
    }
  )
  const ffmpegBinariesDir = path.join(platform.userDataDir, 'binaries')
  // Resolve the configured/user-provided FFmpeg path without executing it.
  // Running `ffmpeg -version` here would trigger Gatekeeper for quarantined
  // user binaries during app startup, before any media task needs FFmpeg.
  const resolveFfmpegLocation = () =>
    locateFfmpeg(
      {
        manualPath: settingsManager.getMedia().ffmpegBinaryPath,
        userDataBinariesDir: ffmpegBinariesDir,
        platform: process.platform,
        envPath: resolveElectronFfmpegEnvPath(),
      },
      (candidate) => resolveVerifiedFfmpeg(platform.userDataDir, candidate)
    )
  const segmentAria2Client = new Aria2SegmentClient(
    rpcClient,
    adapter,
    () => settingsManager.get().engine.performanceProfile
  )
  segmentClient = segmentAria2Client
  const transfers = createPageTransfers({
    taskManager,
    activityRecorder: activeTaskActivityService,
    mediaMetaStore,
    eventBus,
    publishTaskUpdate,
    publishTaskUpdateNow,
    segmentAria2: segmentAria2Client,
    tmpRoot: mediaTmpDir,
    resolveFfmpegBinaryPath: async () =>
      (await resolveFfmpegLocation()).binaryPath,
    pickName: (dir, name) => finalNamePicker.pick(dir, name),
    persist: persistTask,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    parentTaskCreated: (task, persist) =>
      activeTaskInspectorActivityRuntime.parentTaskCreated(task, persist),
    recordTransition: (input) =>
      activeTaskInspectorActivityRuntime.recordTransition(input),
    runTaskMutation: (ids, fn) =>
      activeTaskInspectorActivityRuntime.runTaskMutation(ids, fn),
  })
  pageTransfers = transfers
  const shellYtdlpResolver = createShellYtdlpResolver({
    installation: ytdlpInstallation,
    getMediaSettings: () => settingsManager.getMedia(),
    getProxySettings: () => settingsManager.getProxy(),
    isMuxAvailable: () => transfers.mux.isAvailable(),
  })
  const ytdlpResolveMedia: MediaResolver = (url, cookieHeader, options) =>
    shellYtdlpResolver.resolve(url, cookieHeader, options)
  const createBridgeRuntime = async () => {
    const bridgeReAddDeps = {
      taskManager,
      adapter,
      eventBus,
      log,
      persistTask,
      persistTaskWithOccurrence,
      occurrenceDispatcher,
      recordTransition: (input: RuntimeTransitionInput) =>
        activeTaskInspectorActivityRuntime.recordTransition(input),
      runTaskMutation: <T>(
        taskIds: readonly string[],
        operation: () => Promise<T>
      ) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      publishTaskUpdate,
      publishTaskUpdateNow,
      torrentMetaStore,
      getDirectResourceProxyOptions: () => {
        const snapshot = appliedDownloadProxyPolicy.snapshot()
        return snapshot
          ? { ...snapshot, userAgent: settingsManager.getEngine().userAgent }
          : null
      },
      directResourceProxyPolicy: appliedDownloadProxyPolicy,
    }
    const createTaskDeps = {
      adapter,
      directResourceValidator: new DirectResourceValidatorService(),
      directResourceProxyPolicy: appliedDownloadProxyPolicy,
      settingsManager,
      finalNamePicker,
      torrentMetaStore,
      taskManager,
      eventBus,
      publishTaskUpdate,
      activityRecorder: activeTaskActivityService,
      prepareSaveDir: canonicalizeSaveDir,
      persistTask,
      persistTaskWithPluginMetadata:
        pluginRuntime.persistTaskWithPluginMetadata,
      parentTaskCreated: (
        task: DownloadTask,
        persistParent: () => void | Promise<void>
      ) =>
        activeTaskInspectorActivityRuntime.parentTaskCreated(
          task,
          persistParent
        ),
      rollbackTaskCreation: (taskId: string) =>
        sessionManager.runExclusivePersistence(() =>
          activeTaskInspectorActivityRuntime.deleteParentTask(taskId, () => {
            motrixDb.deleteTask(taskId)
          })
        ),
      runTaskMutation: <T>(
        taskIds: readonly string[],
        operation: () => Promise<T>
      ) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      // Cold-start gate: engine ready AND startup restore settled. Without
      // the second wait, a submit racing restore() gets clobbered by its
      // clear() + orphan re-adopt (see mainProcessWork.waitForStartup()).
      waitForEngineReady: async () => {
        await supervisor.waitUntilReady()
        await mainProcessWork.waitForStartup()
      },
      assertEngineReady: () => supervisor.assertReady(),
      reuseExistingBt: (taskId: string) =>
        reAddTaskAction(taskId, bridgeReAddDeps),
    }
    // Deps for the deleteFiles-aware task/remove (Spec 4) — a SEPARATE path
    // from the extension download/cancel closure below (which is always
    // deleteWithFiles:false). Shares the full RemoveTaskDeps bundle.
    const removeTaskDeps = {
      discardMediaSelection: (id: string) => selections.discardTask(id),
      taskManager,
      adapter,
      log,
      fileCleanupService,
      mediaMetaStore,
      torrentMetaStore,
      eventBus,
      db: motrixDb,
      magnetTracker: activeMagnetTracker,
      taskPersistence: sessionManager,
      publishTaskUpdate,
      publishTaskUpdateNow,
      // Media task removal must tear down the coordinator run (segment
      // downloaders + ffmpeg), or removing the row orphans them. Lazy over
      // bridgeManager.current — the coordinator lives in the bridge runtime.
      cancelMedia: (taskId: string) => transfers.coordinator.cancel(taskId),
      deleteParentTasks: (
        taskIds: readonly string[],
        deleteParents: () => void | Promise<void>
      ) =>
        activeTaskInspectorActivityRuntime.deleteParentTasks(
          taskIds,
          deleteParents
        ),
      runTaskMutation: <T>(
        taskIds: readonly string[],
        operation: () => Promise<T>
      ) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
    }
    // Deps for the media-aware pause/resume core action driven by the bridge
    // control-plane. getMediaSegmentGids is lazy over bridgeManager.current
    // (same as the IPC command path in commands.ts).
    const mediaActionDeps = {
      queueControl: downloadQueues,
      onPauseRequested: (taskId: string) =>
        trackerManager?.noteTaskControl(taskId, true),
      onResumeRequested: (taskId: string) =>
        trackerManager?.noteTaskControl(taskId, false),
      taskManager,
      adapter,
      eventBus,
      log,
      persistTask,
      persistTaskWithOccurrence,
      occurrenceDispatcher,
      recordTransition: (input: RuntimeTransitionInput) =>
        activeTaskInspectorActivityRuntime.recordTransition(input),
      runTaskMutation: <T>(
        taskIds: readonly string[],
        operation: () => Promise<T>
      ) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      getMediaSegmentGids: (id: string) =>
        transfers.coordinator.getActiveSegmentGids(id),
      publishTaskUpdate,
      publishTaskUpdateNow,
    }
    const revealInFolder = createRevealInFolderHandler({
      shell,
      getTask: (taskId) => taskManager.getById(taskId),
    })
    const bridgeDataDirLockRecoveryAuthority =
      launcher.bridgeDataDirLockRecoveryAuthority
    if (bridgeDataDirLockRecoveryAuthority === null) {
      throw new Error('bridge single-instance ownership unavailable')
    }
    // mediaTmpDir / mediaTmpRoot were computed once at bootstrap (above) so
    // SessionManager.restore() and the poll loop share the exact same root.
    const downloadDirectories = createDownloadDirectories({
      getSettings: () => settingsManager.getApp(),
    })
    const pairedTaskDeps = {
      ...createTaskDeps,
      ...createPairedDownloadPolicy(
        () => settingsManager.getApp().defaultSaveDir
      ),
    }
    return bootstrapBridge({
      ...(handoffJournal
        ? {
            extensionHandoff: desktopDownloadHandoff(
              handoffJournal,
              motrixDb,
              sessionManager,
              createTaskDeps
            ),
          }
        : {}),
      mediaMetaStore,
      ytdlpResolveMedia,
      ytdlpListFormats: shellYtdlpResolver.listFormats,
      getMainWindow: () => windowManager?.get('main') ?? null,
      motrixVersion: app.getVersion(),
      ffmpegAvailable: async () => (await resolveFfmpegLocation()).available,
      enabled: true,
      // Read fresh on every factory invocation (including a hot restart from
      // BridgeManager.restart()), so a `bridge.fixedPort`/`instanceId` change
      // takes effect without a full app restart.
      bridgeSettings: settingsManager.get().bridge,
      bridgeDataDirLockRecoveryAuthority,
      eventBus,
      createTaskDeps,
      activityRecorder: activeTaskActivityService,
      // Startup barrier: hold extension submits (all kinds — direct, magnet,
      // hls/dash/mux) until restore/recovery settle. The extension reconnects
      // within ~0.5s of app launch, well inside the restore window.
      waitForReady: () => mainProcessWork.waitForStartup(),
      removeTask: async (taskId: string) => {
        if (!taskManager.getById(taskId)) return
        await removeTask(taskId, { deleteWithFiles: false }, removeTaskDeps)
      },
      // Bridge magnet → MagnetTracker metadata-only fetch (file dialog + no
      // duplicate BT record), attributed source='bridge' so progress
      // notifications still reach the extension. Mirrors Commands.CreateTask.
      submitMagnetForFileSelection: (uri, saveDir, sourceMeta) =>
        activeMagnetTracker.submit(uri, saveDir, {
          source: 'bridge',
          sourceMeta,
        }),
      isMagnetFileSelectionEnabled: () =>
        settingsManager.getApp().magnetFileSelection,
      finalNamePicker,
      getDefaultSaveDir: () => settingsManager.getApp().defaultSaveDir,
      resolveSaveDir: downloadDirectories.resolveSelection,
      recordDirectory: (path) =>
        settingsManager.mutateDirectoryPreferences({
          action: 'recordRecent',
          path,
        }),
      readHandlerDeps: {
        getDownloadDirectories: downloadDirectories.list,
        taskManager,
        statsAggregator,
        supervisor,
      },
      writeHandlerDeps: {
        taskManager,
        pauseTask: (taskId: string) => pauseTaskAction(taskId, mediaActionDeps),
        resumeTask: (taskId: string) =>
          resumeTaskAction(taskId, mediaActionDeps),
        removeTask: (taskId: string, { deleteFiles }) =>
          removeTask(taskId, { deleteWithFiles: deleteFiles }, removeTaskDeps),
        createTask: (req, credential) =>
          handleCreateTask(
            req,
            credential === 'local' ? createTaskDeps : pairedTaskDeps
          ),
        parseTorrentFileCount: async (base64: string) =>
          (await torrentParser.parse(base64)).files.length,
        revealTask: async (taskId) => {
          await revealInFolder({ taskId })
        },
      },
      ffmpegBinaryPath: null,
      resolveFfmpegBinaryPath: async () =>
        (await resolveFfmpegLocation()).binaryPath,
      publishTaskUpdate,
      publishTaskUpdateNow,
      taskManager,
      segmentAria2: segmentAria2Client,
      tmpRoot: mediaTmpDir,
      sharedMedia: transfers,
      // Media completion durable-save (the coordinator's persist hook) —
      // media tasks bypass the poll loop's transition saves entirely.
      persistTask,
      persistTaskWithOccurrence,
      occurrenceDispatcher,
      parentTaskCreated: (task, persistParent) =>
        activeTaskInspectorActivityRuntime.parentTaskCreated(
          task,
          persistParent
        ),
      recordTransition: (input) =>
        activeTaskInspectorActivityRuntime.recordTransition(input),
      runTaskMutation: (taskIds, operation) =>
        activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
      trackAsyncWork: (operation) => mainProcessWork.run(operation),
      pluginRegistry,
      // biome-ignore lint/style/noNonNullAssertion: pluginHost is assigned before bridgeManager.start()
      pluginHost: pluginHost!,
    })
  }
  bridgeManager = new BridgeManager(
    createBridgeRuntime,
    () =>
      portableProfile
        ? Promise.resolve()
        : nativeMessagingInstaller.unregister(),
    !nativeMessagingInstaller.preserveOnStartupFailure
  )

  await activePluginHost.enforceSecurityPolicy()
  pluginSecurity.start()
  const registryClient = new RegistryClient({
    fetchImpl: pluginHttpClient.fetch,
    cachePath: path.join(platform.userDataDir, REGISTRY_CACHE_FILENAME),
  })
  const builtinUpdater = new BuiltinUpdater({
    fetchImpl: pluginHttpClient.fetch,
    security: pluginSecurity,
    overlayDir,
    hostVersion: app.getVersion(),
  })
  builtinUpdater.bindLifecycleSink({
    applyPolicyMutation: (pluginId, publish) =>
      activePluginHost.applyPolicyMutation(pluginId, publish),
    currentExecutable: (pluginId) => {
      const current = pluginRegistry.policySnapshot(pluginId)
      if (!current?.executableDigest) return undefined
      return {
        pluginId,
        version: current.version,
        digest: current.executableDigest,
      }
    },
    refreshRegistry: () => pluginRegistry.discover(),
    supersede: (executable, at) =>
      pluginRuntime.hooks.supersede(executable, at),
  })
  runShellAsyncWork('builtin updater orphan cleanup', () =>
    builtinUpdater.cleanupOrphans()
  )

  // Notification pipeline boot ordering — canonical explanation; every
  // other mention of this rationale in this file is a one-line pointer
  // back here:
  //
  // 1. `notificationCenter` is constructed here in Phase 2 (F4), not
  //    inside startEngineAndRestore (Phase 3) — it only depends on
  //    motrixDb/eventBus/log, none of which depend on the engine, so there
  //    is no reason its IPC channels (and therefore the renderer's
  //    badge/list queries) should stay dark for the entire Phase-3
  //    engine-start window, or worse, never come up at all when the engine
  //    never reaches Ready.
  // 2. registerEngineFailureSubscriber and the notification occurrence
  //    consumer still wire up inside startEngineAndRestore (Task 13 / F5),
  //    consuming this instance via closure — but BEFORE supervisor.start()
  //    and BOTH of its early-return branches (start() throwing, or landing
  //    in a non-Ready state). That is why occurrenceDispatcher's
  //    drainAtStartup() is called from those two early-return branches
  //    too, not only after a successful Ready: it still redelivers
  //    whatever must-reach task occurrence the outbox is holding from a
  //    prior boot even when the engine itself never comes up this boot.
  //    These consumers only close over module-level bindings that don't
  //    depend on the engine, so nothing about registering them early is
  //    unsafe. (The Node/server shell has no engine-readiness gate at all
  //    — this ordering makes the Electron shell's must-reach behavior
  //    converge with it instead of diverging on a failed boot.)
  notificationCenter = new NotificationCenter({
    store: motrixDb,
    emit: eventBus.emit.bind(eventBus),
    getHiddenKinds: () => getHiddenNotificationKinds(settingsManager.getApp()),
    log,
  })
  const disposeNotificationIpc = registerNotificationIpc({
    notificationCenter,
    trackAsyncWork: (operation) => mainProcessWork.run(operation, false),
  })

  // The main window can mount before the full IPC ingress is ready. The
  // application-menu bridge subscribes and immediately publishes the current
  // snapshot so an early renderer query is reconciled without losing state.
  const disposeApplicationMenuIpc = registerApplicationMenuIpc({
    menuManager: menuManager as MenuManager,
    windowManager,
    trackAsyncWork: (operation) => mainProcessWork.run(operation),
  })

  let createSelectedTask!: (
    req: import('@shared/schemas/add-task').TaskCreateRequest
  ) => Promise<import('@shared/schemas/add-task').TaskCreateCommandResult>
  const selections = new MediaSelectionQueue({
    records: new MediaSelectionRecords(
      motrixDb,
      taskManager,
      publishTaskUpdate,
      pluginCapHost.secrets
    ),
    events: eventBus,
    userDataDir: platform.userDataDir,
    tool: shellYtdlpResolver,
    validateRoute: (proxy) => {
      if (
        proxy?.trim() &&
        appliedDownloadProxyPolicy.snapshot()?.noProxy !== ''
      )
        throw new Error('proxy')
    },
    settings: () => settingsManager.getMedia(),
    task: (id) => taskManager.getById(id),
    directory: canonicalizeSaveDir,
    create: (req) => createSelectedTask(req),
    runTaskMutation: (ids, operation) =>
      activeTaskInspectorActivityRuntime.runTaskMutation(ids, operation),
    changed: () => eventBus.emit(Events.MediaSelectionChanged),
  })
  mediaSelections = selections
  const disposeCommandHandlers = registerCommandHandlers({
    downloadQueues,
    pageTransfers: transfers,
    mediaSelections: selections,
    bindMediaCreate: (fn) => {
      createSelectedTask = fn
    },
    ytdlpInstaller: ytdlpInstallation.installer,
    btStorageRuntime: pluginRuntime.finalize,
    persistBtStorage: (task, source, target) =>
      sessionManager.persistBtStorage(task, source, target),
    rendererRecovery,
    operationService: pluginRuntime.operations,
    mediaMetaStore,
    cliToolService,
    supervisor,
    dnsFallback: { reset: () => dnsFallbackConsumer?.reset() },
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
    sessionManager,
    settingsManager,
    applyLocale: (language) => enqueueLocaleUpdate(language, true),
    protocolManager,
    windowManager,
    natManager,
    torrentParser,
    adapter,
    taskManager,
    updateManager,
    // Startup barrier for UI-initiated creates (AddTask window, motrix://
    // protocol, .torrent file-open) — same restore race as bridge submits.
    waitForTasksReady: () => mainProcessWork.waitForStartup(),
    trackAsyncWork: (operation) => mainProcessWork.run(operation),
    trackerManager,
    contextStore,
    finalNamePicker,
    torrentMetaStore,
    fileCleanupService,
    eventBus,
    notificationCenter,
    motrixDatabase: motrixDb,
    geoipManager,
    proxyApplier,
    appliedDownloadProxyPolicy,
    pluginRegistry,
    pluginStateStore,
    // biome-ignore lint/style/noNonNullAssertion: assigned before registerCommandHandlers
    pluginHost: pluginHost!,
    pluginInstaller,
    pluginGrants,
    capabilityHost: pluginCapHost,
    userDataDir: platform.userDataDir,
    pluginActivation,
    hookAuditLog,
    hookOrchestrator,
    // biome-ignore lint/style/noNonNullAssertion: assigned just above in this block
    bridgeManager: bridgeManager!,
    ytdlpResolveMedia,
    magnetTracker: activeMagnetTracker,
    activityRecorder: activeTaskActivityService,
    persistTask,
    persistTaskWithPluginMetadata: pluginRuntime.persistTaskWithPluginMetadata,
    persistTaskWithOccurrence,
    occurrenceDispatcher,
    recordTransition: (input) =>
      activeTaskInspectorActivityRuntime.recordTransition(input),
    deleteParentTasks: (taskIds, deleteParents) =>
      activeTaskInspectorActivityRuntime.deleteParentTasks(
        taskIds,
        deleteParents
      ),
    runTaskMutation: (taskIds, operation) =>
      activeTaskInspectorActivityRuntime.runTaskMutation(taskIds, operation),
    parentTaskCreated: (task, persistParent) =>
      activeTaskInspectorActivityRuntime.parentTaskCreated(task, persistParent),
    publishTaskUpdate,
    publishTaskUpdateNow,
    registryClient,
    pluginFetch: pluginHttpClient.fetch,
    hostVersion: app.getVersion(),
    builtinUpdater,
    overlayDir,
  })
  const disposeQueryHandlers = registerQueryHandlers({
    downloadQueues,
    ytdlpInstaller: ytdlpInstallation.installer,
    detectYtdlp: () => {
      shellYtdlpResolver.invalidate()
      return shellYtdlpResolver.location()
    },
    getResolvedLanguage: () => resolvedApplicationLocale,
    mediaMetaStore,
    cliToolService,
    taskManager,
    statsAggregator,
    speedHistoryStore,
    transferStats: activeTransferStats,
    taskActivityService: activeTaskActivityService,
    taskSpeedHistoryStore,
    taskInspectorActivityRuntime: activeTaskInspectorActivityQuery,
    waitForTasksReady: () => mainProcessWork.waitForStartup(),
    trackAsyncWork: (operation) => mainProcessWork.run(operation, false),
    supervisor,
    settingsManager,
    natManager,
    trackerManager,
    engineAdapter: adapter,
    appliedDownloadProxyPolicy,
    motrixDatabase: motrixDb,
    geoipManager,
    pluginRegistry,
    registryClient,
    pluginGrants,
    pluginsDir,
    capabilityHost: pluginCapHost,
    hostVersion: app.getVersion(),
    userDataDir: platform.userDataDir,
    speedLimitController,
    updateManager,
  })
  const disposeDownloadProgress = setupDownloadProgress({
    eventBus,
    getTasks: () => taskManager.getAll(),
    isEnabled: () => settingsManager.getApp().showDownloadProgress,
    setTaskbarProgress: (progress) =>
      windowManager.setTaskbarProgress(progress),
  })
  const disposeCompletionShutdown = setupCompletionShutdown({
    getMainWindow: () => windowManager.get('main') ?? null,
    showMainWindow: () => windowManager.show('main'),
    eventBus,
    getTasks: () => taskManager.getAll(),
    isReady: () =>
      mainProcessWork.isAccepting() &&
      supervisor.getState() === EngineState.Ready &&
      rpcClient.isConnected(),
    waitForReady: () => mainProcessWork.waitForStartup(),
    prepare: () => mainProcessWork.prepareForPowerAction(),
    save: async () => {
      // Check the engine too: an in-flight or external add may not yet have a parent row.
      const stats = await adapter.getGlobalStats()
      const seeding = taskManager
        .getAll()
        .filter((task) => task.status === TaskStatus.Seeding).length
      if (stats.waitingTasks > 0 || stats.activeTasks > seeding)
        throw new Error('Engine still has unfinished downloads')
      await sessionManager.save()
    },
    broadcast: (state) =>
      windowManager.broadcast(Events.CompletionShutdownChanged, state),
    translate: (key, params = {}) => i18n.t(key, params),
    logError: (err) => log.warn({ err }, 'completion shutdown failed'),
  })
  disposeIpcIngress = () => {
    disposeLegacyImportIpc()
    disposeDownloadProgress()
    disposeCompletionShutdown()
    ytdlpInstallation.installer.cancel()
    disposeCommandHandlers()
    disposeQueryHandlers()
    disposeNotificationIpc()
    disposeApplicationMenuIpc()
  }

  // Plugin log stream: forward every ring-buffer entry to renderers as
  // `${Events.PluginLog}:<pluginId>`. Renderers subscribe to that suffixed
  // channel via `window.motrix.on(`event:pluginLog:${id}`, ...)`. We never
  // unsubscribe — the host lives for the app lifetime.
  pluginCapHost.subscribeLog((pluginId, entry) => {
    windowManager.broadcast(`${Events.PluginLog}:${pluginId}`, entry)
  })

  setupPowerManager(eventBus)

  // menuManager is assigned and install()ed above — non-null by this point
  const activeMenuManager = menuManager as MenuManager
  trayHandle = setupTray({
    eventBus,
    settingsManager,
    menuManager: activeMenuManager,
    protocolManager,
    extraResourceDir: platform.extraResourceDir,
    toggleMainWindow: () => windowManager.toggle('main'),
  })

  launcher.flushDeferred()

  // ── Phase 3: Background tasks (no blocking) ───────────────
  // NAT discovery, engine start, and add-task window creation
  // all run in the background — none of them need to complete
  // before the user can see and interact with the main window.

  const startupNatManager = natManager
  if (settingsManager.get().nat.enabled && startupNatManager) {
    runShellAsyncWork('NAT manager start', () => startupNatManager.start())
  }

  const startupTrackerManager = trackerManager
  if (startupTrackerManager) {
    runShellAsyncWork('tracker manager init', () =>
      startupTrackerManager.init()
    )
  }

  void mainProcessWork
    .startStartup(async () => {
      // Finish the non-engine proxy scopes before startup commits the exact
      // aria2 route. This prevents a late non-Ready apply result from
      // overwriting the Ready snapshot.
      await proxyReady
      if (!mainProcessWork.isAccepting()) return
      return startEngineAndRestore(engineSettings.sessionSaveInterval, adapter)
    })
    .catch((err) => {
      log.error({ err }, 'engine start/restore failed')
    })

  const bridgeEnabled = settingsManager.getApp().browserBridgeEnabled
  const startupBridgeManager = bridgeManager
  if (startupBridgeManager) {
    runShellAsyncWork(bridgeEnabled ? 'bridge start' : 'bridge cleanup', () =>
      bridgeEnabled
        ? startupBridgeManager.start()
        : startupBridgeManager.setEnabled(false)
    )
  }

  setTimeout(() => {
    if (!mainProcessWork.isAccepting()) return
    if (settingsManager.getApp().lightweightMode) return
    log.info('precreating add-task window')
    windowManager.precreate('add-task')
  }, 2000)
}

app.on('ready', () => {
  void mainProcessWork.run(initializeMainProcess).catch((err) => {
    if (
      !mainProcessWork.isAccepting() &&
      err instanceof Error &&
      err.message === 'AsyncWorkTracker is stopped'
    ) {
      return
    }
    log.error({ err }, 'main process initialization failed')
    if (err instanceof PortableProfileError) {
      dialog.showErrorBox(
        i18n.t('settings.portable.title'),
        i18n.t('settings.portable.recoveryError')
      )
      void requestForcedQuit('portable-startup-failed')
    }
  })
})

// ─── Shutdown ───────────────────────────────────────────

const t = i18n.t.bind(i18n)

async function showQuitConfirmation(activeCount: number): Promise<{
  confirmed: boolean
  dontAskAgain: boolean
}> {
  const leaveModal = rendererRecovery?.supervisor.enterModal()
  try {
    const { response, checkboxChecked } = await dialog.showMessageBox({
      type: 'question',
      buttons: [t('common.cancel'), t('quit.confirm.quitButton')],
      defaultId: 0,
      cancelId: 0,
      message: t('quit.confirm.message', { count: activeCount }),
      detail: t('quit.confirm.detail'),
      checkboxLabel: t('quit.confirm.dontAskAgain'),
      checkboxChecked: false,
    })
    return { confirmed: response === 1, dontAskAgain: checkboxChecked }
  } catch {
    return { confirmed: true, dontAskAgain: false } // fail-open
  } finally {
    leaveModal?.()
  }
}

function beginShutdown(): void {
  graphicsRuntime?.stop()
  // quitController.phase is already 'shutting-down' (set synchronously before
  // this call). app.quit() below re-fires before-quit synchronously; the guard
  // there relies on the phase already being terminal.
  windowManager?.setWillQuit(true) // Never before/during quit confirmation.
  supervisor?.prepareForShutdown()
  // Drain a pending coalesced TaskUpdated while consumers are still attached.
  taskUpdatePublisher.flush()
  rendererRecovery?.dispose()
  // Tear down renderer ingress before removing ipcMain handlers. Service
  // shutdown emits final state-change events (for example NAT stopped), and a
  // still-live renderer can react by invoking queries after their handlers
  // have been removed.
  windowManager?.destroyAll()
  trayHandle?.prepareForQuit()
  menuManager?.dispose()
  osNotificationBridge?.dispose()

  void performCleanup()
    .catch(() => {})
    .finally(() => app.quit())
}

function prepareForSessionEnd(): void {
  // Mark exit expected on session-end or powerMonitor shutdown. The
  // ordinary quit flow performs the graceful stop later.
  supervisor?.prepareForShutdown()
  quitController.markSessionEnding()
}

const quitController = new QuitController({
  getWarnBeforeQuit: () => settingsManager.getApp().warnBeforeQuit,
  getActiveCount: () => countActiveDownloads(taskManager.getAll()),
  confirm: showQuitConfirmation,
  persistDisableWarn: () =>
    settingsManager.update({ app: { warnBeforeQuit: false } }).then(() => {}),
  beginShutdown,
})

if (!distributionContext.isWindowsPackage && !portableProfile) {
  registerUpdateQuitPreparation({
    updater: nativeAutoUpdater,
    markForceQuit: () => quitController.markForceQuit(),
    setWillQuit: (value) => windowManager?.setWillQuit(value),
  })
}

const requestForcedQuit = (reason: string) => {
  log.info({ reason }, 'received forced quit request')
  quitController.requestForcedQuit()
}

registerTerminationSignalHandlers(requestForcedQuit)
if (rendererUrlPolicy.isDevelopmentServer) {
  registerDevShutdownHandler(() => requestForcedQuit('dev-runner'))
}

app.on('before-quit', (event) => {
  // (1) terminal re-entry from beginShutdown()'s app.quit() — must proceed.
  if (quitController.phase === 'shutting-down') return
  // (2) from here we drive quit manually.
  event.preventDefault()
  // (3) dialog already open — ignore re-entrant quit requests.
  if (quitController.phase === 'confirming') return
  // (4) idle → let the controller decide.
  quitController.requestQuit()
})

// ─── Lifecycle ──────────────────────────────────────────

app.on('window-all-closed', () => {
  // Keep running — main window is just hidden
})

app.on('activate', () => {
  windowManager?.show('main')
})
