import {
  assertManagedFfmpegTrusted,
  resolveManagedFfmpegCandidate,
} from '@core/ffmpeg/verified-install'
import { resolveExecutable } from '../cli/shell-environment'

export { installManagedFfmpeg } from '@core/ffmpeg/install-managed-ffmpeg'

export async function resolveVerifiedFfmpeg(
  userDataDir: string,
  candidate: string
) {
  try {
    const mapped = resolveManagedFfmpegCandidate(userDataDir, candidate)
    const resolved = await resolveExecutable(mapped, process.env)
    if (resolved) assertManagedFfmpegTrusted(userDataDir, resolved)
    return resolved
  } catch {
    return null
  }
}
