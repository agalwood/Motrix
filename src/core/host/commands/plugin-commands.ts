import type { EventBus } from '@core/events/event-bus'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import { previewBatchRename } from '@core/plugin/commands/batch-rename'
import { pluginConfigurationFields } from '@core/plugin/configuration-schema'
import type { GrantsManager } from '@core/plugin/grants/grants-manager'
import type { PluginHost } from '@core/plugin/host/plugin-host'
import type { PluginInstaller } from '@core/plugin/install/plugin-installer'
import { PluginEngineVersionTooOld } from '@core/plugin/manifest/errors'
import { PluginNetworkError } from '@core/plugin/network/plugin-network-error'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import type { RegistryClient } from '@core/plugin/registry/registry-client'
import { scanForUpdates } from '@core/plugin/registry/update-scan'
import type { PluginStateStore } from '@core/plugin/state/plugin-state-store'
import type { SettingsManager } from '@core/settings/settings-manager'
import { AppError, ErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import type { CommandHandlerMap } from '@shared/protocol/handler-types'
import { PluginLogVerboseRequestSchema } from '@shared/schemas/plugin-logs'
import { checkPluginUpdatesPayloadSchema } from '@shared/schemas/plugin-update'
import type { PluginInstallCompatibilityFailure } from '@shared/types/plugin-install'
import { z } from 'zod'

const updatePluginConfigSchema = z.object({
  pluginId: z.string().min(1),
  patch: z.record(z.string(), z.unknown()),
})

const confirmPluginInstallPayloadSchema = z.object({
  stagingId: z.string().min(1),
  grants: z.record(z.string(), z.enum(['granted', 'denied'])),
})

const stagingIdPayloadSchema = z.object({ stagingId: z.string().min(1) })
const pluginIdPayloadSchema = z.object({ pluginId: z.string().min(1) })
const updatePluginGrantsSchema = z.object({
  pluginId: z.string().min(1),
  patch: z.record(z.string(), z.enum(['granted', 'denied'])),
})

export interface PluginStageResult {
  committed?: boolean
  pluginId?: string
  stagingId?: string
  consent?: unknown
}

/** 双端共享插件生命周期、配置与日志命令的依赖集合。 */
export interface CorePluginCommandContext {
  settingsManager: SettingsManager
  eventBus: EventBus
  pluginRegistry: PluginRegistry
  registryClient: RegistryClient
  hostVersion: string
  pluginStateStore: PluginStateStore
  pluginHost: PluginHost
  pluginInstaller: PluginInstaller
  pluginGrants: GrantsManager
  capabilityHost: CapabilityHost
  /** 仅返回社区通道更新（Server 端不允许在线更新内置插件）。 */
  communityUpdatesOnly?: boolean
  /** 各宿主实现自己的插件包暂存（Desktop 本地/远程下载，Server 上传暂存服务）。 */
  stagePluginInstall: (payload: unknown) => Promise<PluginStageResult>
}

/** 构建双端共享的插件管理与配置命令处理器。 */
export function buildCorePluginCommands(
  ctx: CorePluginCommandContext
): CommandHandlerMap {
  const {
    settingsManager,
    eventBus,
    pluginRegistry,
    registryClient,
    hostVersion,
    pluginStateStore,
    pluginHost,
    pluginInstaller,
    pluginGrants,
    capabilityHost,
  } = ctx

  return {
    [Commands.PreviewBatchRename]: async (payload: unknown) =>
      previewBatchRename(payload, pluginRegistry, pluginHost),

    [Commands.EnablePlugin]: async (id: string) => {
      await pluginHost.enable(id)
      const state = pluginStateStore.get(id)
      if (state) {
        eventBus.emit(Events.PluginStatusChanged, {
          id,
          status: state.status,
          enabled: state.enabled,
        })
      }
      eventBus.emit(Events.ContributionIndexChanged)
      return { ok: true }
    },

    [Commands.DisablePlugin]: async (id: string) => {
      await pluginHost.disable(id, 'plugin.user_disabled', 'disabled', {
        recordError: false,
      })
      const state = pluginStateStore.get(id)
      eventBus.emit(Events.PluginStatusChanged, {
        id,
        status: state?.status ?? 'disabled',
        enabled: false,
      })
      eventBus.emit(Events.ContributionIndexChanged)
      return { ok: true }
    },

    [Commands.UpdatePluginConfig]: async (payload: unknown) => {
      const parsed = updatePluginConfigSchema.parse(payload)
      const indexed = pluginRegistry.get(parsed.pluginId)
      if (!indexed) {
        throw new AppError(
          ErrorCode.PluginManifestInvalid,
          `unknown plugin: ${parsed.pluginId}`
        )
      }

      const { secretFields } = pluginConfigurationFields(indexed.manifest)
      const prior = settingsManager.get().plugins[parsed.pluginId] ?? {}
      const effective: Record<string, unknown> = {}
      const changes: Array<{ key: string; value: unknown; previous: unknown }> =
        []

      for (const [key, value] of Object.entries(parsed.patch)) {
        let stored: unknown = value
        if (secretFields.has(key) && typeof value === 'string') {
          if (!capabilityHost.secrets.available()) {
            throw new AppError(
              ErrorCode.PluginRuntimeFault,
              'secret store unavailable; cannot persist secret field'
            )
          }
          stored = await capabilityHost.secrets.encrypt(value)
        }
        effective[key] = stored
        changes.push({ key, value: stored, previous: prior[key] })
      }

      const nextConfig = { ...prior, ...effective }
      // appSettings.plugins[id] 仅保存配置字段，不写入 enabled（由 plugin_state 独占维护）
      await settingsManager.update({
        plugins: { [parsed.pluginId]: nextConfig },
      })

      eventBus.emit(Events.PluginConfigChanged, {
        pluginId: parsed.pluginId,
        changes,
      })
      capabilityHost.configFor(parsed.pluginId).applyExternalChange(changes)

      return { ok: true }
    },

    [Commands.CheckPluginUpdates]: async (payload: unknown) => {
      const parsed = checkPluginUpdatesPayloadSchema.parse(payload)
      await pluginHost.refreshSecurityPolicy?.(parsed?.force)
      if (parsed?.force) await registryClient.refresh()
      const entries = await registryClient.list(hostVersion)
      const updates = scanForUpdates(pluginRegistry.list(), entries)
      return ctx.communityUpdatesOnly
        ? updates.filter((update) => update.channel === 'community')
        : updates
    },

    [Commands.InstallPlugin]: async (payload: unknown) => {
      try {
        const result = await ctx.stagePluginInstall(payload)
        if (result.committed && result.pluginId) {
          eventBus.emit(Events.PluginInstalled, { pluginId: result.pluginId })
        } else {
          eventBus.emit(Events.PluginInstallConsentRequested, {
            stagingId: result.stagingId,
            consent: result.consent,
          })
        }
        return result
      } catch (error) {
        if (error instanceof PluginNetworkError)
          return { networkError: error.failure }
        if (error instanceof PluginEngineVersionTooOld) {
          return {
            incompatible: {
              required: error.required,
              hostVersion: error.hostVersion,
            },
          } satisfies PluginInstallCompatibilityFailure
        }
        throw error
      }
    },

    [Commands.ConfirmPluginInstall]: async (payload: unknown) => {
      const parsed = confirmPluginInstallPayloadSchema.parse(payload)
      const { pluginId } = await pluginInstaller.commit(
        parsed.stagingId,
        parsed.grants,
        pluginHost
      )
      eventBus.emit(Events.PluginInstalled, { pluginId })
      return { ok: true, pluginId }
    },

    [Commands.CancelPluginInstall]: async (payload: unknown) => {
      const parsed = stagingIdPayloadSchema.parse(payload)
      await pluginInstaller.cancel(parsed.stagingId)
      return { ok: true }
    },

    [Commands.UpdatePluginGrants]: async (payload: unknown) => {
      const parsed = updatePluginGrantsSchema.parse(payload)
      const grants = await pluginGrants.updateGrants(
        parsed.pluginId,
        parsed.patch
      )
      return { ok: true, grants }
    },

    [Commands.UninstallPlugin]: async (payload: unknown) => {
      const parsed = pluginIdPayloadSchema.parse(payload)
      await pluginInstaller.uninstall(parsed.pluginId, pluginHost)
      await settingsManager.removePluginConfig(parsed.pluginId)
      eventBus.emit(Events.PluginUninstalled, { pluginId: parsed.pluginId })
      return { ok: true }
    },

    [Commands.ClearPluginLogs]: async (payload: unknown) => {
      const parsed = pluginIdPayloadSchema.parse(payload)
      await capabilityHost.clearLog(parsed.pluginId)
      return { ok: true }
    },

    [Commands.SetPluginLogVerbose]: async (payload: unknown) => {
      const parsed = PluginLogVerboseRequestSchema.parse(payload)
      capabilityHost.setLogVerbose(parsed.pluginId, parsed.verbose)
      return capabilityHost.getLogState(parsed.pluginId)
    },
  }
}
