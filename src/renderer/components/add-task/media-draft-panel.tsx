import { ChevronDownIcon, ChevronRightIcon } from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'

import type { useMediaDrafts } from '@renderer/hooks/use-media-drafts'
import type { useVideoToolStatus } from '@renderer/hooks/use-video-tool-status'
import { mediaFailureMessage } from '@renderer/lib/media-selection'
import { usePlatformServices } from '@renderer/platform/services'
import { selectedMediaFormat } from '@shared/lib/media-choice'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MediaCard, MediaOptions } from './media-options'

export function MediaDraftPanel({
  drafts,
  tool,
  ask,
  onOpenSettings,
}: {
  drafts: ReturnType<typeof useMediaDrafts>
  tool: ReturnType<typeof useVideoToolStatus>
  ask: boolean
  onOpenSettings?: () => void
}) {
  const { t } = useTranslation()
  const platform = usePlatformServices()
  const [expanded, setExpanded] = useState(false)
  const { rows, current, draft } = drafts
  if (!current || tool.status === 'checking') return null
  if (
    tool.status === 'missing' ||
    tool.status === 'incompatible' ||
    tool.status === 'disabled'
  )
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md bg-muted/50 px-3 py-2">
        <p className="min-w-0 flex-[1_1_14rem] text-xs leading-relaxed">
          {t(
            tool.status === 'incompatible'
              ? 'mediaDownloads.issues.incompatible'
              : tool.status === 'disabled'
                ? 'mediaPicker.enableTool'
                : platform.kind === 'web'
                  ? 'mediaPicker.installServerTool'
                  : 'mediaPicker.installTool',
            { tool: 'yt-dlp' }
          )}
        </p>
        {onOpenSettings && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onOpenSettings}
          >
            {t('mediaPicker.openSettings')}
            <ChevronRightIcon aria-hidden className="size-3.5 rtl:rotate-180" />
          </Button>
        )}
      </div>
    )
  const errorNotice = (
    <div className="text-end text-xs text-muted-foreground" role="alert">
      {t(mediaFailureMessage(draft?.failure, platform.kind === 'web'), {
        tool: 'yt-dlp',
      })}{' '}
      {draft?.failure === 'ffmpeg' && onOpenSettings && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onOpenSettings}
        >
          {t('mediaPicker.openSettings')}
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={
          tool.status === 'failed' ? () => void tool.refresh() : drafts.retry
        }
      >
        {t('common.retry')}
      </Button>
    </div>
  )
  if (tool.status === 'failed') return errorNotice
  if (!draft) return null
  const selected =
    draft.catalog && selectedMediaFormat(draft.catalog, draft.choice)
  const open =
    ask ||
    expanded ||
    draft.catalog?.defaultAvailable === false ||
    !!draft.choice.formatKey ||
    draft.choice.height != null ||
    !!draft.choice.subtitles.length
  const items = rows.map((row, index) => ({
    value: row.key,
    label: `${index + 1}. ${drafts.get(row.key)?.catalog?.title || row.url}`,
  }))
  return (
    <section
      aria-label={t('mediaPicker.choose')}
      className="min-w-0 space-y-2.5"
    >
      <MediaCard
        catalog={draft.catalog}
        loadingCover={
          draft.status !== 'failed' && draft.coverState !== 'settled'
        }
        url={current.url}
        batch={
          rows.length > 1
            ? { items, value: current.key, select: drafts.select }
            : undefined
        }
      >
        {draft.status === 'ready' && !open && (
          <Button
            size="sm"
            variant="ghost"
            className="-ms-1 h-6 px-1 text-xs text-muted-foreground"
            aria-label={t('mediaPicker.choose')}
            title={t('mediaPicker.choose')}
            aria-expanded={false}
            onClick={() => setExpanded(true)}
          >
            <span>
              {t('mediaPicker.default')}
              {draft.catalog?.defaultHeight
                ? ` (${draft.catalog.defaultHeight}p)`
                : ''}
            </span>
            {selected?.kind === 'audio' ? (
              <span>{t('mediaDownloads.audio')}</span>
            ) : selected?.videoOnly ? (
              <span>{t('mediaDownloads.videoOnly')}</span>
            ) : draft.catalog?.subtitles.length ? (
              <span>{t('mediaPicker.noSelection')}</span>
            ) : null}
            <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
          </Button>
        )}
        {draft.status === 'failed'
          ? errorNotice
          : !draft.catalog && (
              <span
                role="status"
                className="shrink-0 text-xs text-muted-foreground"
              >
                {t('common.loading')}
              </span>
            )}
        {open && draft.catalog && (
          <MediaOptions
            key={current.key}
            catalog={draft.catalog}
            choice={draft.choice}
            edit={drafts.edit}
          />
        )}
      </MediaCard>
    </section>
  )
}
