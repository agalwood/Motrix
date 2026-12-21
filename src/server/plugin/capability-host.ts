import { projectActiveToLegacy } from '@core/plugin/capabilities/ffmpeg-detect'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import {
  createBaseCapabilityHost,
  type SharedCapabilityHostOptions,
} from '@core/plugin/create-capability-host'
import { makeServerFfmpegDetect } from './ffmpeg-detect-server'
import { UnavailableNotifyHost } from './notify-stub'

export type ServerCapabilityHostOptions = SharedCapabilityHostOptions

export async function createServerCapabilityHost(
  opts: ServerCapabilityHostOptions
): Promise<CapabilityHost> {
  const detectFfmpeg = makeServerFfmpegDetect({
    settingsManager: opts.settingsManager,
    userDataDir: opts.userDataDir,
  })
  const ffmpegResult = await detectFfmpeg()

  return createBaseCapabilityHost({
    ...opts,
    runtime: 'server',
    notify: new UnavailableNotifyHost(),
    ffmpegDetect: projectActiveToLegacy(ffmpegResult),
  })
}
