import {
  HelpIcon,
  InstallIcon,
  RefreshIcon,
  VerifiedToolIcon,
} from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'
import { useTransportMirror } from '@renderer/hooks/use-transport-mirror'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import { EXTERNAL_URLS } from '@shared/external-urls'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import {
  type YtdlpInstallStatus,
  ytdlpInstallStatusSchema,
} from '@shared/types/ytdlp-install'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MediaInstallControls } from './media-install-controls'
import { showMediaInstallToast } from './media-install-toast'

interface YtdlpToolHeaderProps {
  children: ReactNode
  version: string | null
  statusLabel: string
  detecting: boolean
  refreshDisabled: boolean
  onRefresh: () => void
}

const installErrors = {
  download: 'settings.integration.media.download.errors.download',
  verification: 'settings.integration.media.download.errors.verification',
  unsupported: 'settings.integration.media.download.errors.unsupported',
  install: 'settings.integration.media.download.errors.install',
  'python-unavailable': 'settings.integration.media.ytdlp.pythonUnavailable',
} as const satisfies Record<NonNullable<YtdlpInstallStatus['error']>, string>

export function YtdlpToolHeader({
  children,
  version,
  statusLabel,
  detecting,
  refreshDisabled,
  onRefresh,
}: YtdlpToolHeaderProps) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<YtdlpInstallStatus | null>()
  const [action, setAction] = useState<'idle' | 'confirm' | 'submitting'>(
    'idle'
  )
  const confirm = action === 'confirm'
  const pending = useRef(false)
  const panelId = useId()
  const { refresh } = useTransportMirror({
    events: [Events.YtdlpInstallStatusChanged],
    refreshOnSettingsSave: false,
    load: async (stale) => {
      try {
        const next = ytdlpInstallStatusSchema.parse(
          await transport.invoke(Queries.GetYtdlpInstallStatus)
        )
        if (!stale()) setStatus(next)
      } catch (error) {
        if (!stale()) setStatus(null)
        throw error
      }
    },
  })
  const phase = status?.phase
  useEffect(() => {
    if (phase === 'installed') onRefresh()
  }, [phase, onRefresh])
  const installPhase =
    phase === 'downloading' || phase === 'verifying' || phase === 'installing'
      ? phase
      : 'idle'
  const busy = action === 'submitting' || installPhase !== 'idle'
  const installLabel = t('settings.integration.media.download.action', {
    tool: 'yt-dlp',
  })
  const manualLabel = t('settings.integration.media.ytdlp.manual')
  const refreshLabel = t('settings.integration.media.ytdlp.refresh')
  const manualDownload = t(
    'settings.integration.media.download.manualDownload',
    { tool: 'yt-dlp' }
  )
  const install = async () => {
    if (pending.current || busy) return
    pending.current = true
    setAction('submitting')
    try {
      const result = ytdlpInstallStatusSchema.parse(
        await transport.invoke(Commands.InstallYtdlp)
      )
      if (result.phase === 'installed' || result.phase === 'cancelled') {
        showMediaInstallToast('yt-dlp', result.phase)
      } else {
        showMediaInstallToast(
          'yt-dlp',
          'failed',
          installErrors[result.error ?? 'install']
        )
      }
    } catch {
      showMediaInstallToast('yt-dlp', 'failed', installErrors.install)
    } finally {
      await refresh()
      pending.current = false
      setAction('idle')
    }
  }
  const cancel = async () => {
    try {
      await transport.invoke(Commands.CancelYtdlpInstall)
      await refresh()
    } catch {
      showMediaInstallToast('yt-dlp', 'cancelFailed')
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 space-y-1">
          <h4 className="flex items-center gap-2 text-sm font-medium">
            <bdi dir="ltr">yt-dlp{version && ` ${version}`}</bdi>
            {version && (
              <VerifiedToolIcon className="size-4 shrink-0" aria-hidden />
            )}
          </h4>
          <div
            role="status"
            className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground"
          >
            {statusLabel}
          </div>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-1">
          <Button
            render={
              <a
                href={EXTERNAL_URLS.github.ytdlpManual}
                target="_blank"
                rel="noopener noreferrer"
                // biome-ignore lint/a11y/noRedundantRoles: Preserve link semantics through the Base UI render prop.
                role="link"
                aria-label={manualLabel}
                title={manualLabel}
              />
            }
            nativeButton={false}
            size="icon-sm"
            variant="ghost"
          >
            <HelpIcon aria-hidden className="size-4 text-muted-foreground" />
          </Button>
          {status === null || status?.supported === false ? (
            <Button
              render={
                <a
                  href={EXTERNAL_URLS.github.ytdlpReleases}
                  target="_blank"
                  rel="noopener noreferrer"
                  // biome-ignore lint/a11y/noRedundantRoles: Preserve link semantics through the Base UI render prop.
                  role="link"
                  aria-label={manualDownload}
                  title={manualDownload}
                />
              }
              nativeButton={false}
              size="icon-xs"
              variant="ghost"
            >
              <InstallIcon
                aria-hidden
                className="size-3.5 text-muted-foreground"
              />
            </Button>
          ) : (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={installLabel}
              title={installLabel}
              disabled={!status || busy}
              aria-expanded={confirm}
              aria-controls={confirm ? panelId : undefined}
              onClick={() => setAction(confirm ? 'idle' : 'confirm')}
            >
              <InstallIcon
                aria-hidden
                className="size-3.5 text-muted-foreground"
              />
            </Button>
          )}
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={refreshLabel}
            title={refreshLabel}
            disabled={refreshDisabled || busy}
            onClick={onRefresh}
          >
            <RefreshIcon
              aria-hidden
              className={cn(
                'size-4 text-muted-foreground',
                detecting && 'motion-safe:animate-spin'
              )}
            />
          </Button>
          {children}
        </div>
      </div>
      {(confirm || busy) && (
        <div id={panelId}>
          <MediaInstallControls
            tool="yt-dlp"
            onInstall={install}
            onDismiss={() => setAction('idle')}
            progress={
              busy
                ? {
                    phase: installPhase,
                    download:
                      phase === 'downloading'
                        ? (status ?? undefined)
                        : undefined,
                    onCancel: phase === 'downloading' ? cancel : undefined,
                  }
                : undefined
            }
          />
        </div>
      )}
    </>
  )
}
