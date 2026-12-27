import { MediaCard } from '@renderer/components/add-task/media-options'
import { MediaSubtitleSelect } from '@renderer/components/add-task/media-subtitle-select'
import { submitMediaBatch } from '@renderer/components/add-task/submit-media-batch'
import {
  PANEL_TITLE_CLASS,
  PanelShell,
} from '@renderer/components/desktop-kit/panel/panel-shell'
import {
  ChevronRightIcon,
  CloseIcon,
  HttpIcon,
  SettingsIcon,
  VideoIcon,
} from '@renderer/components/icons'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@renderer/components/ui/input-group'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import { useVideoToolStatus } from '@renderer/hooks/use-video-tool-status'
import { openAddTaskDialog } from '@renderer/lib/open-add-task-dialog'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import { usePlatformServices } from '@renderer/platform/services'
import { Queries } from '@shared/protocol/queries'
import type { MediaBatch } from '@shared/schemas/add-task'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { v7 as uuidv7 } from 'uuid'
import { FormatList } from './format-list'
import { inspectMedia, resetMediaPage, useMediaPage } from './store'

import {
  ExtractorNotice,
  FfmpegNotice,
  InspectionNotice,
  mediaSettings,
  useFfmpegStatus,
} from './tool-status'

const unsupportedToast = 'media-unsupported-page'
function PageSource() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { input, catalog, previewId, submitting, error } = useMediaPage()
  const analyzing = !!previewId && !catalog
  const ref = useRef<HTMLInputElement>(null)
  useEffect(
    () => () => {
      toast.close(unsupportedToast)
    },
    []
  )
  const editInput = (next = '') => {
    toast.close(unsupportedToast)
    resetMediaPage(next)
  }
  const analyze = async () => {
    toast.close(unsupportedToast)
    const result = await inspectMedia()
    if (result !== 'unsupportedPage' || !ref.current) return
    toast.add({
      id: unsupportedToast,
      type: 'error',
      title: t('mediaDownloads.issues.unsupportedPage'),
      actionProps: {
        children: t('mediaPicker.openSettings'),
        onClick: () =>
          void navigate(mediaSettings, { state: { fromMediaParser: true } }),
      },
    })
    ref.current.focus()
  }
  return (
    <form
      noValidate
      className="flex min-w-0 gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (input.trim()) void analyze()
      }}
    >
      <InputGroup className="min-w-0 flex-1">
        <InputGroupAddon>
          <HttpIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="url"
          ref={ref}
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          aria-label={t('mediaDownloads.url')}
          aria-invalid={error === 'invalid'}
          aria-describedby={error ? 'media-inspection-error' : undefined}
          placeholder={t('mediaDownloads.placeholder')}
          value={input}
          disabled={submitting}
          onPaste={(e) => {
            if (/[\r\n]/.test(e.clipboardData.getData('text').trim())) {
              e.preventDefault()
              editInput()
              useMediaPage.setState({ error: 'invalid' })
            }
          }}
          onChange={(e) => editInput(e.target.value)}
        />
        {input && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              disabled={submitting}
              type="button"
              size="icon-xs"
              aria-label={t('common.clearSearch')}
              onClick={() => {
                editInput()
                ref.current?.focus()
              }}
            >
              <CloseIcon aria-hidden />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
      {analyzing ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => resetMediaPage(input)}
        >
          {t('common.cancel')}
        </Button>
      ) : (
        <Button
          type="submit"
          variant={catalog ? 'outline' : 'default'}
          disabled={!input.trim() || submitting}
        >
          {t(
            error &&
              [
                'failed',
                'network',
                'timeout',
                'proxy',
                'incompatible',
                'missing',
                'disabled',
                'unavailable',
                'unsupported',
              ].includes(error)
              ? 'common.retry'
              : 'mediaDownloads.inspect'
          )}
        </Button>
      )}
    </form>
  )
}

function MediaActions({ available }: { available: MediaBatch['formats'] }) {
  const { t } = useTranslation()
  const { formatBytes } = useByteFormat()
  const platform = usePlatformServices()
  const { url, previewId, catalog, selected, subtitles, submitting, pending } =
    useMediaPage()
  const formats = available.filter((row) => selected.includes(row.key))
  const size =
    formats.length && formats.every((row) => row.size)
      ? formats.reduce((total, row) => total + (row.size ?? 0), 0)
      : 0
  const disabled = !formats.length || submitting
  const send = async (confirm: boolean) => {
    if (
      !catalog ||
      !previewId ||
      !url ||
      disabled ||
      useMediaPage.getState().submitting
    )
      return
    const batch: MediaBatch = {
      draftId: uuidv7(),
      previewId,
      title: catalog.title,
      formats,
      subtitles: formats.some((row) => row.kind === 'video') ? subtitles : [],
    }
    const prefill = { tab: 'links' as const, urls: url, mediaBatch: batch }
    const active = () => useMediaPage.getState().previewId === previewId
    useMediaPage.setState({ submitting: true, error: undefined })
    try {
      if (confirm) {
        await openAddTaskDialog(prefill)
        if (active()) useMediaPage.setState({ selected: [], subtitles: [] })
        return
      }
      const settings = (await transport.invoke(Queries.GetSettings)) as {
        app?: { defaultSaveDir?: string }
      }
      if (!active()) return
      const saveDir = settings.app?.defaultSaveDir?.trim()
      if (!saveDir) {
        useMediaPage.setState({ error: 'directory' })
        return
      }
      await submitMediaBatch({ ...prefill, saveDir }, batch, pending)
      if (!active()) return
      useMediaPage.setState({ selected: [], subtitles: [] })
      platform.notify(
        'info',
        formats.length > 1 ? 'task.add.batchCreated' : 'task.add.created',
        { count: formats.length }
      )
    } catch {
      if (active()) useMediaPage.setState({ error: 'submission' })
    } finally {
      if (active()) useMediaPage.setState({ submitting: false })
    }
  }
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-2">
      <span
        aria-live="polite"
        className="min-w-0 text-xs text-muted-foreground tabular-nums"
      >
        {formats.length
          ? t('mediaDownloads.selected', { total: formats.length })
          : t('mediaDownloads.hint')}
        {size > 0 && (
          <span>
            {' · '}
            {formats.some((f) => f.approximate) ? '≈ ' : ''}
            {formatBytes(size)}
          </span>
        )}
      </span>
      <div className="ms-auto flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => void send(true)}
        >
          {t('mediaDownloads.downloadTo')}
        </Button>
        <Button size="sm" disabled={disabled} onClick={() => void send(false)}>
          {submitting && <Spinner />}
          {t('mediaDownloads.downloadNow')}
        </Button>
      </div>
    </div>
  )
}

export function MediaParsePage() {
  const { t } = useTranslation()
  const tool = useVideoToolStatus(true)
  const ffmpeg = useFfmpegStatus()
  const {
    previewId,
    url,
    catalog,
    error,
    loadingCover,
    subtitles,
    submitting,
  } = useMediaPage()
  const ready = tool.status === 'ready'
  const canMerge = ffmpeg.status === 'ready'
  const formats = catalog?.formats?.filter(
    (row) => canMerge || !row.requiresFfmpeg
  )
  const recheck = async () => {
    await Promise.all([tool.refresh(), ffmpeg.refresh()])
  }
  return (
    <PanelShell
      title={
        <div className="flex min-w-0 items-center gap-2">
          <h1 className={cn(PANEL_TITLE_CLASS, 'shrink-0')}>
            {t('nav.media')}
          </h1>
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
          />
          <h2
            aria-current="page"
            className="truncate text-sm font-medium text-muted-foreground"
            title={t('mediaDownloads.inspect')}
          >
            {t('mediaDownloads.inspect')}
          </h2>
        </div>
      }
      contentClassName="px-4 sm:px-6"
      actions={
        <Link
          to={mediaSettings}
          state={{ fromMediaParser: true }}
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
          title={t('settings.integration.media.title')}
          aria-label={t('settings.integration.media.title')}
        >
          <SettingsIcon aria-hidden />
          <span className="hidden sm:inline">
            {t('settings.integration.media.title')}
          </span>
        </Link>
      }
      footer={
        ready && formats?.length ? (
          <MediaActions available={formats} />
        ) : undefined
      }
    >
      <div
        className={cn(
          'mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-3 pt-2 sm:gap-4',
          (!ready || !catalog) &&
            'max-w-2xl overflow-y-auto justify-center-safe pb-[8vh]'
        )}
      >
        {tool.status !== 'ready' ? (
          tool.status === 'checking' ? (
            <Spinner className="mx-auto" />
          ) : (
            <ExtractorNotice status={tool.status} recheck={recheck} />
          )
        ) : (
          <>
            {!catalog && (
              <div className="flex items-center gap-2.5">
                <div className="grid size-8 place-items-center rounded-lg bg-blue-500/10 text-blue-500">
                  <VideoIcon aria-hidden className="size-5" />
                </div>
                <h2 className="text-base font-semibold">
                  {t('mediaDownloads.url')}
                </h2>
              </div>
            )}
            <PageSource />
            <InspectionNotice />
            {!formats?.length && (!error || error === 'unsupported') && (
              <FfmpegNotice status={ffmpeg.status} recheck={recheck} />
            )}
            {previewId && !catalog && (
              <div
                role="status"
                className="flex items-center gap-2 text-xs text-muted-foreground"
              >
                <Spinner />
                {t('mediaDownloads.analyzing')}
              </div>
            )}
            {catalog && url && formats && (
              <>
                <MediaCard
                  url={url}
                  catalog={catalog}
                  loadingCover={loadingCover}
                >
                  {catalog.subtitles.length > 0 &&
                    formats.some((row) => row.kind === 'video') && (
                      <div className="mt-1 flex min-w-0" inert={submitting}>
                        <MediaSubtitleSelect
                          tracks={catalog.subtitles}
                          value={subtitles}
                          onChange={(subtitles) =>
                            useMediaPage.setState({ subtitles })
                          }
                        />
                      </div>
                    )}
                </MediaCard>
                {formats.length > 0 ? (
                  <FormatList
                    formats={formats}
                    notice={
                      <FfmpegNotice
                        compact
                        status={ffmpeg.status}
                        recheck={recheck}
                      />
                    }
                  />
                ) : ffmpeg.status === 'checking' ? (
                  <Spinner className="mx-auto" />
                ) : null}
              </>
            )}
          </>
        )}
      </div>
    </PanelShell>
  )
}
