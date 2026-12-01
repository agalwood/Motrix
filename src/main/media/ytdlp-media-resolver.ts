import {
  createShellYtdlpResolver as createHost,
  type YtdlpShellDeps,
} from '@core/media/ytdlp/host-resolver'
import { i18n } from '../lib/i18n'

export type { ShellYtdlpResolver } from '@core/media/ytdlp/host-resolver'
export { proxyUrlForDownload } from '@core/media/ytdlp/host-resolver'
export function mediaExtractionFailure(reason: string) {
  return {
    kind: 'unavailable' as const,
    message:
      reason === 'disabled'
        ? i18n.t('errors.task.create.mediaExtractionDisabled')
        : i18n.t('errors.task.create.mediaExtractionFailed', { reason }),
  }
}

export function createShellYtdlpResolver(
  deps: Omit<YtdlpShellDeps, 'describeFailure'>
) {
  return createHost({
    ...deps,
    describeFailure: (reason) => mediaExtractionFailure(reason).message,
  })
}
