import { MediaCover } from '@renderer/components/add-task/media-options'
import { MediaSubtitleSelect } from '@renderer/components/add-task/media-subtitle-select'
import { submitMediaBatch } from '@renderer/components/add-task/submit-media-batch'
import { useCompactHeader } from '@renderer/components/desktop-kit/hooks/use-compact-header'
import {
  PANEL_TITLE_CLASS,
  PanelShell,
} from '@renderer/components/desktop-kit/panel/panel-shell'
import {
  ChevronRightIcon,
  CloseIcon,
  MediaLinkIcon,
  PasteIcon,
  SettingsIcon,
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
import { formatDurationHMS } from '@renderer/lib/format'
import { openAddTaskDialog } from '@renderer/lib/open-add-task-dialog'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import { usePlatformServices } from '@renderer/platform/services'
import { Queries } from '@shared/protocol/queries'
import type { MediaBatch } from '@shared/schemas/add-task'
import type { MediaCatalog } from '@shared/schemas/media-selection'
import { type DragEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { v7 as uuidv7 } from 'uuid'
import { FormatList } from './format-list'
import { MediaDropPrompt } from './media-drop-prompt'
import { inspectMedia, resetMediaPage, useMediaPage } from './store'
import {
  ExtractorNotice,
  FfmpegNotice,
  InspectionNotice,
  mediaSettings,
  useFfmpegStatus,
} from './tool-status'

const unsupportedToast = 'media-unsupported-page'

function editInput(next = '') {
  toast.close(unsupportedToast)
  resetMediaPage(next)
}

function fillLink(text: string) {
  const link = text.trim()
  if (/[\r\n]/.test(link)) {
    editInput()
    useMediaPage.setState({ error: 'invalid' })
  } else {
    editInput(link)
  }
}

function isLinkDrag(event: DragEvent) {
  const { types } = event.dataTransfer
  return (
    !types.includes('Files') &&
    (types.includes('text/uri-list') || types.includes('text/plain'))
  )
}

function PageSource({ dragging }: { dragging: boolean }) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { input, catalog, previewId, submitting, error } = useMediaPage()
  const platform = usePlatformServices()
  const compact = useCompactHeader()
  const analyzing = !!previewId && !catalog
  const retry =
    error &&
    [
      'failed',
      'network',
      'timeout',
      'rateLimited',
      'jsRuntime',
      'restricted',
      'proxy',
      'incompatible',
      'missing',
      'disabled',
      'unavailable',
      'unsupported',
      'ffmpeg',
    ].includes(error)
  const hasInput = Boolean(input.trim())
  const ref = useRef<HTMLInputElement>(null)
  useEffect(
    () => () => {
      toast.close(unsupportedToast)
    },
    []
  )
  const paste = async () => {
    const draft = useMediaPage.getState()
    const text = await platform.readClipboard().catch(() => '')
    // Permission prompts can outlive the draft, navigation or an operator session.
    if (!ref.current || useMediaPage.getState() !== draft) return
    if (text.trim()) fillLink(text)
    else platform.notify('warn', 'mediaDownloads.pasteManually')
    ref.current.focus()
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
      className="min-w-0 shrink-0"
      onSubmit={(e) => {
        e.preventDefault()
        if (hasInput) void analyze()
      }}
    >
      <InputGroup
        className={cn(dragging && 'border-ring ring-[3px] ring-ring/50')}
      >
        <InputGroupAddon>
          <MediaLinkIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          className="placeholder:truncate"
          type="url"
          ref={ref}
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          aria-label={t('mediaDownloads.url')}
          aria-invalid={error === 'invalid'}
          aria-describedby={
            error
              ? 'media-inspection-error'
              : !previewId && !hasInput
                ? 'media-drop-title'
                : undefined
          }
          placeholder={t(
            compact ? 'mediaDownloads.url' : 'mediaDownloads.placeholder'
          )}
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
        <InputGroupAddon align="inline-end">
          {input && !analyzing && (
            <InputGroupButton
              disabled={submitting}
              size="icon-xs"
              aria-label={t('common.clearSearch')}
              onClick={() => {
                editInput()
                ref.current?.focus()
              }}
            >
              <CloseIcon aria-hidden />
            </InputGroupButton>
          )}
          {analyzing ? (
            <InputGroupButton
              key="cancel"
              variant="secondary"
              aria-label={t('common.cancel')}
              title={t('common.cancel')}
              onClick={() => {
                resetMediaPage(input)
                ref.current?.focus()
              }}
            >
              <Spinner aria-hidden className="size-3.5" />
              <span role="status">{t('mediaDownloads.analyzing')}</span>
              <CloseIcon
                aria-hidden
                className="size-3.5 text-muted-foreground"
              />
            </InputGroupButton>
          ) : hasInput ? (
            <InputGroupButton
              key="analyze"
              type="submit"
              variant={catalog ? 'secondary' : 'default'}
              disabled={submitting}
            >
              {t(retry ? 'common.retry' : 'mediaDownloads.inspect')}
            </InputGroupButton>
          ) : (
            <InputGroupButton
              key="paste"
              variant="secondary"
              onClick={() => void paste()}
            >
              <PasteIcon aria-hidden />
              {t('menu.edit.paste')}
            </InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
    </form>
  )
}

function MediaSummary({
  url,
  catalog,
  hasVideo,
}: {
  url: string
  catalog: MediaCatalog
  hasVideo: boolean
}) {
  const { loadingCover, subtitles, submitting } = useMediaPage()
  const site = new URL(url).hostname
  const title = catalog.title || site
  return (
    <section className="flex min-w-0 shrink-0 items-center gap-3">
      <MediaCover
        key={url}
        src={catalog.cover}
        loading={loadingCover}
        className="w-24 sm:w-32 [@media(max-height:560px)]:max-w-20"
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1 @lg/media:flex-row @lg/media:items-center @lg/media:gap-3">
        <div className="w-full min-w-0 @lg/media:flex-1">
          <h2
            className="line-clamp-1 wrap-anywhere text-sm font-semibold @lg/media:line-clamp-2"
            title={title}
            dir="auto"
          >
            {title}
          </h2>
          <div className="mt-0.5 flex gap-2 text-xs text-muted-foreground">
            {catalog.title && (
              <bdi className="truncate" title={url}>
                {site}
              </bdi>
            )}
            {catalog.duration ? (
              <bdi className="shrink-0 tabular-nums" dir="ltr">
                {formatDurationHMS(catalog.duration)}
              </bdi>
            ) : null}
          </div>
        </div>
        {catalog.subtitles.length > 0 && hasVideo && (
          <div
            className="flex min-w-0 max-w-full items-center rounded-md bg-muted/60 px-1 py-0.5 @lg/media:max-w-[42%] @lg/media:py-1"
            inert={submitting}
          >
            <MediaSubtitleSelect
              tracks={catalog.subtitles}
              value={subtitles}
              onChange={(subtitles) => useMediaPage.setState({ subtitles })}
            />
          </div>
        )}
      </div>
    </section>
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
    const replay = useMediaPage.getState().replay
    const prefill = {
      tab: 'links' as const,
      urls: url,
      mediaBatch: batch,
      ...(replay
        ? {
            saveDir: replay.saveDir,
            allProxy: replay.proxy,
            filename:
              formats.length === 1 && formats[0].key === replay.formatKey
                ? replay.filename
                : undefined,
          }
        : {}),
    }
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
      const saveDir = replay?.saveDir || settings.app?.defaultSaveDir?.trim()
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
    <div className="-mx-2 flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 sm:mx-0">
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
  const { previewId, url, catalog, error, submitting } = useMediaPage()
  const [dragging, setDragging] = useState(false)
  const ready = tool.status === 'ready'
  const autoInspect = useMediaPage((s) => s.autoInspect)
  const reselect = useMediaPage((s) => s.reselect)
  useEffect(() => {
    if (ready && autoInspect && useMediaPage.getState().autoInspect) {
      void inspectMedia().then((result) => {
        if (result === 'unsupportedPage')
          useMediaPage.setState({ error: 'unsupported' })
      })
    }
  }, [ready, autoInspect])
  const dropLink = (e: DragEvent<HTMLFieldSetElement>) => {
    setDragging(false)
    if (!isLinkDrag(e)) return
    e.preventDefault()
    if (!ready || submitting) return
    // URI lists can carry comment lines. Do not join multiple URLs.
    const links = e.dataTransfer
      .getData('text/uri-list')
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.startsWith('#'))
    const text = links.length
      ? links.join('\n')
      : e.dataTransfer.getData('text/plain')
    if (!text.trim()) return
    fillLink(text)
    e.currentTarget.querySelector<HTMLInputElement>('input[type=url]')?.focus()
  }
  const canMerge = ffmpeg.status === 'ready'
  const showToolNotice =
    ready && !canMerge && ffmpeg.status !== 'checking' && !error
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
        ) : showToolNotice ? (
          <FfmpegNotice status={ffmpeg.status} recheck={recheck} />
        ) : undefined
      }
    >
      <fieldset
        aria-label={t('mediaDownloads.url')}
        className={cn(
          '@container/media flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-4 pt-2 sm:px-6 [@media(max-height:560px)]:gap-2',
          (!ready || !catalog) && 'overflow-y-auto pb-4'
        )}
        onDragOver={(event) => {
          if (!isLinkDrag(event)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = ready && !submitting ? 'copy' : 'none'
          if (ready && !submitting) setDragging(true)
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          )
            setDragging(false)
        }}
        onDrop={dropLink}
      >
        {tool.status !== 'ready' ? (
          tool.status === 'checking' ? (
            <div className="flex min-h-9 items-center gap-2 text-xs text-muted-foreground">
              <Spinner />
              {t('settings.integration.media.detection.status.checking')}
            </div>
          ) : (
            <ExtractorNotice status={tool.status} recheck={recheck} />
          )
        ) : (
          <>
            <PageSource dragging={dragging} />
            {error && (!dragging || catalog) && <InspectionNotice />}
            {!previewId && (!error || dragging) && (
              <MediaDropPrompt dragging={dragging} />
            )}
            {reselect && catalog && (
              <p role="status" className="text-sm text-muted-foreground">
                {t('mediaDownloads.reselect')}
              </p>
            )}
            {catalog && url && formats && (
              <>
                <MediaSummary
                  url={url}
                  catalog={catalog}
                  hasVideo={formats.some((row) => row.kind === 'video')}
                />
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
      </fieldset>
    </PanelShell>
  )
}
