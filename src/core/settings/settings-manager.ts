import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { getLogger } from '@core/logger'
import { ENGINE_PERFORMANCE_TUNING_KEYS } from '@shared/constants/engine-performance-profiles'
import {
  APP_RESTART_REQUIRED_KEYS,
  ENGINE_RESTART_REQUIRED_KEYS,
} from '@shared/constants/restart-keys'
import { AppError, ErrorCode } from '@shared/errors'
import type { BridgeSettings } from '@shared/schemas/bridge-settings'
import {
  bridgeSettingsSchema,
  DEFAULT_BRIDGE_SETTINGS,
} from '@shared/schemas/bridge-settings'
import type { ByteUnitSystem } from '@shared/schemas/byte-unit-system'
import {
  DIRECTORY_FAVORITES_LIMIT,
  DIRECTORY_RECENT_LIMIT,
  type DirectoryPreferencesResult,
  DirectoryPreferencesSchema,
  type MutateDirectoryPreferencesRequest,
  MutateDirectoryPreferencesRequestSchema,
} from '@shared/schemas/directory-preferences'
import {
  type DownloadsSettingsResult,
  type DownloadsSettingsSnapshot,
  downloadsSettingsSchema,
  type SaveDownloadsSettingsRequest,
  saveDownloadsSettingsRequestSchema,
} from '@shared/schemas/downloads-settings'
import {
  GeneralSettingsAppSchema,
  type GeneralSettingsResult,
  type GeneralSettingsSnapshot,
  type SaveGeneralSettingsRequest,
  SaveGeneralSettingsRequestSchema,
} from '@shared/schemas/general-settings'
import {
  DEFAULT_PROXY_SETTINGS,
  proxySettingsSchema,
} from '@shared/schemas/proxy-settings'
import { publicEngineSettingsSchema } from '@shared/schemas/public-engine-settings'
import { createDefaultSpeedLimitSettings } from '@shared/schemas/speed-limit'
import { trackerOverridesSchema } from '@shared/schemas/tracker-settings'
import type { GeoIPSettings } from '@shared/types/geoip'
import type {
  AppSettings,
  DashboardLayoutSettings,
  EngineSettings,
  MediaSettings,
  MotrixAppSettings,
  NatSettings,
  OnboardingState,
  ProxySettings,
  SpeedLimitSettings,
  TrackerSettings,
} from '@shared/types/settings'
import { generateRpcSecret } from '@shared/utils/rpc-secret'
import writeFileAtomic from 'write-file-atomic'
import { CURRENT_SETTINGS_VERSION, migrate } from './migrations'
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_ENGINE_SETTINGS,
  DEFAULT_GEOIP_SETTINGS,
  DEFAULT_MEDIA_SETTINGS,
  DEFAULT_NAT_SETTINGS,
  DEFAULT_ONBOARDING_STATE,
  DEFAULT_TRACKER_SETTINGS,
  geoIpSettingsSchema,
  mediaSettingsSchema,
  onboardingStateSchema,
  validateAppSettings,
  validateDashboardLayoutSettings,
  validateEngineSettings,
  validateNatSettings,
  validateSpeedLimitSettings,
  validateTrackerSettings,
  windowStateSchema,
} from './validators'

export interface UpdateResult {
  saved: boolean
  requiresRestart: boolean
  changedRestartKeys: string[]
  requiresAppRestart: boolean
  changedAppRestartKeys: string[]
}

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}

// Deep-merge a partial patch into a base object: recurse into plain
// objects key-by-key, but replace arrays and primitives wholesale.
// Used for the speedLimit namespace, whose `auto.*` tree is deeply
// nested — a shallow spread would drop sibling sub-fields and let
// Zod .catch() silently refill them with schema defaults.
function deepMerge<T extends Record<string, unknown>>(
  base: T,
  patch: Record<string, unknown>
): T {
  const result: Record<string, unknown> = { ...base }
  for (const key of Object.keys(patch)) {
    const patchValue = patch[key]
    const baseValue = result[key]
    if (isPlainObject(patchValue) && isPlainObject(baseValue)) {
      result[key] = deepMerge(baseValue, patchValue)
    } else {
      result[key] = patchValue
    }
  }
  return result as T
}

function deepMergeSpeedLimit(
  base: SpeedLimitSettings,
  patch: DeepPartial<SpeedLimitSettings>
): SpeedLimitSettings {
  return deepMerge(
    base as unknown as Record<string, unknown>,
    patch as Record<string, unknown>
  ) as unknown as SpeedLimitSettings
}

function createDefaultSettings(
  liquidGlassEffectDefault: boolean,
  byteUnitSystem: ByteUnitSystem
): AppSettings {
  return {
    version: CURRENT_SETTINGS_VERSION,
    engine: { ...DEFAULT_ENGINE_SETTINGS },
    app: {
      ...DEFAULT_APP_SETTINGS,
      liquidGlassEffect: liquidGlassEffectDefault,
    },
    onboarding: { ...DEFAULT_ONBOARDING_STATE },
    nat: { ...DEFAULT_NAT_SETTINGS },
    proxy: { ...DEFAULT_PROXY_SETTINGS },
    plugins: {},
    tracker: { ...DEFAULT_TRACKER_SETTINGS },
    geoip: { ...DEFAULT_GEOIP_SETTINGS },
    media: { ...DEFAULT_MEDIA_SETTINGS },
    dashboard: validateDashboardLayoutSettings({} as DashboardLayoutSettings),
    speedLimit: createDefaultSpeedLimitSettings(byteUnitSystem),
    // Fresh install: mint a real, durable instance id now rather than
    // persisting the '' sentinel. Unlike rpcSecret/defaultSaveDir (seeded
    // later by seedSentinels using instance-scoped defaults), the UUID
    // needs no runtime context, so it is generated directly here.
    bridge: { ...DEFAULT_BRIDGE_SETTINGS, instanceId: randomUUID() },
    windowState: {},
  }
}

function hasPersistedRpcSecret(settings: Record<string, unknown>): boolean {
  return (
    isPlainObject(settings.engine) &&
    typeof settings.engine.rpcSecret === 'string'
  )
}

export interface SettingsManagerOptions {
  defaultSaveDir?: string
  isLegacyDefaultSaveDir?: (value: string) => boolean
  liquidGlassEffectDefault?: boolean
  /** Host-selected units used only when seeding a missing speed-limit profile. */
  defaultByteUnitSystem?: ByteUnitSystem
  onChange?: (old: AppSettings, updated: AppSettings) => void
}

export class SettingsManager {
  private settings: AppSettings
  private generalSettingsRevision = randomUUID()
  private readonly defaultSaveDir: string
  private readonly isLegacyDefaultSaveDir?: (value: string) => boolean
  private readonly liquidGlassEffectDefault: boolean
  private readonly defaultByteUnitSystem: ByteUnitSystem
  private readonly onChange?: (old: AppSettings, updated: AppSettings) => void
  // Keep durable writes, in-memory commits, and change notifications in the
  // same order across every settings mutation entry point.
  private mutationTail: Promise<void> = Promise.resolve()

  constructor(
    private filePath: string,
    opts?: SettingsManagerOptions
  ) {
    this.liquidGlassEffectDefault =
      opts?.liquidGlassEffectDefault ?? DEFAULT_APP_SETTINGS.liquidGlassEffect
    this.defaultByteUnitSystem = opts?.defaultByteUnitSystem ?? 'binary'
    this.settings = createDefaultSettings(
      this.liquidGlassEffectDefault,
      this.defaultByteUnitSystem
    )
    this.defaultSaveDir =
      opts?.defaultSaveDir ?? path.join(os.homedir(), 'Downloads')
    if (!path.isAbsolute(this.defaultSaveDir)) {
      throw new Error('defaultSaveDir must be absolute')
    }
    this.isLegacyDefaultSaveDir = opts?.isLegacyDefaultSaveDir
    this.onChange = opts?.onChange
  }

  getFilePath(): string {
    return this.filePath
  }

  async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await this.initializeDefaultFile()
      return
    }

    let parsed: Record<string, unknown>
    let seedMissingRpcSecret = true
    let seedMissingSpeedLimit = false

    try {
      const decoded: unknown = JSON.parse(raw)
      if (!isPlainObject(decoded)) {
        throw new Error('settings root must be an object')
      }
      parsed = decoded
      const migrated = migrate(parsed)
      // Empty is a supported explicit choice (local RPC with no token), while
      // a missing or invalid field keeps the secure generated first-run
      // default. Check presence after migration so legacy shapes participate.
      seedMissingRpcSecret = !hasPersistedRpcSecret(migrated)
      seedMissingSpeedLimit = migrated.speedLimit == null
      this.settings = this.buildValidSettings(migrated as Partial<AppSettings>)
    } catch {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      const backupPath = `${this.filePath}.corrupt-${timestamp}-${randomUUID()}.bak`
      // Preserve the original bytes before replacing the active file. A failed
      // backup must leave the original untouched, including on name collision.
      await copyFile(this.filePath, backupPath, constants.COPYFILE_EXCL)
      getLogger('settings').warn(
        { backupPath },
        'invalid settings file backed up; restoring defaults'
      )
      await this.initializeDefaultFile()
      return
    }

    // Keep persistence outside the read/parse recovery block. A failed
    // backfill write must surface to the caller instead of being mistaken for
    // corrupt input and overwriting otherwise-valid user settings with
    // defaults.
    const seeded = this.seedSentinels(seedMissingRpcSecret)
    const versionStale =
      !parsed.version || parsed.version !== CURRENT_SETTINGS_VERSION
    if (seeded || seedMissingSpeedLimit || versionStale) {
      await this.save()
    }
  }

  private async initializeDefaultFile(): Promise<void> {
    this.settings = createDefaultSettings(
      this.liquidGlassEffectDefault,
      this.defaultByteUnitSystem
    )
    this.seedSentinels(true)
    await this.save()
  }

  private seedSentinels(seedMissingRpcSecret: boolean): boolean {
    let changed = false
    if (seedMissingRpcSecret && this.settings.engine.rpcSecret === '') {
      this.settings.engine.rpcSecret = generateRpcSecret()
      changed = true
    }
    const currentSaveDir = this.settings.app.defaultSaveDir
    if (
      currentSaveDir === '' ||
      this.isLegacyDefaultSaveDir?.(currentSaveDir) === true
    ) {
      this.settings.app.defaultSaveDir = this.defaultSaveDir
      changed = true
    }
    return changed
  }

  async save(): Promise<void> {
    await this.saveSettings(this.settings)
  }

  private async saveSettings(settings: AppSettings): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    // Atomic: writes to <path>.<rand>, fsyncs, renames over the
    // target. Crash mid-write leaves the OLD settings.json intact —
    // critical because losing user-customized fields silently resets the app.
    await writeFileAtomic(this.filePath, JSON.stringify(settings, null, 2), {
      encoding: 'utf-8',
    })
  }

  get(): AppSettings {
    return this.settings
  }

  getEngine(): EngineSettings {
    return this.settings.engine
  }

  getGeneralSettingsSnapshot(): GeneralSettingsSnapshot {
    return {
      revision: this.generalSettingsRevision,
      app: GeneralSettingsAppSchema.parse(this.settings.app),
      directoryPreferences: structuredClone(
        this.settings.app.directoryPreferences
      ),
    }
  }

  getDownloadsSettingsSnapshot(): DownloadsSettingsSnapshot {
    return {
      revision: this.generalSettingsRevision,
      settings: downloadsSettingsSchema.parse(this.settings),
      directoryPreferences: structuredClone(
        this.settings.app.directoryPreferences
      ),
    }
  }

  async saveDownloadsSettings(
    raw: SaveDownloadsSettingsRequest
  ): Promise<DownloadsSettingsResult> {
    const parsed = saveDownloadsSettingsRequestSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, error: { code: 'invalidPath' } }
    const { settings, directories, expectedRevision } = parsed.data
    return this.enqueueMutation(async () => {
      if (expectedRevision !== this.generalSettingsRevision)
        return {
          ok: false,
          error: { code: 'conflict' },
          snapshot: this.getDownloadsSettingsSnapshot(),
        }
      const preferences = structuredClone(
        this.settings.app.directoryPreferences
      )
      preferences.favorites = [
        ...new Set([
          ...preferences.favorites.filter(
            (path) => !directories.removeFavorites.includes(path)
          ),
          ...directories.addFavorites,
        ]),
      ]
      if (preferences.favorites.length > DIRECTORY_FAVORITES_LIMIT)
        return { ok: false, error: { code: 'limitReached' } }
      preferences.recent = preferences.recent.filter(
        (path) => !directories.removeRecent.includes(path)
      )
      // One durable write owns directory deltas, the default folder and all
      // download settings. An empty write still fences timed-out predecessors.
      const update = await this.persistUpdate(settings, preferences)
      return { ok: true, value: this.getDownloadsSettingsSnapshot(), update }
    })
  }

  private commitSettings(old: AppSettings, next: AppSettings): void {
    this.settings = next
    this.generalSettingsRevision = randomUUID()
    this.onChange?.(old, next)
  }

  getApp(): MotrixAppSettings {
    return this.settings.app
  }

  getProxy(): ProxySettings {
    return this.settings.proxy
  }

  getMedia(): MediaSettings {
    return this.settings.media
  }

  /**
   * Persist legal consent transactionally. The in-memory flag only changes
   * after the atomic write succeeds, so a later unrelated settings save
   * cannot accidentally commit consent from a failed attempt.
   */
  async acceptDisclaimer(): Promise<UpdateResult> {
    return this.enqueueMutation(() => this.persistDisclaimerAcceptance())
  }

  async setDisclaimerLanguage(
    language: MotrixAppSettings['language']
  ): Promise<UpdateResult> {
    return this.enqueueMutation(async () => {
      if (this.settings.app.language === language) {
        return this.unchangedResult()
      }

      const old = structuredClone(this.settings)
      const next = structuredClone(this.settings)
      next.app = validateAppSettings({ ...next.app, language })

      await this.saveSettings(next)
      this.commitSettings(old, next)

      return {
        saved: true,
        requiresRestart: false,
        changedRestartKeys: [],
        requiresAppRestart: false,
        changedAppRestartKeys: [],
      }
    })
  }

  private async persistDisclaimerAcceptance(): Promise<UpdateResult> {
    if (this.settings.onboarding.disclaimerAccepted) {
      return this.unchangedResult()
    }

    const old = structuredClone(this.settings)
    const next = structuredClone(this.settings)
    next.onboarding = onboardingStateSchema.parse({
      ...next.onboarding,
      disclaimerAccepted: true,
    })

    await this.saveSettings(next)
    this.commitSettings(old, next)

    return {
      saved: true,
      requiresRestart: false,
      changedRestartKeys: [],
      requiresAppRestart: false,
      changedAppRestartKeys: [],
    }
  }

  private enqueueMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const pending = this.mutationTail.then(mutation, mutation)
    this.mutationTail = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }

  private unchangedResult(): UpdateResult {
    return {
      saved: false,
      requiresRestart: false,
      changedRestartKeys: [],
      requiresAppRestart: false,
      changedAppRestartKeys: [],
    }
  }

  async update(partial: DeepPartial<AppSettings>): Promise<UpdateResult> {
    const patch = structuredClone(partial)
    return this.enqueueMutation(() => this.persistUpdate(patch))
  }

  /** Compute against the committed snapshot only after earlier writes settle. */
  async mutateDirectoryPreferences(
    raw: MutateDirectoryPreferencesRequest
  ): Promise<DirectoryPreferencesResult> {
    const parsed = MutateDirectoryPreferencesRequestSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, error: { code: 'invalidPath' } }
    const action = parsed.data
    return this.enqueueMutation(async () => {
      const old = structuredClone(this.settings)
      const next = structuredClone(this.settings)
      const preferences = next.app.directoryPreferences
      switch (action.action) {
        case 'addFavorite':
          if (!preferences.favorites.includes(action.path)) {
            if (preferences.favorites.length >= DIRECTORY_FAVORITES_LIMIT) {
              return { ok: false, error: { code: 'limitReached' } }
            }
            preferences.favorites.push(action.path)
          }
          break
        case 'recordRecent':
          preferences.recent = [
            action.path,
            ...preferences.recent.filter((entry) => entry !== action.path),
          ].slice(0, DIRECTORY_RECENT_LIMIT)
          break
        case 'removeFavorite':
          preferences.favorites = preferences.favorites.filter(
            (entry) => !action.paths.includes(entry)
          )
          break
        case 'removeRecent':
          preferences.recent = preferences.recent.filter(
            (entry) => !action.paths.includes(entry)
          )
          break
        case 'clearRecent':
          preferences.recent = []
          break
      }
      if (
        JSON.stringify(old.app.directoryPreferences) !==
        JSON.stringify(preferences)
      ) {
        await this.saveSettings(next)
        this.commitSettings(old, next)
      }
      return { ok: true, value: DirectoryPreferencesSchema.parse(preferences) }
    })
  }

  /** General fields and baseline-relative directory edits share one commit. */
  async saveGeneralSettings(
    raw: SaveGeneralSettingsRequest
  ): Promise<GeneralSettingsResult> {
    const parsed = SaveGeneralSettingsRequestSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, error: { code: 'invalidPath' } }
    const { app, directories, expectedRevision } = parsed.data
    return this.enqueueMutation(async () => {
      if (expectedRevision !== this.generalSettingsRevision) {
        return {
          ok: false,
          error: { code: 'conflict' },
          snapshot: this.getGeneralSettingsSnapshot(),
        }
      }
      const old = structuredClone(this.settings)
      const next = structuredClone(this.settings)
      const preferences = next.app.directoryPreferences
      preferences.favorites = [
        ...new Set([
          ...preferences.favorites.filter(
            (path) => !directories.removeFavorites.includes(path)
          ),
          ...directories.addFavorites,
        ]),
      ]
      if (preferences.favorites.length > DIRECTORY_FAVORITES_LIMIT) {
        return { ok: false, error: { code: 'limitReached' } }
      }
      preferences.recent = preferences.recent.filter(
        (path) => !directories.removeRecent.includes(path)
      )
      next.app = validateAppSettings({
        ...next.app,
        ...app,
        directoryPreferences: preferences,
      })
      if (JSON.stringify(old.app) !== JSON.stringify(next.app)) {
        await this.saveSettings(next)
        this.commitSettings(old, next)
      } else {
        // An empty accepted Save fences a previous request still validating.
        this.generalSettingsRevision = randomUUID()
      }
      return { ok: true, value: this.getGeneralSettingsSnapshot() }
    })
  }

  /**
   * Remove the durable configuration namespace owned by an uninstalled
   * plugin. A normal partial update cannot express deletion because plugin
   * settings are merge-patched, so uninstall uses this explicit atomic
   * operation instead of leaving encrypted secrets and stale configuration
   * behind forever.
   */
  async removePluginConfig(pluginId: string): Promise<UpdateResult> {
    return this.enqueueMutation(async () => {
      if (!Object.hasOwn(this.settings.plugins, pluginId)) {
        return this.unchangedResult()
      }

      const old = structuredClone(this.settings)
      const next = structuredClone(this.settings)
      delete next.plugins[pluginId]
      await this.saveSettings(next)
      this.commitSettings(old, next)
      return {
        saved: true,
        requiresRestart: false,
        changedRestartKeys: [],
        requiresAppRestart: false,
        changedAppRestartKeys: [],
      }
    })
  }

  private async persistUpdate(
    partial: DeepPartial<AppSettings>,
    directories?: AppSettings['app']['directoryPreferences']
  ): Promise<UpdateResult> {
    const old = structuredClone(this.settings)
    const next = structuredClone(this.settings)
    if (directories) next.app.directoryPreferences = directories
    const changedRestartKeys: string[] = []
    const changedAppRestartKeys: string[] = []

    // Merge engine settings
    if (partial.engine) {
      if (Object.values(partial.engine).some((value) => value === undefined)) {
        throw new AppError(
          ErrorCode.SettingsInvalid,
          'Unsupported or invalid engine setting'
        )
      }
      const accepted = publicEngineSettingsSchema
        .partial()
        .strict()
        .safeParse(partial.engine)
      if (!accepted.success)
        throw new AppError(
          ErrorCode.SettingsInvalid,
          'Unsupported or invalid engine setting',
          accepted.error
        )
      const merged = { ...next.engine, ...accepted.data }
      if (
        partial.engine.performanceProfile === undefined &&
        ENGINE_PERFORMANCE_TUNING_KEYS.some(
          (key) => partial.engine?.[key] !== undefined
        )
      ) {
        merged.performanceProfile = 'custom'
      }
      const validated = validateEngineSettings(merged as EngineSettings)

      // Detect restart-required key changes
      for (const key of ENGINE_RESTART_REQUIRED_KEYS) {
        if (validated[key] !== next.engine[key]) {
          changedRestartKeys.push(key)
        }
      }

      next.engine = validated
    }

    // Merge app settings
    if (partial.app) {
      const merged = {
        ...next.app,
        ...partial.app,
        speedLimitUnits: {
          ...next.app.speedLimitUnits,
          ...partial.app.speedLimitUnits,
        },
        // Only dedicated queue actions can change this aggregate.
        directoryPreferences: next.app.directoryPreferences,
      }
      const validated = validateAppSettings(merged as MotrixAppSettings)

      // Detect app-namespace restart-required key changes
      for (const key of Object.keys(partial.app) as Array<
        keyof MotrixAppSettings
      >) {
        if (
          APP_RESTART_REQUIRED_KEYS.has(key) &&
          validated[key] !== next.app[key]
        ) {
          changedAppRestartKeys.push(key)
        }
      }

      next.app = validated
    }

    // Merge the disclaimer consent namespace without replacing future-safe
    // defaults when callers submit a partial onboarding patch.
    if (partial.onboarding) {
      next.onboarding = onboardingStateSchema.parse({
        ...next.onboarding,
        ...(partial.onboarding as Partial<OnboardingState>),
      })
    }

    // Merge nat settings
    if (partial.nat) {
      const merged = { ...next.nat, ...partial.nat }
      next.nat = validateNatSettings(merged as NatSettings)
    }

    // Merge proxy settings. proxy has a nested `scopes` object, so — like
    // speedLimit — deep-merge it: a partial scopes patch (e.g. only the dirty
    // toggle) must not let proxySettingsSchema's .catch() refill the sibling
    // scopes with defaults and silently wipe them. (This branch was missing
    // entirely, so proxy updates from the Network settings UI were dropped.)
    if (partial.proxy) {
      const merged = {
        ...next.proxy,
        ...partial.proxy,
        scopes: {
          ...next.proxy.scopes,
          ...(partial.proxy.scopes ?? {}),
        },
      }
      next.proxy = proxySettingsSchema.parse(merged as ProxySettings)
    }

    // Merge tracker settings
    if (partial.tracker) {
      for (const key of ['pinned', 'excluded'] as const) {
        if (
          key in partial.tracker &&
          !trackerOverridesSchema.safeParse(partial.tracker[key]).success
        )
          throw new AppError(
            ErrorCode.SettingsInvalid,
            `settings.tracker.${key}`
          )
      }
      const merged = { ...next.tracker, ...partial.tracker }
      next.tracker = validateTrackerSettings(merged as TrackerSettings)
    }

    // Merge geoip settings — hot-reloaded by GeoIPManager via onChange.
    if (partial.geoip) {
      const merged = { ...next.geoip, ...partial.geoip }
      next.geoip = geoIpSettingsSchema.parse(merged as GeoIPSettings)
    }

    // Merge media settings — read by ffmpeg detect / staging quota; restart
    // required for ffmpegBinaryPath to take effect inside the plugin runtime.
    if (partial.media) {
      const merged = { ...next.media, ...partial.media }
      next.media = mediaSettingsSchema.parse(merged as MediaSettings)
    }

    // Merge dashboard layout settings.
    if (partial.dashboard) {
      const merged = { ...next.dashboard, ...partial.dashboard }
      next.dashboard = validateDashboardLayoutSettings(
        merged as DashboardLayoutSettings
      )
    }

    // Merge speed limit settings. Unlike the flat namespaces above,
    // speedLimit has a deeply nested `auto.*` tree, so a shallow spread
    // would drop sibling sub-fields and let Zod .catch() refill them
    // with schema defaults — silently wiping saved values. Deep-merge
    // (recursing plain objects, replacing arrays/primitives) before
    // validating.
    if (partial.speedLimit) {
      next.speedLimit = validateSpeedLimitSettings(
        deepMergeSpeedLimit(
          next.speedLimit,
          partial.speedLimit
        ) as SpeedLimitSettings
      )
    }

    // Merge bridge settings. `instanceId` uses `.catch('')`
    // (bridge-settings.ts), so parsing a partial patch on its own would
    // silently reset the durable instance id to the unseeded '' sentinel —
    // there is no repair path once that happens (seeding runs only for
    // fresh defaults and the v8->v9 migration). Merge onto the current
    // value first, exactly like proxy/speedLimit above.
    if (partial.bridge) {
      next.bridge = bridgeSettingsSchema.parse({
        ...next.bridge,
        ...partial.bridge,
      })
    }

    // Merge plugins
    if (partial.plugins !== undefined) {
      next.plugins = {
        ...next.plugins,
        ...(partial.plugins as AppSettings['plugins']),
      }
    }

    // Merge windowState
    if (partial.windowState !== undefined) {
      next.windowState = windowStateSchema.parse({
        ...next.windowState,
        ...partial.windowState,
      })
    }

    await this.saveSettings(next)

    this.commitSettings(old, next)

    return {
      saved: true,
      requiresRestart: changedRestartKeys.length > 0,
      changedRestartKeys,
      requiresAppRestart: changedAppRestartKeys.length > 0,
      changedAppRestartKeys,
    }
  }

  private buildValidSettings(raw: Partial<AppSettings>): AppSettings {
    let appInput: unknown = raw.app ?? {}
    if (
      isPlainObject(appInput) &&
      !Object.hasOwn(appInput, 'liquidGlassEffect')
    ) {
      appInput = {
        ...appInput,
        liquidGlassEffect: this.liquidGlassEffectDefault,
      }
    }

    const app = validateAppSettings(appInput as MotrixAppSettings)
    return {
      version: CURRENT_SETTINGS_VERSION,
      engine: validateEngineSettings((raw.engine ?? {}) as EngineSettings),
      app,
      onboarding: onboardingStateSchema.parse(raw.onboarding ?? {}),
      nat: validateNatSettings((raw.nat ?? {}) as NatSettings),
      proxy: proxySettingsSchema.parse({
        ...DEFAULT_PROXY_SETTINGS,
        ...((raw.proxy ?? {}) as Partial<ProxySettings>),
      }),
      plugins: raw.plugins ?? {},
      tracker: validateTrackerSettings((raw.tracker ?? {}) as TrackerSettings),
      geoip: geoIpSettingsSchema.parse((raw.geoip ?? {}) as GeoIPSettings),
      media: mediaSettingsSchema.parse((raw.media ?? {}) as MediaSettings),
      dashboard: validateDashboardLayoutSettings(
        (raw.dashboard ?? {}) as DashboardLayoutSettings
      ),
      speedLimit:
        raw.speedLimit == null
          ? createDefaultSpeedLimitSettings(
              app.byteUnitSystem === 'system'
                ? this.defaultByteUnitSystem
                : app.byteUnitSystem
            )
          : validateSpeedLimitSettings(raw.speedLimit),
      bridge: bridgeSettingsSchema.parse((raw.bridge ?? {}) as BridgeSettings),
      windowState: windowStateSchema.parse(raw.windowState ?? {}),
    }
  }
}
