import type { MotrixAppSettings } from '@shared/schemas/app-settings'
import type { BridgeSettings } from '@shared/schemas/bridge-settings'
import type { DashboardLayoutSettings } from '@shared/schemas/dashboard-layout'
import type { EngineSettings } from '@shared/schemas/engine-settings'
import type { GeoIPSettings } from '@shared/schemas/geoip-settings'
import type { MediaSettings } from '@shared/schemas/media-settings'
import type { NatSettings } from '@shared/schemas/nat-settings'
import type { OnboardingState } from '@shared/schemas/onboarding-state'
import type { ProxySettings } from '@shared/schemas/proxy-settings'
import type { SpeedLimitSettings } from '@shared/schemas/speed-limit'
import type { TrackerSettings } from '@shared/schemas/tracker-settings'
import type { WindowState } from '@shared/schemas/window-bounds'
import type { PluginSettings } from './plugin'

// 所有持久化配置类型均从对应 Zod Schema 单一真相源推导，避免双轨漂移
export type {
  AppUpdateChannel,
  MotrixAppSettings,
} from '@shared/schemas/app-settings'
export type {
  DashboardLayoutSettings,
  DashboardTileHeight,
  DashboardTileId,
  DashboardTileLayout,
  DashboardTileSpan,
  DashboardTileWidth,
} from '@shared/schemas/dashboard-layout'
export type {
  DnsResolutionMode,
  EngineSettings,
} from '@shared/schemas/engine-settings'
export type { MediaSettings } from '@shared/schemas/media-settings'
export type { NatSettings } from '@shared/schemas/nat-settings'
export type { OnboardingState } from '@shared/schemas/onboarding-state'
export type { ProxySettings } from '@shared/schemas/proxy-settings'
export type {
  SpeedLimitAdaptive,
  SpeedLimitAutoSettings,
  SpeedLimitProfile,
  SpeedLimitSchedule,
  SpeedLimitSettings,
  SpeedLimitVideoApp,
  SpeedTestProvider,
  SpeedTestSettings,
  TurtleState,
} from '@shared/schemas/speed-limit'
export type { TrackerSettings } from '@shared/schemas/tracker-settings'
export type { WindowBounds, WindowState } from '@shared/schemas/window-bounds'

// 当前生效限速原因（运行时状态，不参与持久化）
export type SpeedLimitReason =
  | 'none'
  | 'base'
  | 'turtle'
  | 'schedule'
  | 'videoApp'
  | 'adaptive'

export interface AppSettings {
  version: number
  engine: EngineSettings
  app: MotrixAppSettings
  onboarding: OnboardingState
  nat: NatSettings
  proxy: ProxySettings
  plugins: PluginSettings
  tracker: TrackerSettings
  geoip: GeoIPSettings
  media: MediaSettings
  dashboard: DashboardLayoutSettings
  speedLimit: SpeedLimitSettings
  bridge: BridgeSettings
  windowState: Record<string, WindowState>
}
