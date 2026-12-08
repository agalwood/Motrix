import { verifyMacFfmpegTrust } from '@core/ffmpeg/ffmpeg-macos-trust'
import {
  getFfmpegInstallStatus,
  installVerifiedFfmpeg,
} from '@core/ffmpeg/verified-install'
import { withMediaToolFetch } from '@core/media/media-tool-fetch'
import { AppError, ErrorCode } from '@shared/errors'
import type {
  FfmpegInstallStatus,
  FfmpegPlatform,
} from '@shared/schemas/ffmpeg-release'
import { DEFAULT_PROXY_SETTINGS } from '@shared/schemas/proxy-settings'

/** Electron 与 Server 共用的托管 FFmpeg 安装入口，屏蔽远端错误原文跨 IPC 泄漏。 */
export async function installManagedFfmpeg(
  userDataDir: string,
  onStatus?: (status: FfmpegInstallStatus) => void,
  proxySettings = DEFAULT_PROXY_SETTINGS
) {
  if (
    !['darwin', 'linux', 'win32'].includes(process.platform) ||
    !['x64', 'arm64'].includes(process.arch)
  ) {
    return { ok: false as const, error: 'unsupported' as const }
  }
  try {
    return await withMediaToolFetch(proxySettings, (fetcher) =>
      installVerifiedFfmpeg({
        fetcher,
        userDataDir,
        arch: process.arch as 'x64' | 'arm64',
        platform: process.platform as FfmpegPlatform,
        onStatus,
        systemTrust: verifyMacFfmpegTrust,
      })
    )
  } catch (error) {
    return {
      ok: false as const,
      error:
        error instanceof AppError && error.code === ErrorCode.FfmpegInstallBusy
          ? ('busy' as const)
          : (getFfmpegInstallStatus(userDataDir).error ?? ('install' as const)),
    }
  }
}
