import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { TaskActivityService } from '@core/activity'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import { createGetEngineTaskOptionsHandler } from '@core/engine/get-engine-task-options'
import { normalizeTaskOutputPath } from '@core/fs/task-output-path'
import type { GeoIPManager } from '@core/geoip/geo-ip-manager'
import { createGetGeoIPStatusHandler } from '@core/geoip/get-geo-ip-status'
import type { FfmpegDetectionResult } from '@core/plugin/capabilities/ffmpeg-detect'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import { readCommandGraph } from '@core/plugin/commands/command-graph'
import type { GrantsManager } from '@core/plugin/grants/grants-manager'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import {
  buildContributionIndex,
  checkPluginCompatibility,
  computePluginHookRank,
  readPluginConfig,
} from '@core/plugin/queries'
import type { RegistryClient } from '@core/plugin/registry/registry-client'
import type { MotrixDatabase } from '@core/session/motrix-database'
import { createDirectoryPreferencesHandlers } from '@core/settings/directory-preferences'
import { createGetDownloadsSettingsDraftHandler } from '@core/settings/downloads-settings'
import { createGetGeneralSettingsDraftHandler } from '@core/settings/general-settings'
import type { SettingsManager } from '@core/settings/settings-manager'
import type { SpeedLimitController } from '@core/speed-limit/speed-limit-controller'
import type {
  SpeedHistoryStore,
  StatsAggregator,
  TaskSpeedHistoryStore,
  TransferStatsRuntime,
} from '@core/stats'
import { createGetBtTransferPolicyHandler } from '@core/task/bt-transfer-policy'
import { createGetTaskHttpRetryAvailabilityHandler } from '@core/task/direct-task-retry'
import { createGetTaskFilesHandler } from '@core/task/get-task-files'
import { createGetTaskPeersHandler } from '@core/task/get-task-peers'
import { createGetTaskPiecesHandler } from '@core/task/get-task-pieces'
import type { MediaMetaStore } from '@core/task/media-meta-store'
import { slimTasksForBroadcast } from '@core/task/slim-task-for-broadcast'
import type { TaskManager } from '@core/task/task-manager'
import { createTaskSourcesHandlers } from '@core/task/task-sources'
import type { TrackerManager } from '@core/tracker'
import { discoveryQuery } from '@core/tracker/task-discovery'
import type { SupportedLocale } from '@shared/constants/locales'
import { publicSettings } from '@shared/lib/public-settings'
import type { QueryHandlerMap } from '@shared/protocol/handler-types'
import { Queries } from '@shared/protocol/queries'
import {
  type CheckTaskFileExistsResult,
  checkTaskFileExistsPayloadSchema,
} from '@shared/schemas/check-task-file'
import { PluginLogRequestSchema } from '@shared/schemas/plugin-logs'
import { taskTrackerRequestSchema } from '@shared/schemas/task-tracker'
import type { GetTransferStatsParams } from '@shared/types/stats'
import type { DownloadTask, TaskFile } from '@shared/types/task'
import type { GetTaskActivityParams } from '@shared/types/task-activity'

/** Electron 与 Server 双端共享查询处理器所需的宿主无关依赖集合。 */
export interface CoreQueryContext {
  getResolvedLanguage: () => SupportedLocale
  taskManager: TaskManager
  statsAggregator: StatsAggregator
  speedHistoryStore: SpeedHistoryStore
  transferStats: TransferStatsRuntime
  taskActivityService: TaskActivityService
  taskSpeedHistoryStore: TaskSpeedHistoryStore
  taskInspectorActivityRuntime: {
    snapshot(params: unknown): unknown
  }
  waitForTasksReady?: () => Promise<void>
  supervisor: EngineSupervisor
  reconcileTaskFiles?: (
    task: DownloadTask,
    files: readonly TaskFile[]
  ) => Promise<DownloadTask>
  settingsManager: SettingsManager
  magnetTrackerAllowList?: readonly string[]
  trackerManager: TrackerManager
  engineAdapter: EngineAdapter
  mediaMetaStore: MediaMetaStore
  motrixDatabase: MotrixDatabase
  geoipManager: Pick<GeoIPManager, 'getStatus' | 'isEnabled' | 'lookupCountry'>
  pluginRegistry: PluginRegistry
  registryClient: RegistryClient
  pluginGrants: GrantsManager
  pluginsDir: string
  capabilityHost: CapabilityHost
  hostVersion: string
  speedLimitController: SpeedLimitController
  detectFfmpeg: () => Promise<FfmpegDetectionResult>
}

/** 构造 Electron 与 Server 完全一致的共享查询处理器集合。 */
export function buildCoreQueryHandlers(ctx: CoreQueryContext): QueryHandlerMap {
  const {
    taskManager,
    statsAggregator,
    speedHistoryStore,
    transferStats,
    taskActivityService,
    taskSpeedHistoryStore,
    taskInspectorActivityRuntime,
    waitForTasksReady,
    supervisor,
    settingsManager,
    trackerManager,
    engineAdapter,
    mediaMetaStore,
    motrixDatabase,
    geoipManager,
    pluginRegistry,
    registryClient,
    pluginGrants,
    pluginsDir,
    capabilityHost,
    hostVersion,
    speedLimitController,
    detectFfmpeg,
  } = ctx

  return {
    [Queries.ListTasks]: async () => {
      await waitForTasksReady?.()
      // 与 TaskUpdated 广播保持同一精简投影，避免首屏与推送结构不一致
      return slimTasksForBroadcast(taskManager.getAll())
    },

    [Queries.GetTaskDetail]: async (taskId: string) => {
      await waitForTasksReady?.()
      return taskManager.getById(taskId) ?? null
    },

    [Queries.GetStats]: async () => statsAggregator.getStats(),

    [Queries.GetSpeedHistory]: async (params?: { limit?: number }) =>
      speedHistoryStore.snapshot(params?.limit),

    [Queries.GetTransferStats]: async (params: GetTransferStatsParams) =>
      transferStats.snapshot(params),

    [Queries.GetTaskActivity]: async (params: GetTaskActivityParams) =>
      taskActivityService.snapshot(params),

    [Queries.GetTaskSpeedHistory]: async (params: {
      taskId: string
      limit?: number
    }) => taskSpeedHistoryStore.snapshot(params.taskId, params.limit),

    [Queries.GetTaskInspectorActivity]: async (params: unknown) => {
      await waitForTasksReady?.()
      return taskInspectorActivityRuntime.snapshot(params)
    },

    [Queries.GetDownloadsSettingsDraft]:
      createGetDownloadsSettingsDraftHandler(settingsManager),
    [Queries.GetGeneralSettingsDraft]:
      createGetGeneralSettingsDraftHandler(settingsManager),
    [Queries.GetDirectoryPreferences]:
      createDirectoryPreferencesHandlers(settingsManager).get,

    [Queries.GetSettingsFileLocation]: async () => ({
      path: settingsManager.getFilePath(),
    }),
    [Queries.GetSettings]: async () => ({
      ...publicSettings(settingsManager.get()),
      resolvedLanguage: ctx.getResolvedLanguage(),
    }),

    [Queries.GetEngineStatus]: async () => supervisor.getStatus(),

    [Queries.GetEngineDiagnostics]: async () => supervisor.diagnose(),

    [Queries.GetSpeedLimitState]: async () => speedLimitController.getState(),

    [Queries.GetTaskHttpRetryAvailability]:
      createGetTaskHttpRetryAvailabilityHandler(taskManager, engineAdapter),
    [Queries.GetTaskDiscovery]: discoveryQuery(
      taskManager,
      engineAdapter,
      () => settingsManager.getEngine().magnetResolveTimeout,
      ctx.magnetTrackerAllowList,
      () => settingsManager.get().tracker.pinned
    ),
    [Queries.GetTaskSources]: createTaskSourcesHandlers({
      taskManager,
      engine: engineAdapter,
    }).get,
    [Queries.GetBtTransferPolicy]: createGetBtTransferPolicyHandler({
      taskManager,
      engine: engineAdapter,
    }),
    [Queries.GetTaskFiles]: createGetTaskFilesHandler({
      reconcileTaskFiles: ctx.reconcileTaskFiles,
      mediaMetaStore,
      db: motrixDatabase,
      taskManager,
      engine: engineAdapter,
    }),

    [Queries.GetTaskPieces]: createGetTaskPiecesHandler({
      engineAdapter,
      taskManager,
    }),

    [Queries.GetTaskPeers]: createGetTaskPeersHandler({
      engineAdapter,
      taskManager,
      geoipManager,
    }),

    [Queries.GetTaskTrackerPlan]: async (raw: unknown) => {
      const { taskId, engineGid } = taskTrackerRequestSchema.parse(raw)
      return trackerManager.getTaskTrackerPlan(taskId, engineGid)
    },

    [Queries.GetTrackerList]: async () => trackerManager.getCuratedList(),

    [Queries.GetTrackerSyncStatus]: async () => trackerManager.getSyncStatus(),

    [Queries.GetTrackerSources]: async () =>
      settingsManager.get().tracker.sources,

    [Queries.GetGeoIPStatus]: createGetGeoIPStatusHandler({ geoipManager }),

    [Queries.GetFfmpegDetection]: async () =>
      capabilityHost.ffmpeg.refreshDetection(detectFfmpeg),

    [Queries.GetEngineTaskOptions]: createGetEngineTaskOptionsHandler({
      engine: engineAdapter,
    }),

    [Queries.ListPlugins]: async () => pluginRegistry.list(),

    [Queries.GetPluginManifest]: async (id: string) =>
      pluginRegistry.get(id)?.manifest ?? null,

    [Queries.GetRegistryStatus]: async () => registryClient.status(),

    [Queries.ListRegistryPlugins]: async () => registryClient.list(hostVersion),

    [Queries.GetRegistryPlugin]: async (id: string) =>
      registryClient.get(id, hostVersion),

    [Queries.GetPluginCommandGraph]: async () =>
      readCommandGraph(
        path.join(pluginsDir, '_audit', 'command-invokes.ndjson')
      ),

    [Queries.GetPluginLogState]: async (payload: unknown) => {
      const { pluginId } = PluginLogRequestSchema.parse(payload)
      return capabilityHost.getLogState(pluginId)
    },

    [Queries.GetPluginLogs]: async (params: {
      pluginId: string
      limit?: number
    }) => capabilityHost.getTail(params.pluginId, params.limit ?? 100),

    [Queries.GetPluginConfig]: async (pluginId: string) =>
      readPluginConfig(settingsManager.get(), pluginId),

    [Queries.GetPluginGrants]: async (pluginId: string) =>
      pluginGrants.getGrants(pluginId),

    [Queries.ListPluginGrants]: async () => pluginGrants.listAllGrants(),

    [Queries.GetContributionIndex]: async () =>
      buildContributionIndex(pluginRegistry.entries()),

    [Queries.CheckPluginCompatibility]: async (params: {
      manifest: Parameters<typeof checkPluginCompatibility>[0]
      origin?: 'community' | 'builtin'
    }) =>
      checkPluginCompatibility(params.manifest, hostVersion, {
        origin: params.origin,
      }),

    [Queries.GetPluginHookRank]: async (params: {
      pluginId: string
      hook: string
    }) =>
      computePluginHookRank(
        pluginRegistry.entries(),
        params.pluginId,
        params.hook
      ),

    [Queries.CheckTaskFileExists]: async (
      payload: unknown
    ): Promise<CheckTaskFileExistsResult> => {
      const { taskId } = checkTaskFileExistsPayloadSchema.parse(payload)
      const task = taskManager.getById(taskId)
      if (!task) return { exists: false, unavailable: true }

      try {
        const outputPath = normalizeTaskOutputPath(
          task.finalPath || task.diskPath,
          process.platform
        )
        await stat(outputPath)
        return { exists: true }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
        return { exists: false, unavailable: true }
      }
    },
  }
}
