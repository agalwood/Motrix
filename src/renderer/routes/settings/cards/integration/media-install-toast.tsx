import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { EXTERNAL_URLS } from '@shared/external-urls'

type InstallOutcome = 'installed' | 'failed' | 'cancelled' | 'cancelFailed'

/** Notify the action that completed. Status snapshots can also describe older installations. */
export function showMediaInstallToast(
  tool: 'FFmpeg' | 'yt-dlp',
  outcome: InstallOutcome,
  errorKey?: string
) {
  const description = errorKey ? i18n.t(errorKey) : undefined
  toast.add({
    id: `media-install-${tool}`,
    type:
      outcome === 'installed'
        ? 'success'
        : outcome === 'cancelled'
          ? 'info'
          : 'error',
    title: i18n.t(`settings.integration.media.download.${outcome}`, { tool }),
    description:
      tool === 'yt-dlp' && outcome === 'failed' ? (
        <>
          {description}{' '}
          <a
            href={EXTERNAL_URLS.github.ytdlpReleases}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium underline underline-offset-2"
          >
            {i18n.t('settings.integration.media.download.manualDownload', {
              tool,
            })}
          </a>
        </>
      ) : (
        description
      ),
  })
}
