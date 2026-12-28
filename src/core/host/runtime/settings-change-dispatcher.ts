import type { EventBus } from '@core/events/event-bus'
import type { GeoIPManager } from '@core/geoip/geo-ip-manager'
import type { SettingsManager } from '@core/settings/settings-manager'
import type { SpeedLimitController } from '@core/speed-limit/speed-limit-controller'
import { Events } from '@shared/protocol/events'

type FullSettings = ReturnType<SettingsManager['get']>

export interface SettingsChangeDispatchDeps {
  eventBus: EventBus
  geoipManager?: Pick<GeoIPManager, 'onSettingsChanged'> | null
  speedLimitController?: Pick<SpeedLimitController, 'recompute'> | null
  /** 可选异步包装器（Server 侧用于在停机追踪器内执行 GeoIP 切换）。 */
  scheduleGeoipChange?: (operation: () => Promise<void>) => void
}

/** 统一分发 Electron 与 Server 共享的设置变更事件及 GeoIP/限速联动。 */
export function dispatchSettingsChangedEvents(
  old: FullSettings,
  updated: FullSettings,
  deps: SettingsChangeDispatchDeps
): void {
  const { eventBus, geoipManager, speedLimitController, scheduleGeoipChange } =
    deps

  eventBus.emit(Events.SettingsChanged, { old, updated })

  if (
    old.media.ytdlpEnabled !== updated.media.ytdlpEnabled ||
    old.media.autoDetectMediaLinks !== updated.media.autoDetectMediaLinks ||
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

  if (
    geoipManager &&
    (old.geoip.enabled !== updated.geoip.enabled ||
      old.geoip.source !== updated.geoip.source)
  ) {
    const apply = () => geoipManager.onSettingsChanged(old.geoip, updated.geoip)
    if (scheduleGeoipChange) {
      scheduleGeoipChange(apply)
    } else {
      void apply()
    }
  }
}
