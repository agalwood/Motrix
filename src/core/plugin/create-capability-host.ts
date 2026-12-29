import path from 'node:path'
import { assertManagedFfmpegTrusted } from '@core/ffmpeg/verified-install'
import { AppCapabilityHost } from '@core/plugin/capabilities/app'
import { CommandsCapabilityHost } from '@core/plugin/capabilities/commands'
import { ConfigCapabilityHost } from '@core/plugin/capabilities/config'
import { CryptoCapabilityHost } from '@core/plugin/capabilities/crypto'
import { FfmpegCapabilityHost } from '@core/plugin/capabilities/ffmpeg'
import type { FfmpegDetection } from '@core/plugin/capabilities/ffmpeg-detect'
import { FsStorageCapabilityHost } from '@core/plugin/capabilities/fs-storage'
import { FsTaskCapabilityHost } from '@core/plugin/capabilities/fs-task'
import { HttpCapabilityHost } from '@core/plugin/capabilities/http'
import {
  CookieJar,
  ensureCookieJarSchema,
} from '@core/plugin/capabilities/http-cookies'
import { I18nCapabilityHost } from '@core/plugin/capabilities/i18n'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import { LifecycleCapabilityHost } from '@core/plugin/capabilities/lifecycle'
import { LogCapabilityHost } from '@core/plugin/capabilities/log'
import {
  ensureMetadataSchema,
  MetadataCapabilityHost,
} from '@core/plugin/capabilities/metadata'
import type { NotifyCapabilityHost } from '@core/plugin/capabilities/notify'
import {
  ensureStorageSchema,
  StorageCapabilityHost,
} from '@core/plugin/capabilities/storage'
import { pluginConfigurationFields } from '@core/plugin/configuration-schema'
import { readPluginConfig } from '@core/plugin/queries'
import { LibsodiumSecretStore } from '@core/plugin/secret-store-libsodium'
import type { SettingsManager } from '@core/settings/settings-manager'
import type { SupportedLocale } from '@shared/constants/locales'
import type { PluginManifest } from '@shared/types/plugin'
import type Database from 'better-sqlite3'

/** Electron 与 Server 宿主共享的插件能力宿主基础参数。 */
export interface SharedCapabilityHostOptions {
  appVersion: string
  hostLanguage: SupportedLocale
  db: Database.Database
  /** 用户数据目录；用于存放 libsodium `secrets.lockbox` 及托管二进制。 */
  userDataDir: string
  /** 插件日志与存储根目录。 */
  pluginsDir: string
  /** 提供实时媒体设置及其他能力宿主所需配置。 */
  settingsManager: SettingsManager
  /** Resolve declarations from the currently registered plugin. */
  manifestFor: (
    pluginId: string
  ) => Pick<PluginManifest, 'contributes'> | undefined
  /** 由 PluginRegistry 缓存的当前语言与回退语言字典。 */
  localeSnapshotFor?: (pluginId: string) => {
    currentDict: Record<string, string>
    fallbackDict: Record<string, string>
  }
}

export interface CreateBaseCapabilityHostOptions
  extends SharedCapabilityHostOptions {
  runtime: 'electron' | 'server'
  notify: NotifyCapabilityHost
  ffmpegDetect: FfmpegDetection
}

/** 构造宿主无关的完整 CapabilityHost 实例，差异仅由 runtime / notify / ffmpegDetect 注入。 */
export async function createBaseCapabilityHost(
  opts: CreateBaseCapabilityHostOptions
): Promise<CapabilityHost> {
  const log = new LogCapabilityHost({
    pluginLogsDir: path.join(opts.pluginsDir, '_logs'),
  })
  const appCap = new AppCapabilityHost({
    appVersion: opts.appVersion,
    platform: process.platform as 'darwin' | 'win32' | 'linux',
    runtime: opts.runtime,
    locale: opts.hostLanguage,
    arch: process.arch as 'x64' | 'arm64',
  })
  const i18nCap = new I18nCapabilityHost({ hostLanguage: opts.hostLanguage })

  ensureStorageSchema(opts.db)
  ensureMetadataSchema(opts.db)
  ensureCookieJarSchema(opts.db)

  const crypto = new CryptoCapabilityHost()
  const storage = new StorageCapabilityHost({ db: opts.db })
  const metadata = new MetadataCapabilityHost({ db: opts.db })
  const lifecycle = new LifecycleCapabilityHost()
  const commandsCap = new CommandsCapabilityHost({
    manifestCommandIds: (pluginId) => {
      const commands = opts.manifestFor(pluginId)?.contributes.commands
      return new Set(commands?.map((command) => command.id))
    },
    // 自调用写入插件独立 pino 日志，不写入跨插件审计 NDJSON
    onSelfInvoke: (event) => {
      const logger = log.create(event.callerId)
      logger.debug('plugin self-invoke', {
        type: 'self-invoke',
        commandId: event.commandId,
        durMs: event.durMs,
        ok: event.ok,
        ...(event.errorCode ? { errorCode: event.errorCode } : {}),
      })
    },
  })
  const secrets = await LibsodiumSecretStore.create({
    userDataDir: opts.userDataDir,
    envSeed: process.env.MOTRIX_SECRETS_SEED,
  })
  const ffmpeg = new FfmpegCapabilityHost({
    detect: opts.ffmpegDetect,
    validateBinaryPath: (binaryPath) => {
      assertManagedFfmpegTrusted(opts.userDataDir, binaryPath)
    },
  })
  const http = new HttpCapabilityHost()

  return {
    createLog: (id) => log.create(id),
    getTail: (id, n) => log.getTail(id, n),
    clearLog: (id) => log.clear(id),
    setLogVerbose: (id, v) => log.setVerbose(id, v),
    isLogVerbose: (id) => log.isVerbose(id),
    getLogState: (id) => log.getState(id),
    subscribeLog: (listener) => log.subscribe(listener),
    appSnapshot: () => ({
      ...appCap.snapshot(),
      locale: i18nCap.language,
    }),
    i18nSnapshot: (pluginId) => ({
      language: i18nCap.language,
      dir: i18nCap.direction,
      ...(opts.localeSnapshotFor?.(pluginId) ?? {
        currentDict: {},
        fallbackDict: {},
      }),
    }),
    setLocale: (locale) => i18nCap.setLanguage(locale),
    onLocaleChange: (h) => i18nCap.onChange(h),
    flush: () => log.flush(),
    releaseLog: (id) => log.release(id),
    closeLogs: () => log.close(),

    http,
    fsTaskFor: (saveDir, filePath) =>
      new FsTaskCapabilityHost({ saveDir, filePath }),
    fsStorageFor: (pluginId) =>
      new FsStorageCapabilityHost({
        pluginStorageRoot: path.join(opts.pluginsDir, pluginId, 'storage'),
      }),
    pluginStorageRootFor: (pluginId) =>
      path.join(opts.pluginsDir, pluginId, 'storage'),
    storage,
    metadata,
    crypto,
    configFor: (pluginId) =>
      new ConfigCapabilityHost({
        pluginId,
        readValues: () =>
          readPluginConfig(opts.settingsManager.get(), pluginId),
        ...pluginConfigurationFields(opts.manifestFor(pluginId)),
        decryptSecret: (cipher) => secrets.decrypt(cipher),
      }),
    lifecycle,
    commands: commandsCap,
    notify: opts.notify,
    ffmpeg,
    secrets,
    cookieJarFor: (pluginId) => new CookieJar(opts.db, pluginId),
  }
}
