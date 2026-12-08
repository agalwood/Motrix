import type { DnsFallbackConsumer } from '@core/engine/aria2/dns-fallback'
import { dnsModeToAsyncDns } from '@core/engine/aria2/dns-fallback'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import type { EventBus } from '@core/events/event-bus'
import { cancelVerifiedFfmpegInstall } from '@core/ffmpeg/verified-install'
import type { GeoIPManager } from '@core/geoip/geo-ip-manager'
import { createUpdateGeoIPDatabaseHandler } from '@core/geoip/update-geo-ip-database'
import type { Logger } from '@core/logger'
import { publishEngineRestartRequired } from '@core/notifications/engine-restart-required'
import type { NotificationCenter } from '@core/notifications/notification-center'
import type { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import type { createProxyApplier } from '@core/proxy/applier'
import { applySavedSettings } from '@core/settings/apply-saved-settings'
import { createSaveDownloadsSettingsHandler } from '@core/settings/downloads-settings'
import { createSaveGeneralSettingsHandler } from '@core/settings/general-settings'
import type { SettingsManager } from '@core/settings/settings-manager'
import type { TaskManager } from '@core/task/task-manager'
import type { TrackerManager } from '@core/tracker'
import { Commands } from '@shared/protocol/commands'
import type { CommandHandlerMap } from '@shared/protocol/handler-types'
import {
  taskTrackerApplySchema,
  taskTrackerEditSchema,
} from '@shared/schemas/task-tracker'
import { EngineRecoveryAction } from '@shared/types/engine'
import type { ProxySettings } from '@shared/types/settings'
import type { DownloadTask } from '@shared/types/task'
import { z } from 'zod'

const engineRecoverySchema = z.object({
  action: z.enum(EngineRecoveryAction),
  expectedPid: z.number().int().positive().optional(),
})

function proxyChanged(a: ProxySettings, b: ProxySettings): boolean {
  return JSON.stringify(a) !== JSON.stringify(b)
}

type FullSettings = ReturnType<SettingsManager['get']>
type AppSectionSettings = ReturnType<SettingsManager['getApp']>

/** 双端共享引擎、设置、Tracker、GeoIP 与 FFmpeg 取消命令的依赖定义。 */
export interface CoreSettingsAndSystemCommandContext {
  log: Logger
  userDataDir: string
  supervisor: EngineSupervisor
  settingsManager: SettingsManager
  dnsFallback?: Pick<DnsFallbackConsumer, 'reset'>
  applyLocale?: (language: string) => Promise<void>
  geoipManager: Pick<GeoIPManager, 'triggerUpdate'>
  trackerManager: TrackerManager
  taskManager: TaskManager
  eventBus: EventBus
  notificationCenter: Pick<NotificationCenter, 'notify'>
  proxyApplier: ReturnType<typeof createProxyApplier>
  appliedDownloadProxyPolicy: AppliedDownloadProxyPolicy
  bridgeControl?: {
    setEnabled(enabled: boolean): Promise<void>
    restart(): Promise<void>
  }
  setUpdateChannel: (channel: AppSectionSettings['updateChannel']) => void
  /** 保存目录偏好设置时的路径校验（Server 侧校验白名单路径，Desktop 侧留空）。 */
  resolveFavoriteDirectory?: (value: string) => Promise<string>
  resolveDefaultDirectory?: (value: string) => Promise<string>
  /** SaveGeneralSettings 成功落盘后的宿主额外副作用（如 Desktop 同步自启）。 */
  onGeneralSettingsSaved?: (
    patch: Partial<AppSectionSettings>
  ) => void | Promise<void>
  /** UpdateSettings 落盘前的预处理（如 Desktop NAT 隐私弹窗或 Server 路径白名单校验）。 */
  prepareSettingsUpdate?: (
    oldFull: FullSettings,
    partial: unknown
  ) => Promise<unknown>
  /** UpdateSettings 代理生效后的宿主专属副作用（如 Desktop 自启与协议注册），可附加返回字段。 */
  applyHostSettingsEffects?: (
    oldFull: FullSettings,
    newFull: FullSettings,
    rawPartial: unknown
  ) => Promise<Record<string, unknown> | undefined>
  /** SyncTaskBtTracker 判定任务是否私密的可选钩子（Desktop 优先查数据库）。 */
  resolveTaskIsPrivate?: (task: DownloadTask) => boolean
}

/** 构建双端共享的引擎、设置、Tracker 与 GeoIP 命令处理器。 */
export function buildCoreSettingsAndSystemCommands(
  ctx: CoreSettingsAndSystemCommandContext
): CommandHandlerMap {
  const {
    log,
    userDataDir,
    supervisor,
    settingsManager,
    dnsFallback,
    geoipManager,
    trackerManager,
    taskManager,
    eventBus,
    notificationCenter,
    proxyApplier,
    appliedDownloadProxyPolicy,
    bridgeControl,
  } = ctx

  return {
    [Commands.CancelFfmpegInstall]: async (payload: unknown) => {
      z.undefined().parse(payload)
      cancelVerifiedFfmpegInstall(userDataDir)
    },

    [Commands.RestartEngine]: async () => {
      await supervisor.restart()
      return { ok: true }
    },

    [Commands.RecoverEngine]: async (payload: unknown) =>
      supervisor.recover(engineRecoverySchema.parse(payload)),

    [Commands.SaveDownloadsSettings]: createSaveDownloadsSettingsHandler(
      settingsManager,
      {
        resolveFavorite: ctx.resolveFavoriteDirectory,
        resolveDefaultDirectory: ctx.resolveDefaultDirectory,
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
        resolveFavorite: ctx.resolveFavoriteDirectory,
        resolveDefaultDirectory: ctx.resolveDefaultDirectory,
        applySavedApp: async (patch) => {
          await ctx.onGeneralSettingsSaved?.(patch)
          if (patch.defaultSaveDir !== undefined) {
            await supervisor.applyDefaultSaveDir(
              settingsManager.getApp().defaultSaveDir
            )
          }
        },
      }
    ),

    [Commands.UpdateSettings]: async (partial: unknown) => {
      const oldFull = settingsManager.get()
      const validatedPartial = ctx.prepareSettingsUpdate
        ? await ctx.prepareSettingsUpdate(oldFull, partial)
        : partial
      const proxySubmitted =
        typeof validatedPartial === 'object' &&
        validatedPartial !== null &&
        Object.hasOwn(validatedPartial, 'proxy')
      const result = await settingsManager.update(
        validatedPartial as Parameters<typeof settingsManager.update>[0]
      )
      return applySavedSettings(
        result,
        async () => {
          const newFull = settingsManager.get()

          // 代理策略涉及网络安全，须优先于其他运行时副作用应用，避免失败残留旧路由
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
              return proxyChanged(newFull.proxy, latestProxy)
                ? Promise.resolve({ downloadProxy: 'unchanged' } as const)
                : proxyApplier.applyAll(latestProxy)
            })
          }

          if (oldFull.app.updateChannel !== newFull.app.updateChannel) {
            ctx.setUpdateChannel(newFull.app.updateChannel)
          }

          if (
            oldFull.app.browserBridgeEnabled !==
            newFull.app.browserBridgeEnabled
          ) {
            await bridgeControl?.setEnabled(newFull.app.browserBridgeEnabled)
          }
          if (oldFull.bridge.fixedPort !== newFull.bridge.fixedPort) {
            await bridgeControl?.restart()
          }

          const hostExtra = await ctx.applyHostSettingsEffects?.(
            oldFull,
            newFull,
            partial
          )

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
            // 切换模式后重置自动回退闩锁，下次切回 auto 时重新乐观探测
            dnsFallback?.reset()
          }

          if (result.requiresRestart) {
            publishEngineRestartRequired(
              { eventBus, notificationCenter, log },
              result.changedRestartKeys
            )
          }

          return hostExtra ? { ...result, ...hostExtra } : result
        },
        (err) =>
          log.warn({ err }, 'settings saved but runtime application failed')
      )
    },

    [Commands.UpdateGeoIPDatabase]: createUpdateGeoIPDatabaseHandler({
      geoipManager,
    }),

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
      const isPrivate = ctx.resolveTaskIsPrivate
        ? ctx.resolveTaskIsPrivate(task)
        : (task.bt?.isPrivate ?? true)
      await trackerManager.syncBtTracker(task.id, params.engineGid, isPrivate)
    },
  }
}
