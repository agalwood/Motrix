import {
  ExternalLinkIcon,
  RefreshIcon,
  StatusErrorIcon,
  WarningIcon,
} from '@renderer/components/icons'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { useTransportMirror } from '@renderer/hooks/use-transport-mirror'
import { mediaInspectionMessages } from '@renderer/lib/media-selection'
import { openAddTaskDialog } from '@renderer/lib/open-add-task-dialog'
import { transport } from '@renderer/lib/transport'
import { usePlatformServices } from '@renderer/platform/services'
import { EXTERNAL_URLS } from '@shared/external-urls'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { z } from 'zod'
import { MediaEmptyState } from './media-drop-prompt'
import { useMediaPage } from './store'

export const mediaSettings = '/settings/integration#integration-media'
const ffmpegSettings = '/settings/integration#integration-ffmpeg'
const detectionSchema = z.object({
  active: z.object({ version: z.string() }).nullable(),
  candidates: z.array(z.object({ state: z.string() })),
})

type FfmpegStatus =
  'checking' | 'ready' | 'missing' | 'incompatible' | 'blocked' | 'failed'
function ffmpegStatus(result: unknown): FfmpegStatus {
  const parsed = detectionSchema.safeParse(result)
  if (!parsed.success) return 'failed'
  const { active, candidates } = parsed.data
  if (active) return active.version ? 'ready' : 'incompatible'
  if (candidates.some((c) => c.state === 'untrusted')) return 'blocked'
  if (candidates.some((c) => c.state === 'version_mismatch'))
    return 'incompatible'
  if (candidates.some((c) => c.state === 'verification_unavailable'))
    return 'failed'
  return 'missing'
}

export function useFfmpegStatus() {
  const [status, setStatus] = useState<FfmpegStatus>('checking')
  const { refresh } = useTransportMirror({
    events: [Events.MediaToolsChanged],
    refreshOnSettingsSave: true,
    refetchOnVisibility: true,
    load: async (stale) => {
      const result = await transport
        .invoke(Queries.GetFfmpegDetection)
        .catch(() => null)
      if (!stale()) setStatus(ffmpegStatus(result))
    },
  })
  return { status, refresh }
}

function SettingsLink({
  to,
  primary = false,
}: {
  to: string
  primary?: boolean
}) {
  const { t } = useTranslation()
  return (
    <Link
      to={to}
      state={{ fromMediaParser: true }}
      className={buttonVariants({
        variant: primary ? 'default' : 'outline',
        size: primary ? 'sm' : 'xs',
      })}
    >
      {t(
        to === '/settings/network'
          ? 'panel.downloads.stats.natSettings'
          : 'mediaPicker.openSettings'
      )}
    </Link>
  )
}

function Recheck({ onCheck }: { onCheck: () => Promise<void> }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={busy}
      onClick={async () => {
        setBusy(true)
        try {
          await onCheck()
        } finally {
          setBusy(false)
        }
      }}
    >
      <RefreshIcon aria-hidden className={busy ? 'animate-spin' : ''} />
      {t('settings.integration.media.refresh')}
    </Button>
  )
}

export function ExtractorNotice({
  status,
  recheck,
}: {
  status: 'missing' | 'disabled' | 'incompatible' | 'failed'
  recheck: () => Promise<void>
}) {
  const { t } = useTranslation()
  const platform = usePlatformServices()
  const title = {
    missing: t('settings.integration.media.detection.status.missing'),
    failed: t('settings.integration.media.detection.status.failed'),
    incompatible: t('settings.integration.media.state.version_mismatch'),
    disabled: t('settings.integration.media.ytdlp.title'),
  }
  const description = {
    disabled: 'mediaPicker.enableTool',
    missing:
      platform.kind === 'web'
        ? 'mediaPicker.installServerTool'
        : 'mediaPicker.installTool',
    incompatible: 'mediaDownloads.issues.incompatible',
    failed: 'mediaDownloads.issues.checkFailed',
  } as const
  return (
    <section
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl bg-muted/60 p-4"
      role="alert"
    >
      <div className="flex min-w-0 flex-[1_1_20rem] items-start gap-3">
        <WarningIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400"
        />
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold">
            {status !== 'disabled' && <bdi dir="ltr">yt-dlp · </bdi>}
            {title[status]}
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t(description[status], { tool: 'yt-dlp' })}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1 max-sm:ps-7">
        <SettingsLink to={mediaSettings} primary />
        <Recheck onCheck={recheck} />
      </div>
    </section>
  )
}

export function FfmpegNotice({
  compact = false,
  status,
  recheck,
}: {
  compact?: boolean
  status: FfmpegStatus
  recheck: () => Promise<void>
}) {
  const { t } = useTranslation()
  if (status === 'ready' || status === 'checking') return null
  const issue =
    status === 'incompatible'
      ? t('mediaDownloads.issues.incompatible', { tool: 'FFmpeg' })
      : status === 'failed'
        ? t('mediaDownloads.issues.checkFailed', { tool: 'FFmpeg' })
        : 'FFmpeg · ' +
          t(
            status === 'blocked'
              ? 'settings.integration.media.detection.status.blocked'
              : 'settings.integration.media.detection.status.missing'
          )
  const detail = (
    <div
      className={
        compact
          ? 'flex flex-wrap items-center gap-2 px-3 py-2 text-sm'
          : '-mx-2 flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2 text-sm sm:mx-0'
      }
      role="status"
    >
      <div className="flex min-w-0 flex-[1_1_14rem] items-start gap-2">
        <WarningIcon
          aria-hidden
          className="size-4 shrink-0 text-amber-700 dark:text-amber-400"
        />
        <p>
          <span className="block font-medium">{issue}</span>
          <span className="text-muted-foreground">
            {t('mediaDownloads.issues.singleOnly')}
          </span>
        </p>
      </div>
      <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
        <SettingsLink to={ffmpegSettings} />
        <Recheck onCheck={recheck} />
      </div>
    </div>
  )
  if (!compact) return detail
  return (
    <Popover>
      <PopoverTrigger
        aria-label={issue}
        render={
          <Button
            variant="ghost"
            size="xs"
            className="shrink-0 text-muted-foreground"
          />
        }
      >
        <WarningIcon
          aria-hidden
          className="size-4 shrink-0 text-amber-700 dark:text-amber-400"
        />
        <span className="hidden @md:inline">FFmpeg</span>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-w-[calc(100vw-2rem)] p-0"
        aria-label={issue}
      >
        {detail}
      </PopoverContent>
    </Popover>
  )
}

const messages = {
  invalid: 'mediaDownloads.invalid',
  direct: 'mediaDownloads.issues.direct',
  ...mediaInspectionMessages,
  directory: 'mediaDownloads.missingDirectory',
  submission: 'task.add.submissionUnconfirmed',
} as const

export function InspectionNotice() {
  const { t } = useTranslation()
  const { error, url } = useMediaPage()
  const platform = usePlatformServices()
  if (!error) return null
  const target =
    error === 'ffmpeg'
      ? ffmpegSettings
      : error === 'directory'
        ? '/settings/downloads'
        : error === 'proxy' || error === 'network' || error === 'timeout'
          ? '/settings/network'
          : [
                'missing',
                'disabled',
                'failed',
                'incompatible',
                'unsupported',
              ].includes(error)
            ? mediaSettings
            : null
  const message =
    error === 'missing' && platform.kind === 'web'
      ? 'mediaPicker.installServerTool'
      : messages[error]
  const text = t(message, { tool: 'yt-dlp' })
  if (error === 'invalid' || error === 'directory' || error === 'submission') {
    return (
      <div
        id="media-inspection-error"
        role="alert"
        className="flex shrink-0 flex-wrap items-center gap-2 text-sm"
      >
        <StatusErrorIcon aria-hidden className="size-4 text-destructive" />
        <span className="min-w-0 flex-1">{text}</span>
        {target && <SettingsLink to={target} />}
      </div>
    )
  }
  return (
    <MediaEmptyState>
      <div
        id="media-inspection-error"
        role={error === 'direct' ? 'status' : 'alert'}
        className="flex w-full max-w-sm flex-col items-center gap-1.5 text-balance"
      >
        <p className="font-sans text-base font-medium tracking-tight text-foreground/90">
          {text}
        </p>
        {error === 'unsupported' && (
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t('mediaDownloads.issues.checkLink')}
          </p>
        )}
      </div>
      {target && (
        <div className="mt-3">
          <SettingsLink to={target} primary={error !== 'unsupported'} />
        </div>
      )}
      {error === 'jsRuntime' && (
        <a
          href={EXTERNAL_URLS.github.ytdlpRuntime}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonVariants({
            variant: 'outline',
            size: 'sm',
            className: 'mt-3',
          })}
        >
          {t('mediaDownloads.issues.runtimeHelp')}
          <ExternalLinkIcon aria-hidden />
        </a>
      )}
      {error === 'direct' && url && (
        <Button
          size="sm"
          variant="outline"
          className="mt-3"
          onClick={() =>
            void openAddTaskDialog({ tab: 'links', urls: url }).catch(() =>
              platform.notify('error', 'task.add.submissionUnconfirmed')
            )
          }
        >
          {t('chrome.newTask')}
        </Button>
      )}
    </MediaEmptyState>
  )
}
