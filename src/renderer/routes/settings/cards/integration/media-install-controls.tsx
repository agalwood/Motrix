import { InstallIcon } from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'
import { Progress } from '@renderer/components/ui/progress'
import { Spinner } from '@renderer/components/ui/spinner'
import { formatProgressPercent } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

interface InstallProgress {
  phase:
    | 'idle'
    | 'metadata'
    | 'downloading'
    | 'verifying'
    | 'extracting'
    | 'systemTrust'
    | 'installing'
  download?: {
    bytesReceived: number
    bytesTotal: number
    percent?: number | null
  }
  onCancel?: () => void
}

export function MediaInstallControls({
  tool,
  notice,
  onInstall,
  onDismiss,
  progress,
}: {
  tool: 'yt-dlp' | 'FFmpeg'
  notice?: string
  onInstall: () => void
  onDismiss: () => void
  progress?: InstallProgress
}) {
  const { t } = useTranslation()
  const progressId = useId()
  const download = progress?.download
  const fraction =
    download &&
    ('percent' in download
      ? download.percent
      : download.bytesTotal > 0
        ? download.bytesReceived / download.bytesTotal
        : null)
  const percent = fraction == null ? undefined : formatProgressPercent(fraction)
  const bytes =
    download && download.bytesTotal > 0
      ? t('settings.integration.media.download.bytes', {
          received: download.bytesReceived.toLocaleString(),
          total: download.bytesTotal.toLocaleString(),
        })
      : undefined
  const action = t('settings.integration.media.download.verifyInstall')
  const cancel = progress ? progress.onCancel : onDismiss
  const buttonLabel = progress
    ? t(`settings.integration.media.download.phases.${progress.phase}`, {
        tool,
      })
    : action

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t pt-2 text-xs text-muted-foreground">
      {progress ? (
        <p
          role="status"
          className={percent === undefined ? 'sr-only' : 'leading-normal'}
        >
          {buttonLabel}
        </p>
      ) : (
        <p className="min-w-0 flex-1 basis-56 leading-normal">
          {t('settings.integration.media.download.projectDisclosure', { tool })}
          {notice && ` ${notice}`}
        </p>
      )}
      <div className="ms-auto flex max-w-full items-center gap-1.5">
        {cancel && (
          <Button type="button" size="xs" variant="ghost" onClick={cancel}>
            {t('common.cancel')}
          </Button>
        )}
        <Button
          type="button"
          size="xs"
          disabled={Boolean(progress)}
          className={cn(
            'relative h-auto min-h-6 max-w-full overflow-hidden shadow-none',
            progress && 'disabled:opacity-100'
          )}
          aria-busy={progress ? true : undefined}
          aria-label={
            percent === undefined ? buttonLabel : `${buttonLabel} ${percent}%`
          }
          aria-describedby={progress?.download ? progressId : undefined}
          title={bytes}
          data-testid={`${tool.toLowerCase()}-install-action`}
          onClick={onInstall}
        >
          {percent !== undefined && (
            <span
              data-slot={`${tool.toLowerCase()}-download-fill`}
              className="pointer-events-none absolute inset-0 origin-left bg-primary-foreground/20 transition-transform duration-200 ease-linear motion-reduce:transition-none"
              style={{ transform: `scaleX(${percent / 100})` }}
              aria-hidden
            />
          )}
          <span className="relative inline-flex items-center justify-center gap-1">
            {progress && percent === undefined ? (
              <Spinner
                className="size-3 motion-reduce:animate-none"
                aria-hidden
              />
            ) : (
              <InstallIcon className="size-3" aria-hidden />
            )}
            <span className="whitespace-normal tabular-nums">
              {percent === undefined ? buttonLabel : `${percent}%`}
            </span>
          </span>
        </Button>
      </div>
      {progress?.download && (
        <Progress
          id={progressId}
          className="sr-only absolute! h-px w-px"
          value={percent}
          aria-label={t('settings.integration.media.download.progress', {
            tool,
          })}
        />
      )}
    </div>
  )
}
