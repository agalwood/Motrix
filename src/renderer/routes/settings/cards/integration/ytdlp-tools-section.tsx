import { MiddleEllipsis } from '@renderer/components/desktop-kit/middle-ellipsis'
import { SettingsFormRow } from '@renderer/components/settings-kit/settings-form-row'
import { Button } from '@renderer/components/ui/button'
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
} from '@renderer/components/ui/form'
import { Input } from '@renderer/components/ui/input'
import { Switch } from '@renderer/components/ui/switch'
import { transport } from '@renderer/lib/transport'
import { useOptionalPlatformServices } from '@renderer/platform/services'
import { Queries } from '@shared/protocol/queries'
import { useCallback, useEffect, useState } from 'react'
import { useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import type { IntegrationFormValues } from './integration-dialog'
import { MediaAdvancedOptions } from './media-advanced-options'
import {
  type FormatEditorState,
  YtdlpFormatPicker,
} from './ytdlp-format-picker'
import { YtdlpToolHeader } from './ytdlp-tool-header'

interface YtdlpDetectionUI {
  available: boolean
  binaryPath: string | null
  version: string | null
}

export function YtdlpToolsSection() {
  const { t } = useTranslation()
  const form = useFormContext<IntegrationFormValues>()
  const platform = useOptionalPlatformServices()
  const [formatEditor, setFormatEditor] = useState<FormatEditorState>({
    editing: false,
  })
  const [detection, setDetection] = useState<
    YtdlpDetectionUI | 'checking' | 'failed'
  >('checking')
  const detecting = detection === 'checking'
  const { dirtyFields, errors } = form.formState
  const pathDirty = dirtyFields.media?.ytdlpBinaryPath
  const advancedHasError = Boolean(
    errors.media?.ytdlpBinaryPath || errors.media?.ytdlpFormat
  )

  useEffect(() => {
    if (!detecting) return
    let active = true
    transport
      .invoke(Queries.GetYtdlpDetection)
      .then((value) => {
        if (!active) return
        const result = value as YtdlpDetectionUI | null
        setDetection(typeof result?.available === 'boolean' ? result : 'failed')
      })
      .catch(() => {
        if (active) setDetection('failed')
      })
    return () => {
      active = false
    }
  }, [detecting])

  // The shell probes the saved path. A draft must not inherit its status.
  const location =
    !pathDirty && typeof detection === 'object' ? detection : null
  const binaryPath = location?.available ? location.binaryPath : null
  const detectedPath =
    binaryPath && /[/\\]/.test(binaryPath) ? binaryPath : undefined
  const status = pathDirty
    ? 'pending'
    : typeof detection === 'string'
      ? detection
      : detection.available
        ? 'found'
        : 'missing'

  const refresh = useCallback(() => setDetection('checking'), [])

  return (
    <section
      aria-label="yt-dlp"
      data-testid="ytdlp-tools-section"
      className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-3 pb-2 text-card-foreground"
    >
      <YtdlpToolHeader
        version={location?.available ? location.version : null}
        statusLabel={
          status === 'found'
            ? t('settings.integration.media.ytdlp.description')
            : t(`settings.integration.media.detection.status.${status}`)
        }
        detecting={detecting}
        refreshDisabled={Boolean(pathDirty) || detecting}
        onRefresh={refresh}
      >
        <FormField
          control={form.control}
          name="media.ytdlpEnabled"
          render={({ field }) => (
            <FormItem className="ms-1 flex items-center border-s ps-3">
              <FormLabel className="sr-only">
                {t('settings.integration.media.ytdlp.title')}
              </FormLabel>
              <FormControl>
                <Switch
                  ref={field.ref}
                  checked={field.value}
                  onBlur={field.onBlur}
                  onCheckedChange={field.onChange}
                  title={t('settings.integration.media.ytdlp.description')}
                  data-testid="ytdlp-enabled-switch"
                />
              </FormControl>
              <FormDescription className="sr-only">
                {t('settings.integration.media.ytdlp.description')}
              </FormDescription>
            </FormItem>
          )}
        />
      </YtdlpToolHeader>

      <MediaAdvancedOptions hasError={advancedHasError}>
        <FormField
          control={form.control}
          name="media.ytdlpBinaryPath"
          render={({ field }) => (
            <SettingsFormRow className="grid min-w-0 gap-1.5">
              <FormLabel>
                {t('settings.integration.media.ytdlp.binaryPath')}
              </FormLabel>
              <div className="flex min-w-0 items-center gap-2">
                <FormControl>
                  <Input
                    {...field}
                    dir="ltr"
                    spellCheck={false}
                    data-testid="ytdlp-binary-path-input"
                    placeholder={t(
                      'settings.integration.media.ytdlp.binaryPathPlaceholder'
                    )}
                    className="h-8 font-mono text-xs md:text-xs"
                  />
                </FormControl>
                {platform?.pickFile && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={async () => {
                      try {
                        const selected = await platform.pickFile?.({
                          kind: 'open',
                          defaultPath: field.value || detectedPath,
                        })
                        if (selected) field.onChange(selected)
                      } catch {
                        platform.notify(
                          'error',
                          'directoryPicker.errors.unavailable'
                        )
                      }
                    }}
                  >
                    {t('settings.common.browse')}
                  </Button>
                )}
              </div>
              <FormDescription className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs">
                {pathDirty ? (
                  t('settings.integration.media.ytdlp.pendingPath')
                ) : detectedPath ? (
                  <>
                    <span>
                      {t('settings.integration.media.detection.activePath')}
                    </span>
                    <MiddleEllipsis text={detectedPath} />
                  </>
                ) : (
                  t('settings.integration.media.ytdlp.binaryPathDesc')
                )}
              </FormDescription>
            </SettingsFormRow>
          )}
        />
        <FormField
          control={form.control}
          name="media.ytdlpFormat"
          render={({ field }) => (
            <SettingsFormRow className="grid min-w-0 gap-1.5">
              <YtdlpFormatPicker
                field={field}
                editor={formatEditor}
                onEditorChange={setFormatEditor}
              />
            </SettingsFormRow>
          )}
        />
      </MediaAdvancedOptions>
    </section>
  )
}
