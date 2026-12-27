import { getFfmpegInstallStatus } from '@core/ffmpeg/verified-install'
import type { GeoIPManager } from '@core/geoip/geo-ip-manager'
import {
  buildCoreQueryHandlers,
  type CoreQueryContext,
} from '@core/host/queries'
import type { ManagedYtdlp } from '@core/media/ytdlp/managed-ytdlp'
import type { YtdlpLocation } from '@core/media/ytdlp/ytdlp-locator'
import { parseElectronProxyChain } from '@core/proxy/system-proxy'
import type { NatManager } from '@motrix/nat'
import {
  assertTaskInspectorActivityArguments,
  makeProtocolFailure,
  makeProtocolSuccess,
} from '@shared/protocol/errors'
import type { QueryHandlerMap } from '@shared/protocol/handler-types'
import { Queries } from '@shared/protocol/queries'
import { parseTaskInspectorActivitySnapshot } from '@shared/schemas/task-inspector-activity'
import { ipcMain, session } from 'electron'
import { getAppImageNativeHost } from '../bridge/appimage-native-host-electron'
import type { CliToolService } from '../cli/cli-tool-service'
import type { AppUpdateService } from '../core/app-update-service'
import { getAppImageIntegrationView } from '../platform/appimage-integration-host'
import { getLinuxDefaultAssociations } from '../platform/linux-default-apps'
import { getSystemAccentColor } from '../platform/system-accent-color'
import { getWindowsDefaultAssociations } from '../platform/windows-default-apps'
import { makeElectronFfmpegDetect } from '../plugin/ffmpeg-detect-electron'
import { createGetTaskBtTrackerHandler } from './queries/get-task-bt-tracker'
import { registerTrustedIpcHandler } from './trusted-ipc'

const SYSTEM_PROXY_PROBE_PARTITION = 'motrix-system-proxy-probe'
const SYSTEM_PROXY_PROBE_URL = 'https://example.com'

export interface QueryContext
  extends Omit<CoreQueryContext, 'detectFfmpeg' | 'geoipManager'> {
  ytdlpInstaller: Pick<ManagedYtdlp, 'status'>
  detectYtdlp: () => Promise<YtdlpLocation>
  cliToolService: Pick<CliToolService, 'getStatus'>
  trackAsyncWork?: <T>(operation: () => Promise<T>) => Promise<T>
  natManager: NatManager
  geoipManager: GeoIPManager
  userDataDir: string
  updateManager: AppUpdateService
}

export function buildQueryHandlers(ctx: QueryContext): QueryHandlerMap {
  const {
    cliToolService,
    settingsManager,
    natManager,
    engineAdapter,
    userDataDir,
    updateManager,
  } = ctx

  const detectFfmpeg = makeElectronFfmpegDetect({
    settingsManager,
    userDataDir,
  })

  return {
    ...buildCoreQueryHandlers({ ...ctx, detectFfmpeg }),

    [Queries.GetCliToolStatus]: async () => cliToolService.getStatus(),

    [Queries.GetSystemAccentColor]: async () => getSystemAccentColor(),

    [Queries.GetUpdateState]: async () => updateManager.getState(),

    [Queries.GetSystemProxy]: async () => {
      // 使用独立内存 session 探测系统代理，避免读取或改写默认 session 的应用更新代理策略
      const systemProxySession = session.fromPartition(
        SYSTEM_PROXY_PROBE_PARTITION,
        { cache: false }
      )
      await systemProxySession.setProxy({ mode: 'system' })
      await systemProxySession.forceReloadProxyConfig()
      const chain = await systemProxySession.resolveProxy(
        SYSTEM_PROXY_PROBE_URL
      )
      return parseElectronProxyChain(chain)
    },

    [Queries.GetAppImageIntegrationStatus]: async () =>
      getAppImageIntegrationView({
        getMagnetEnabled: () => settingsManager.getApp().protocols.magnet,
      }),

    [Queries.GetAppImageNativeHostStatus]: async () =>
      (await getAppImageNativeHost()?.inspect()) ?? { supported: false },

    [Queries.GetLinuxDefaultAssociations]: async () =>
      getLinuxDefaultAssociations(),

    [Queries.GetWindowsDefaultAssociations]: async () =>
      getWindowsDefaultAssociations(),

    [Queries.GetNatStatus]: async () => natManager.getStatus(),

    [Queries.GetNatDiagnostic]: async () =>
      natManager.getStatus().lastDiagnostic,

    [Queries.ListAllowedSaveDirs]: async () => ({
      paths: [],
      defaultPath: settingsManager.getApp().defaultSaveDir,
      allowCustom: true,
    }),

    [Queries.GetFfmpegInstallStatus]: async (payload: unknown) => {
      if (payload !== undefined)
        throw new Error('Unexpected FFmpeg status payload')
      return getFfmpegInstallStatus(userDataDir)
    },

    [Queries.GetYtdlpInstallStatus]: async (payload: unknown) => {
      if (payload !== undefined)
        throw new Error('Unexpected yt-dlp status payload')
      return ctx.ytdlpInstaller.status()
    },

    [Queries.GetYtdlpDetection]: async () => {
      const media = settingsManager.getMedia()
      const location = await ctx.detectYtdlp()
      return {
        enabled: media.ytdlpEnabled,
        available: location.available,
        binaryPath: location.binaryPath,
        version: location.version,
        ...(location.failureReason && {
          failureReason: location.failureReason,
        }),
      }
    },

    [Queries.GetTaskBtTracker]: createGetTaskBtTrackerHandler({
      engineAdapter,
    }),
  }
}

export function registerQueryHandlers(ctx: QueryContext): () => void {
  const handlers = buildQueryHandlers(ctx)
  const channels = Object.keys(handlers)

  for (const [channel, handler] of Object.entries(handlers)) {
    registerTrustedIpcHandler(channel, async (_event, ...args) => {
      const invoke = () =>
        ctx.trackAsyncWork
          ? ctx.trackAsyncWork(async () => handler(...args))
          : handler(...args)
      if (channel !== Queries.GetTaskInspectorActivity) {
        return invoke()
      }
      try {
        assertTaskInspectorActivityArguments(args)
        const value = await invoke()
        const snapshot = parseTaskInspectorActivitySnapshot(value)
        if (!snapshot) {
          throw new Error('Invalid Task Inspector Activity snapshot')
        }
        return makeProtocolSuccess(snapshot)
      } catch (error) {
        return makeProtocolFailure(error)
      }
    })
  }
  return () => {
    for (const channel of channels) {
      ipcMain.removeHandler(channel)
    }
  }
}
