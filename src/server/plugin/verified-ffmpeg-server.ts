import path from 'node:path'
import { verifyMacFfmpegTrust } from '@core/ffmpeg/ffmpeg-macos-trust'
import {
  assertManagedFfmpegTrusted,
  resolveManagedFfmpegCandidate,
} from '@core/ffmpeg/verified-install'
import {
  type FfmpegDetection,
  probeBinary,
} from '@core/plugin/capabilities/ffmpeg-detect'
import { FFMPEG_REPOSITORY } from '@shared/schemas/ffmpeg-release'

export { installManagedFfmpeg as installServerFfmpeg } from '@core/ffmpeg/install-managed-ffmpeg'

/** 在执行版本探测前解析并校验托管 FFmpeg 二进制的信任状态。 */
export async function probeServerFfmpeg(
  userDataDir: string,
  candidate: string
): Promise<FfmpegDetection> {
  let resolved: string
  try {
    resolved = resolveManagedFfmpegCandidate(userDataDir, candidate)
    const target = assertManagedFfmpegTrusted(userDataDir, resolved)
    if (target?.platform === 'darwin') {
      await verifyMacFfmpegTrust(
        path.dirname(resolved),
        target,
        `https://github.com/${FFMPEG_REPOSITORY}/releases/download/v${target.releaseVersion}/${target.archive}`
      )
    }
  } catch {
    return { available: false, failureReason: 'untrusted' }
  }
  return probeBinary(resolved)
}
