import path from 'node:path'
import { locateFfmpeg } from '@core/ffmpeg/ffmpeg-locator'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import {
  createBaseCapabilityHost,
  type SharedCapabilityHostOptions,
} from '@core/plugin/create-capability-host'
import { resolveElectronFfmpegEnvPath } from './ffmpeg-detect-electron'
import { ElectronNotifyHost } from './notify-electron'
import { resolveVerifiedFfmpeg } from './verified-ffmpeg-electron'

export type ElectronCapabilityHostOptions = SharedCapabilityHostOptions

export async function createElectronCapabilityHost(
  opts: ElectronCapabilityHostOptions
): Promise<CapabilityHost> {
  const ffmpegLocation = await locateFfmpeg(
    {
      manualPath: opts.settingsManager.get().media.ffmpegBinaryPath,
      userDataBinariesDir: path.join(opts.userDataDir, 'binaries'),
      platform: process.platform,
      envPath: resolveElectronFfmpegEnvPath(),
    },
    (candidate) => resolveVerifiedFfmpeg(opts.userDataDir, candidate)
  )

  return createBaseCapabilityHost({
    ...opts,
    runtime: 'electron',
    notify: new ElectronNotifyHost(),
    ffmpegDetect: ffmpegLocation.binaryPath
      ? { available: true, binaryPath: ffmpegLocation.binaryPath }
      : { available: false },
  })
}
