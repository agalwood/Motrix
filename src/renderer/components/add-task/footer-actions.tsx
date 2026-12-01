import { ChevronDownIcon } from '@renderer/components/icons'
import { taskFormActions } from '@renderer/components/task-form-layout'
import { Button } from '@renderer/components/ui/button'
import { ButtonGroup } from '@renderer/components/ui/button-group'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useTranslation } from 'react-i18next'

interface FooterActionsProps {
  disableDownload?: boolean
  onDefer?: () => void
  onDefaults?: () => void
  submitLabel?: string
  submitting: boolean
  canSubmit: boolean
  torrentQueue?: { current: number; total: number }
  onCancel: () => void
  onDownloadAll?: () => void
  onSubmit: () => void
}

export function FooterActions({
  disableDownload,
  onDefer,
  onDefaults,
  submitLabel,
  submitting,
  canSubmit,
  torrentQueue,
  onCancel,
  onDownloadAll,
  onSubmit,
}: FooterActionsProps) {
  const { t } = useTranslation()
  const queuedCount = torrentQueue
    ? torrentQueue.total - torrentQueue.current + 1
    : 0
  const hasQueuedTorrents = queuedCount > 1

  const submitButton = (
    <Button
      type="button"
      variant="default"
      size="sm"
      onClick={onSubmit}
      disabled={!canSubmit || submitting || disableDownload}
      className="gap-2"
    >
      <span>
        {submitting
          ? t('task.add.adding')
          : torrentQueue && torrentQueue.current < torrentQueue.total
            ? t('task.add.downloadAndContinue')
            : (submitLabel ?? t('common.download'))}
      </span>
    </Button>
  )
  return (
    <div className="flex items-center justify-between gap-3">
      {onDefer ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDefer}
          disabled={submitting || !canSubmit}
        >
          {t('mediaPicker.later')}
        </Button>
      ) : (
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {torrentQueue
            ? t('task.add.torrentQueueProgress', torrentQueue)
            : null}
        </span>
      )}
      <div className={taskFormActions}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onCancel}
          disabled={submitting}
        >
          {hasQueuedTorrents ? t('task.add.skipTorrent') : t('common.cancel')}
        </Button>
        {hasQueuedTorrents && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onDownloadAll}
            disabled={!canSubmit || submitting}
          >
            {t('task.add.downloadAllTorrents', { count: queuedCount })}
          </Button>
        )}
        {onDefaults ? (
          <ButtonGroup>
            {submitButton}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    className="border-s border-primary-foreground/25 px-1.5"
                    aria-label={t('panel.downloads.view.taskActions')}
                    disabled={!canSubmit || submitting}
                  />
                }
              >
                <ChevronDownIcon className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={onDefaults}>
                  {t('mediaPicker.remaining')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </ButtonGroup>
        ) : (
          submitButton
        )}
      </div>
    </div>
  )
}
