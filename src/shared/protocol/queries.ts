export const Queries = {
  GetNasSettings: 'query:getNasSettings',
  GetPortableMode: 'query:getPortableMode',
  GetGraphicsRecoveryNotice: 'query:getGraphicsRecoveryNotice',
  GetRendererSession: 'query:getRendererSession',
  GetLegacyImportNavigation: 'query:getLegacyImportNavigation',
  GetLegacyBtActivationAvailability: 'query:getLegacyBtActivationAvailability',
  GetLegacyHttpActivationAvailability:
    'query:getLegacyHttpActivationAvailability',
  DiscoverLegacyImport: 'query:discoverLegacyImport',
  ScanLegacyImport: 'query:scanLegacyImport',
  GetLegacyImportRun: 'query:getLegacyImportRun',
  GetCompletionShutdown: 'query:getCompletionShutdown',
  GetDownloadsSettingsDraft: 'query:getDownloadsSettingsDraft',
  GetDisclaimerState: 'query:getDisclaimerState',
  ListTasks: 'query:listTasks',
  GetTaskDetail: 'query:getTaskDetail',
  GetTaskHttpRetryAvailability: 'query:getTaskHttpRetryAvailability',
  GetStats: 'query:getStats',
  GetTaskSpeedHistory: 'query:getTaskSpeedHistory',
  GetTaskInspectorActivity: 'query:getTaskInspectorActivity',
  GetGeneralSettingsDraft: 'query:getGeneralSettingsDraft',
  GetDirectoryPreferences: 'query:getDirectoryPreferences',
  ListServerDirectoryLocations: 'query:listServerDirectoryLocations',
  GetSettings: 'query:getSettings',
  GetSettingsFileLocation: 'query:getSettingsFileLocation',
  GetSystemAccentColor: 'query:getSystemAccentColor',
  GetUpdateState: 'query:getUpdateState',
  GetSystemProxy: 'query:getSystemProxy',
  ListPlugins: 'query:listPlugins',
  GetPluginManifest: 'query:getPluginManifest',
  // Spec §10 L2875 — formerly `GetPluginSettings`; renamed for terminology
  // alignment with `appSettings.plugins[<id>].config` (spec §7 L2329-2333).
  GetPluginConfig: 'query:getPluginConfig',
  // Spec §I30 — current optional-permission grants (per-plugin) from
  // `_install.json.grants`. Returns `GrantsMap`.
  GetPluginGrants: 'query:getPluginGrants',
  // Bulk variant for PluginsPage / PluginCard audience computation.
  // Returns `Record<pluginId, GrantsMap>` for every discovered community
  // plugin. Cheap (one IPC + N disk reads) compared to per-card queries.
  ListPluginGrants: 'query:listPluginGrants',
  GetPluginCommandGraph: 'query:getPluginCommandGraph',
  GetPluginLogs: 'query:getPluginLogs',
  GetPluginLogState: 'query:getPluginLogState',
  // Remote plugin registry (dl.motrix.app) — read-side directory queries.
  // Entries come back annotated with a `compatible` host-version flag.
  // Contract: .claude/rules/plugin-registry.md.
  ListRegistryPlugins: 'query:listRegistryPlugins',
  GetRegistryStatus: 'query:getRegistryStatus',
  GetRegistryPlugin: 'query:getRegistryPlugin',
  // Spec §10 L2877 — aggregate snapshot of all enabled plugins'
  // contributions (commands, hooks, configurations). Drives the renderer's
  // Integrations tab and the contribution-aware Settings/Logs panels.
  GetContributionIndex: 'query:getContributionIndex',
  // Spec §10 L2878 — pre-install / pre-upgrade compatibility probe for a
  // manifest blob against the running host (engines.motrix range, runtime
  // permissions). Returns `{ok, code?, message?}`.
  CheckPluginCompatibility: 'query:checkPluginCompatibility',
  // Spec §10 L2880 — `{rank, total, role}` of a plugin within the sorted
  // hook chain for "rank #2 of 4" UI display.
  GetPluginHookRank: 'query:getPluginHookRank',
  GetBtTransferPolicy: 'query:getBtTransferPolicy',
  GetTaskFiles: 'query:getTaskFiles',
  GetTaskSources: 'query:getTaskSources',
  GetTaskPieces: 'query:getTaskPieces',
  GetTaskPeers: 'query:getTaskPeers',
  GetEngineTaskOptions: 'query:getEngineTaskOptions',
  GetEngineStatus: 'query:getEngineStatus',
  GetEngineDiagnostics: 'query:getEngineDiagnostics',
  GetNatStatus: 'query:getNatStatus',
  GetNatDiagnostic: 'query:getNatDiagnostic',
  // Tracker
  GetTaskDiscovery: 'query:getTaskDiscovery',
  GetTaskTrackerPlan: 'query:getTaskTrackerPlan',
  GetTrackerList: 'query:getTrackerList',
  GetTrackerSyncStatus: 'query:getTrackerSyncStatus',
  GetTrackerSources: 'query:getTrackerSources',
  GetTaskBtTracker: 'query:getTaskBtTracker',
  // Save directory allowlist (web degradation, electron returns unrestricted)
  ListAllowedSaveDirs: 'query:listAllowedSaveDirs',
  ListServerDirectories: 'query:listServerDirectories',
  ValidateServerFile: 'query:validateServerFile',
  ValidateServerDirectory: 'query:validateServerDirectory',
  // GeoIP
  GetGeoIPStatus: 'query:getGeoIPStatus',
  // FFmpeg detection
  // Media settings: enriched ffmpeg detection (per-candidate state).
  // Consumed by the Media settings card to render the 4-row status table.
  GetFfmpegDetection: 'query:getFfmpegDetection',
  /** Locate the yt-dlp binary and report the version Settings would use. */
  GetYtdlpDetection: 'query:getYtdlpDetection',
  GetYtdlpInstallStatus: 'query:getYtdlpInstallStatus',
  GetFfmpegInstallStatus: 'query:getFfmpegInstallStatus',
  // Dashboard
  GetSpeedHistory: 'query:getSpeedHistory',
  GetTransferStats: 'query:getTransferStats',
  GetTaskActivity: 'query:getTaskActivity',
  GetSpeedLimitState: 'query:getSpeedLimitState',
  // Notifications
  // ListNotifications returns AppNotification[] (latest 100, createdAt desc).
  ListNotifications: 'query:listNotifications',
  // GetUnreadNotificationCount returns the unread badge count as a number.
  GetUnreadNotificationCount: 'query:getUnreadNotificationCount',
  GetCliToolStatus: 'query:getCliToolStatus',
  // Linux AppImage desktop integration; returns `AppImageIntegrationView`
  // ({ supported: false } outside a packaged Linux AppImage).
  GetAppImageIntegrationStatus: 'query:getAppImageIntegrationStatus',
  GetAppImageNativeHostStatus: 'query:getAppImageNativeHostStatus',
  GetLinuxDefaultAssociations: 'query:getLinuxDefaultAssociations',
  GetWindowsDefaultAssociations: 'query:getWindowsDefaultAssociations',
  GetApplicationMenu: 'query:getApplicationMenu',
  CheckTaskFileExists: 'query:checkTaskFileExists',
} as const

export type QueryChannel = (typeof Queries)[keyof typeof Queries]
