import { DEFAULT_APP_SETTINGS } from '@shared/schemas/app-settings'
import { DEFAULT_BRIDGE_SETTINGS } from '@shared/schemas/bridge-settings'
import { DEFAULT_DASHBOARD_LAYOUT } from '@shared/schemas/dashboard-layout'
import { DEFAULT_ENGINE_SETTINGS } from '@shared/schemas/engine-settings'
import { DEFAULT_GEOIP_SETTINGS } from '@shared/schemas/geoip-settings'
import { DEFAULT_MEDIA_SETTINGS } from '@shared/schemas/media-settings'
import { DEFAULT_NAT_SETTINGS } from '@shared/schemas/nat-settings'
import { DEFAULT_ONBOARDING_STATE } from '@shared/schemas/onboarding-state'
import { DEFAULT_PROXY_SETTINGS } from '@shared/schemas/proxy-settings'
import { DEFAULT_SPEED_LIMIT_SETTINGS } from '@shared/schemas/speed-limit'
import { DEFAULT_TRACKER_SETTINGS } from '@shared/schemas/tracker-settings'
import type { AppSettings, MotrixAppSettings } from '@shared/types/settings'

export interface AllSettingsOverrides {
  version?: number
  app?: Partial<MotrixAppSettings>
  engine?: Partial<AppSettings['engine']>
  onboarding?: Partial<AppSettings['onboarding']>
  proxy?: Partial<AppSettings['proxy']>
  nat?: Partial<AppSettings['nat']>
  tracker?: Partial<AppSettings['tracker']>
  geoip?: Partial<AppSettings['geoip']>
  bridge?: Partial<AppSettings['bridge']>
  media?: Partial<AppSettings['media']>
  dashboard?: Partial<AppSettings['dashboard']>
  speedLimit?: Partial<AppSettings['speedLimit']>
  plugins?: AppSettings['plugins']
  windowState?: AppSettings['windowState']
}

/** 生成完整的默认 AppSettings 副本并按区块浅合并覆盖字段（Node/jsdom 双端可用）。 */
export function makeAppSettings(
  overrides: AllSettingsOverrides = {}
): AppSettings {
  return {
    version: overrides.version ?? 14,
    app: {
      ...structuredClone(DEFAULT_APP_SETTINGS),
      ...overrides.app,
    },
    engine: {
      ...structuredClone(DEFAULT_ENGINE_SETTINGS),
      ...overrides.engine,
    },
    onboarding: {
      ...structuredClone(DEFAULT_ONBOARDING_STATE),
      ...overrides.onboarding,
    },
    proxy: {
      ...structuredClone(DEFAULT_PROXY_SETTINGS),
      ...overrides.proxy,
    },
    nat: {
      ...structuredClone(DEFAULT_NAT_SETTINGS),
      ...overrides.nat,
    },
    tracker: {
      ...structuredClone(DEFAULT_TRACKER_SETTINGS),
      ...overrides.tracker,
    },
    geoip: {
      ...structuredClone(DEFAULT_GEOIP_SETTINGS),
      ...overrides.geoip,
    },
    bridge: {
      ...structuredClone(DEFAULT_BRIDGE_SETTINGS),
      ...overrides.bridge,
    },
    media: {
      ...structuredClone(DEFAULT_MEDIA_SETTINGS),
      ...overrides.media,
    },
    dashboard: {
      ...structuredClone(DEFAULT_DASHBOARD_LAYOUT),
      ...overrides.dashboard,
    },
    speedLimit: {
      ...structuredClone(DEFAULT_SPEED_LIMIT_SETTINGS),
      ...overrides.speedLimit,
    },
    plugins: structuredClone(overrides.plugins ?? {}),
    windowState: structuredClone(overrides.windowState ?? {}),
  }
}

/** 仅生成 app 区块的默认设置副本并合并覆盖字段。 */
export function makeMotrixAppSettings(
  overrides: Partial<MotrixAppSettings> = {}
): MotrixAppSettings {
  return {
    ...structuredClone(DEFAULT_APP_SETTINGS),
    ...overrides,
  }
}
