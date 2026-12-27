import { getFfmpegInstallStatus } from '@core/ffmpeg/verified-install'
import {
  buildCoreQueryHandlers,
  type CoreQueryContext,
} from '@core/host/queries'
import type { NotificationCenter } from '@core/notifications/notification-center'
import { parseProxyEnvironment } from '@core/proxy/system-proxy'
import type { QueryHandlerMap } from '@shared/protocol/handler-types'
import { Queries } from '@shared/protocol/queries'
import { ListServerDirectoryLocationsRequestSchema } from '@shared/schemas/server-directory'
import type { AppImageIntegrationView } from '@shared/types/appimage-integration'
import {
  CliInstallCapability,
  CliPackageManager,
  CliToolPhase,
  CliToolReason,
  type CliToolStatus,
} from '@shared/types/cli-tool'
import { z } from 'zod'
import type { ServerUpdateService } from '../app-update-service'
import type { ServerDownloadPathPolicy } from '../download-path-policy'
import { makeServerFfmpegDetect } from '../plugin/ffmpeg-detect-server'
import type { ServerDirectoryService } from '../server-directory-service'
import { unsupportedLegacyImportQueries } from './legacy-import'

const UNSUPPORTED_WEB_CLI_STATUS: CliToolStatus = {
  phase: CliToolPhase.ManualOnly,
  capability: CliInstallCapability.ManualOnly,
  installCommand: 'npm install -g @motrix/cli@latest',
  packageManager: CliPackageManager.Unknown,
  managerOptions: [
    {
      manager: CliPackageManager.Npm,
      installCommand: 'npm install -g @motrix/cli@latest',
      available: false,
    },
    {
      manager: CliPackageManager.Pnpm,
      installCommand: 'pnpm add -g @motrix/cli@latest',
      available: false,
    },
    {
      manager: CliPackageManager.Yarn,
      installCommand: 'yarn global add @motrix/cli@latest',
      available: false,
    },
    {
      manager: CliPackageManager.Bun,
      installCommand: 'bun add -g @motrix/cli@latest',
      available: false,
    },
    {
      manager: CliPackageManager.Volta,
      installCommand: 'volta install @motrix/cli@latest',
      available: false,
    },
  ],
  version: null,
  executablePath: null,
  nodeVersion: null,
  reason: CliToolReason.UnsupportedWeb,
  detail: null,
}

const UNSUPPORTED_APPIMAGE_INTEGRATION: AppImageIntegrationView = {
  supported: false,
}

export interface ServerQueryContext
  extends Omit<CoreQueryContext, 'detectFfmpeg' | 'waitForTasksReady'> {
  detectYtdlp: () => Promise<
    Pick<
      import('@core/media/ytdlp/ytdlp-locator').YtdlpLocation,
      'available' | 'version' | 'failureReason'
    >
  >
  updateService: Pick<ServerUpdateService, 'getState'>
  notificationCenter: NotificationCenter
  userDataDir: string
  downloadPathPolicy: ServerDownloadPathPolicy
  serverDirectoryService: Pick<
    ServerDirectoryService,
    'list' | 'validate' | 'validateFile' | 'locations'
  >
  environment: NodeJS.ProcessEnv
}

export function buildServerQueryHandlers(
  ctx: ServerQueryContext
): QueryHandlerMap {
  const {
    settingsManager,
    engineAdapter,
    notificationCenter,
    userDataDir,
    downloadPathPolicy,
    environment,
  } = ctx

  const detectFfmpeg = makeServerFfmpegDetect({
    settingsManager,
    userDataDir,
  })

  return {
    ...unsupportedLegacyImportQueries(),
    ...buildCoreQueryHandlers({ ...ctx, detectFfmpeg }),

    [Queries.GetFfmpegInstallStatus]: async (payload: unknown) => {
      z.undefined().parse(payload)
      return getFfmpegInstallStatus(userDataDir)
    },

    [Queries.ListServerDirectoryLocations]: async (request: unknown) => {
      if (
        !ListServerDirectoryLocationsRequestSchema.safeParse(request).success
      ) {
        return { ok: false, error: { code: 'invalidPath' } }
      }
      return ctx.serverDirectoryService.locations(
        request,
        settingsManager.getApp()
      )
    },
    [Queries.ListServerDirectories]: async (request: unknown) =>
      ctx.serverDirectoryService.list(request),
    [Queries.ValidateServerFile]: async (request: unknown) =>
      ctx.serverDirectoryService.validateFile(request),
    [Queries.ValidateServerDirectory]: async (request: unknown) =>
      ctx.serverDirectoryService.validate(request),
    [Queries.GetDisclaimerState]: async () => ({
      language: settingsManager.getApp().language,
      resolvedLanguage: ctx.getResolvedLanguage(),
    }),

    [Queries.GetCliToolStatus]: async () => UNSUPPORTED_WEB_CLI_STATUS,

    [Queries.GetNatStatus]: async () => null,

    [Queries.GetNatDiagnostic]: async () => null,

    [Queries.GetPortableMode]: async () => ({ enabled: false }),

    // 远程服务端无法读取浏览器所在操作系统的强调色
    [Queries.GetSystemAccentColor]: async () => null,

    [Queries.GetSystemProxy]: async () => parseProxyEnvironment(environment),

    [Queries.GetUpdateState]: async (payload: unknown) => {
      z.undefined().parse(payload)
      return ctx.updateService.getState()
    },

    [Queries.GetAppImageIntegrationStatus]: async () =>
      UNSUPPORTED_APPIMAGE_INTEGRATION,

    [Queries.GetLinuxDefaultAssociations]: async () => ({
      supported: false,
      packageKind: null,
      registered: false,
      canSetTorrentDefault: false,
      torrent: null,
      magnet: null,
    }),

    [Queries.GetWindowsDefaultAssociations]: async () => ({
      supported: false,
      registered: false,
      scope: null,
      torrent: false,
      magnet: false,
    }),

    [Queries.ListAllowedSaveDirs]: async () => {
      const paths = downloadPathPolicy.allowedSaveDirs.map((path) => ({ path }))
      return {
        paths,
        defaultPath: settingsManager.getApp().defaultSaveDir,
        allowCustom: paths.length === 0,
      }
    },

    [Queries.GetTaskBtTracker]: async ({ engineGid }: { engineGid: string }) =>
      engineAdapter.getTaskBtTracker(engineGid),

    [Queries.GetYtdlpDetection]: async () => {
      const { available, version, failureReason } = await ctx.detectYtdlp()
      return {
        enabled: settingsManager.getMedia().ytdlpEnabled,
        ...(failureReason && { failureReason }),
        available,
        version,
      }
    },

    [Queries.ListNotifications]: async () => notificationCenter.list(),

    [Queries.GetUnreadNotificationCount]: async () =>
      notificationCenter.unreadCount(),
  }
}
