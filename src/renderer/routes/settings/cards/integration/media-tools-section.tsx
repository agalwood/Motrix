import { CopyButton } from '@renderer/components/desktop-kit/copy-button'
import { MiddleEllipsis } from '@renderer/components/desktop-kit/middle-ellipsis'
import {
  CheckIcon,
  EditIcon,
  HelpIcon,
  InstallIcon,
  RefreshIcon,
  SecurityWarningIcon,
  VerifiedToolIcon,
} from '@renderer/components/icons'
import { SettingsFormRow } from '@renderer/components/settings-kit/settings-form-row'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@renderer/components/ui/form'
import { Input } from '@renderer/components/ui/input'
import { useFfmpegInstall } from '@renderer/hooks/use-ffmpeg-install'
import { transport } from '@renderer/lib/transport'
import { EXTERNAL_URLS, getFfmpegManualUrl } from '@shared/external-urls'
import { Queries } from '@shared/protocol/queries'
import { type Ref, useEffect, useId, useRef, useState } from 'react'
import { useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import type { IntegrationFormValues } from './integration-dialog'
import { MediaAdvancedOptions } from './media-advanced-options'
import { MediaInstallControls } from './media-install-controls'
import { showMediaInstallToast } from './media-install-toast'

// Local mirror of the FfmpegDetectionResult shape from
// `src/core/plugin/capabilities/ffmpeg-detect.ts`. Renderer cannot import
// from @core, so the structural shape is duplicated here. Keep in sync when
// CandidateKind / CandidateState evolves.
type CandidateKindUI = 'manual' | 'userData' | 'env' | 'path'
type CandidateStateUI =
  | 'active'
  | 'available'
  | 'missing'
  | 'untrusted'
  | 'verification_unavailable'
  | 'unconfigured'
  | 'version_mismatch'

interface FfmpegDetectionResultUI {
  active: { path: string; version: string } | null
  candidates: Array<{
    kind: CandidateKindUI
    path: string | null
    state: CandidateStateUI
    version?: string
  }>
}

function candidateStateVariant(state: CandidateStateUI) {
  if (state === 'active') return 'default'
  if (state === 'available') return 'secondary'
  if (state === 'version_mismatch' || state === 'untrusted') {
    return 'destructive'
  }
  return 'outline'
}

export function MediaToolsSection({
  headingRef,
}: {
  headingRef?: Ref<HTMLHeadingElement>
}) {
  const { t, i18n } = useTranslation()
  const form = useFormContext<IntegrationFormValues>()
  const [detection, setDetection] = useState<FfmpegDetectionResultUI | null>(
    null
  )
  const [customPathEditing, setCustomPathEditing] = useState(false)
  const [installPrompt, setInstallPrompt] = useState(false)
  const installPanelId = useId()
  const {
    status: installStatus,
    installing,
    install: installFfmpeg,
    cancel: cancelFfmpeg,
  } = useFfmpegInstall()
  const [installedHere, setInstalledHere] = useState(false)
  const [detectionRefreshFailed, setDetectionRefreshFailed] = useState(false)
  const detectionGeneration = useRef(0)
  const canInstall = ['darwin', 'linux', 'win32', 'web'].includes(
    transport.platform
  )
  const errors = form.formState.errors.media
  const pathError = errors?.ffmpegBinaryPath
  const advancedHasError = Boolean(
    pathError || errors?.ffmpegStagingMB || errors?.ffmpegOpTimeoutSec
  )
  const editingPath = customPathEditing || Boolean(pathError)
  const phase = installStatus?.phase ?? 'idle'
  const installPhase =
    phase === 'failed' || phase === 'installed' || phase === 'cancelled'
      ? 'idle'
      : phase

  useEffect(() => {
    let cancelled = false
    const generation = ++detectionGeneration.current
    transport
      .invoke(Queries.GetFfmpegDetection)
      .then((d) => {
        if (cancelled || generation !== detectionGeneration.current) return
        setDetection(d as FfmpegDetectionResultUI)
        setDetectionRefreshFailed(false)
      })
      .catch(() => {
        if (!cancelled && generation === detectionGeneration.current)
          setDetectionRefreshFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const refresh = async () => {
    const generation = ++detectionGeneration.current
    try {
      const r = (await transport.invoke(
        Queries.GetFfmpegDetection
      )) as FfmpegDetectionResultUI
      if (generation !== detectionGeneration.current) return
      setDetection(r)
      setDetectionRefreshFailed(false)
    } catch {
      // Detection is independent of the already committed installation result.
      if (generation === detectionGeneration.current)
        setDetectionRefreshFailed(true)
    }
  }

  const install = async () => {
    setInstallPrompt(false)
    setInstalledHere(false)
    try {
      const result = await installFfmpeg()
      if (!result) return
      if (result.ok) {
        showMediaInstallToast('FFmpeg', 'installed')
        setInstalledHere(true)
        await refresh()
      } else if (result.error === 'cancelled') {
        showMediaInstallToast('FFmpeg', 'cancelled')
      } else {
        showMediaInstallToast(
          'FFmpeg',
          'failed',
          `settings.integration.media.download.errors.${result.error}`
        )
      }
    } catch {
      showMediaInstallToast(
        'FFmpeg',
        'failed',
        'settings.integration.media.download.errors.download'
      )
    }
  }

  const cancelInstall = async () => {
    try {
      await cancelFfmpeg()
    } catch {
      showMediaInstallToast('FFmpeg', 'cancelFailed')
    }
  }

  const activeCandidate = detection?.candidates.find(
    (c) => c.state === 'active'
  )
  const activeSource = activeCandidate
    ? t(`settings.integration.media.candidateKind.${activeCandidate.kind}`)
    : null
  const hasUntrustedCandidate =
    !detection?.active &&
    detection?.candidates.some((candidate) => candidate.state === 'untrusted')
  const verificationUnavailable = detection?.candidates.some(
    (candidate) => candidate.state === 'verification_unavailable'
  )
  const detectionProblem =
    detectionRefreshFailed || Boolean(verificationUnavailable)
  const mismatch = detection?.candidates.some(
    (candidate) => candidate.state === 'version_mismatch'
  )
  const headerDescription = detection?.active
    ? t('settings.integration.media.desc')
    : mismatch && !hasUntrustedCandidate
      ? t('mediaDownloads.issues.incompatible', { tool: 'FFmpeg' })
      : t(
          `settings.integration.media.detection.status.${
            hasUntrustedCandidate
              ? 'blocked'
              : detectionProblem
                ? 'failed'
                : detection
                  ? 'missing'
                  : 'checking'
          }`
        )
  const candidates = detection?.candidates ?? []
  const editableCandidates: FfmpegDetectionResultUI['candidates'] =
    candidates.some((candidate) => candidate.kind === 'manual')
      ? candidates
      : [{ kind: 'manual', path: null, state: 'unconfigured' }, ...candidates]
  const candidateCount = candidates.length
  const showInstallControls = canInstall && (installPrompt || installing)
  const directoryLabel = installStatus?.directory
    ? t('settings.integration.media.download.directory', { path: '\0' }).split(
        '\0'
      )
    : null

  return (
    <div className="space-y-4">
      <section
        data-testid="media-detection-card"
        aria-label="FFmpeg"
        className="space-y-3 rounded-lg border border-border bg-card p-3 pb-2"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h4
              ref={headingRef}
              id="integration-ffmpeg"
              tabIndex={-1}
              className="flex flex-wrap items-center gap-2 text-sm font-medium"
            >
              <bdi dir="ltr">
                FFmpeg
                {detection?.active?.version && ` ${detection.active.version}`}
              </bdi>
              {detection?.active && (
                <VerifiedToolIcon className="size-4 shrink-0" aria-hidden />
              )}
              {hasUntrustedCandidate && (
                <SecurityWarningIcon
                  className="size-4 text-destructive"
                  aria-hidden
                />
              )}
            </h4>
            <p aria-live="polite" className="text-xs text-muted-foreground">
              {headerDescription}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              render={
                <a
                  href={getFfmpegManualUrl(i18n.language)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={t('settings.integration.media.download.manual')}
                  title={t('settings.integration.media.download.manual')}
                  // biome-ignore lint/a11y/noRedundantRoles: Base UI Button applies button semantics unless this rendered anchor explicitly overrides them.
                  role="link"
                />
              }
              nativeButton={false}
              size="icon-sm"
              variant="ghost"
            >
              <HelpIcon className="size-4 text-muted-foreground" aria-hidden />
            </Button>
            {canInstall ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={installing}
                aria-label={t('settings.integration.media.download.action', {
                  tool: 'FFmpeg',
                })}
                title={t('settings.integration.media.download.action', {
                  tool: 'FFmpeg',
                })}
                aria-expanded={installPrompt}
                aria-controls={installPrompt ? installPanelId : undefined}
                onClick={() => setInstallPrompt(!installPrompt)}
              >
                <InstallIcon
                  className="size-3.5 text-muted-foreground"
                  aria-hidden
                />
              </Button>
            ) : (
              <Button
                render={
                  <a
                    href={EXTERNAL_URLS.github.ffmpegStaticReleases}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t(
                      'settings.integration.media.download.manualDownload',
                      { tool: 'FFmpeg' }
                    )}
                    title={t(
                      'settings.integration.media.download.manualDownload',
                      { tool: 'FFmpeg' }
                    )}
                    // biome-ignore lint/a11y/noRedundantRoles: Base UI Button applies button semantics unless this rendered anchor explicitly overrides them.
                    role="link"
                  />
                }
                nativeButton={false}
                size="icon-xs"
                variant="ghost"
              >
                <InstallIcon
                  className="size-3.5 text-muted-foreground"
                  aria-hidden
                />
              </Button>
            )}
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t('settings.integration.media.refresh')}
              onClick={refresh}
            >
              <RefreshIcon className="size-4 text-muted-foreground" />
            </Button>
          </div>
        </div>

        {showInstallControls && (
          <div
            id={installPanelId}
            className="space-y-2 text-xs text-muted-foreground"
          >
            <MediaInstallControls
              tool="FFmpeg"
              notice={
                transport.platform === 'win32'
                  ? t('settings.integration.media.download.disclosure')
                  : undefined
              }
              onDismiss={() => setInstallPrompt(false)}
              onInstall={install}
              progress={
                installing
                  ? {
                      phase: installPhase,
                      download:
                        installPhase === 'downloading'
                          ? (installStatus ?? undefined)
                          : undefined,
                      onCancel:
                        installPhase === 'metadata' ||
                        installPhase === 'downloading'
                          ? cancelInstall
                          : undefined,
                    }
                  : undefined
              }
            />
          </div>
        )}

        <MediaAdvancedOptions hasError={advancedHasError}>
          <FormField
            control={form.control}
            name="media.ffmpegStagingMB"
            render={({ field }) => (
              <SettingsFormRow>
                <div className="space-y-1">
                  <FormLabel>
                    {t('settings.integration.media.stagingMB')}
                  </FormLabel>
                  <FormDescription className="text-xs">
                    {t('settings.integration.media.stagingMBDesc')}
                  </FormDescription>
                </div>
                <FormControl>
                  <Input
                    {...field}
                    type="number"
                    min={256}
                    max={65536}
                    data-testid="media-staging-mb-input"
                    className="w-30 h-8"
                    value={Number.isFinite(field.value) ? field.value : ''}
                    onChange={(event) =>
                      field.onChange(event.target.valueAsNumber)
                    }
                  />
                </FormControl>
              </SettingsFormRow>
            )}
          />

          <FormField
            control={form.control}
            name="media.ffmpegOpTimeoutSec"
            render={({ field }) => (
              <SettingsFormRow>
                <div className="space-y-1">
                  <FormLabel>
                    {t('settings.integration.media.opTimeoutSec')}
                  </FormLabel>
                  <FormDescription className="text-xs">
                    {t('settings.integration.media.opTimeoutSecDesc')}
                  </FormDescription>
                </div>
                <FormControl>
                  <Input
                    {...field}
                    type="number"
                    min={60}
                    max={3600}
                    data-testid="media-op-timeout-sec-input"
                    className="w-30 h-8"
                    value={Number.isFinite(field.value) ? field.value : ''}
                    onChange={(event) =>
                      field.onChange(event.target.valueAsNumber)
                    }
                  />
                </FormControl>
              </SettingsFormRow>
            )}
          />
          <div className="space-y-2 border-t pt-3 text-xs text-muted-foreground">
            {detection && (
              <p className="flex flex-wrap items-baseline gap-x-2">
                {activeSource && (
                  <span>
                    {t('settings.integration.media.detection.usingSource', {
                      source: activeSource,
                    })}
                  </span>
                )}
                <span>
                  {t('settings.integration.media.detection.sourcesChecked', {
                    count: candidateCount,
                  })}
                </span>
              </p>
            )}
            <div className="overflow-hidden rounded-md border border-border bg-background/70 text-xs mb-1">
              <div className="grid grid-cols-[9rem_minmax(0,1fr)_5rem] gap-3 border-b border-border px-3 py-2 font-medium text-muted-foreground">
                <span>{t('settings.integration.media.detection.source')}</span>
                <span>
                  {t('settings.integration.media.detection.location')}
                </span>
                <span className="text-end">
                  {t('settings.integration.media.detection.result')}
                </span>
              </div>
              {editableCandidates.map((c) => (
                <div
                  key={c.kind}
                  data-testid={`candidate-row-${c.kind}`}
                  className="grid min-h-11 grid-cols-[9rem_minmax(0,1fr)_5rem] items-center gap-3 border-b border-border px-3 py-2 last:border-b-0"
                >
                  <span className="min-w-0 break-all font-medium text-foreground">
                    {t(`settings.integration.media.candidateKind.${c.kind}`)}
                  </span>
                  {c.kind === 'manual' ? (
                    <FormField
                      control={form.control}
                      name="media.ffmpegBinaryPath"
                      render={({ field }) => (
                        <FormItem className="grid min-h-7 min-w-0 grid-cols-[minmax(0,1fr)_1.5rem] items-center gap-1">
                          {editingPath ? (
                            <FormControl>
                              <Input
                                {...field}
                                autoFocus
                                data-testid="media-binary-path-input"
                                title={field.value || undefined}
                                aria-label={t(
                                  'settings.integration.media.binaryPath'
                                )}
                                placeholder={t(
                                  'settings.integration.media.detection.notConfigured'
                                )}
                                className="h-7 min-w-0 px-2 font-mono text-xs text-foreground placeholder:text-xs md:text-xs md:placeholder:text-xs"
                                onKeyDown={async (event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault()
                                    if (
                                      await form.trigger(
                                        'media.ffmpegBinaryPath'
                                      )
                                    )
                                      setCustomPathEditing(false)
                                  } else if (event.key === 'Escape') {
                                    setCustomPathEditing(false)
                                  }
                                }}
                              />
                            </FormControl>
                          ) : field.value ? (
                            <MiddleEllipsis
                              text={field.value}
                              className="text-muted-foreground"
                            />
                          ) : (
                            <span className="text-muted-foreground">
                              {t(
                                'settings.integration.media.detection.notConfigured'
                              )}
                            </span>
                          )}
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            className="shrink-0 text-muted-foreground"
                            aria-label={t(
                              editingPath
                                ? 'settings.integration.media.detection.finishEditingCustomPath'
                                : 'settings.integration.media.detection.editCustomPath'
                            )}
                            title={t(
                              editingPath
                                ? 'settings.integration.media.detection.finishEditingCustomPath'
                                : 'settings.integration.media.detection.editCustomPath'
                            )}
                            onClick={async () => {
                              if (!editingPath) setCustomPathEditing(true)
                              else if (
                                await form.trigger('media.ffmpegBinaryPath')
                              )
                                setCustomPathEditing(false)
                            }}
                          >
                            {editingPath ? (
                              <CheckIcon aria-hidden />
                            ) : (
                              <EditIcon aria-hidden />
                            )}
                          </Button>
                          <FormMessage className="col-span-full text-xs" />
                        </FormItem>
                      )}
                    />
                  ) : c.kind === 'userData' && c.path ? (
                    <div className="grid h-7 min-w-0 grid-cols-[minmax(0,1fr)_1.5rem] items-center gap-1">
                      <MiddleEllipsis
                        text={c.path}
                        className="text-muted-foreground"
                      />
                      <CopyButton
                        content={c.path}
                        iconPosition="end"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t(
                          'settings.integration.media.detection.copyManagedPath'
                        )}
                        title={t(
                          'settings.integration.media.detection.copyManagedPath'
                        )}
                        className="shrink-0 text-muted-foreground hover:text-foreground"
                      />
                    </div>
                  ) : (
                    <div className="min-w-0">
                      {c.path ? (
                        <MiddleEllipsis
                          text={c.path}
                          className="text-muted-foreground"
                        />
                      ) : (
                        <span className="text-muted-foreground">
                          {t(
                            'settings.integration.media.detection.notConfigured'
                          )}
                        </span>
                      )}
                    </div>
                  )}
                  <Badge
                    variant={candidateStateVariant(c.state)}
                    className="justify-self-end rounded-md"
                  >
                    {t(
                      c.state === 'verification_unavailable'
                        ? 'settings.integration.media.state.verificationUnavailable'
                        : `settings.integration.media.state.${c.state}`
                    )}
                  </Badge>
                </div>
              ))}
            </div>
            {detectionProblem && (
              <p role="alert">
                {t(
                  'settings.integration.media.download.detectionRefreshFailed'
                )}
              </p>
            )}
            {hasUntrustedCandidate && (
              <p>
                {t(
                  transport.platform === 'win32'
                    ? 'settings.integration.media.download.disclosure'
                    : 'settings.integration.media.detection.untrustedDesc'
                )}
              </p>
            )}
            {detection &&
              !detection.active &&
              !hasUntrustedCandidate &&
              !detectionProblem && (
                <p>
                  {t('settings.integration.media.detection.unavailableDesc')}
                </p>
              )}
            {installStatus?.directory && (
              <div
                data-testid="ffmpeg-installed-directory"
                className="flex min-w-0 items-center gap-1.5"
              >
                <span className="shrink-0">{directoryLabel?.[0]}</span>
                <MiddleEllipsis
                  text={installStatus.directory}
                  className="flex-1"
                />
                {directoryLabel?.[1] && (
                  <span className="shrink-0">{directoryLabel[1]}</span>
                )}
                <CopyButton
                  content={installStatus.directory}
                  iconPosition="end"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t(
                    'settings.integration.media.detection.copyManagedPath'
                  )}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                />
              </div>
            )}
            {installedHere && transport.platform !== 'web' && (
              <p>
                {t('settings.integration.media.download.restartPluginHint')}
              </p>
            )}
            {transport.platform !== 'web' &&
              form.formState.dirtyFields.media?.ffmpegBinaryPath && (
                <p>{t('settings.integration.media.applyHint')}</p>
              )}
          </div>
        </MediaAdvancedOptions>
      </section>
    </div>
  )
}
