import { SettingsFormRow } from '@renderer/components/settings-kit/settings-form-row'
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
} from '@renderer/components/ui/form'
import { Switch } from '@renderer/components/ui/switch'
import { type ReactNode, useState } from 'react'
import { useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import type { IntegrationFormValues } from './integration-dialog'
import { MediaAdvancedOptions } from './media-advanced-options'
import {
  type FormatEditorState,
  YtdlpFormatPicker,
} from './ytdlp-format-picker'

export function YtdlpSettingsCard({
  header,
  children,
}: {
  header?: (enableSwitch: ReactNode) => ReactNode
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const form = useFormContext<IntegrationFormValues>()
  const enabled = form.watch('media.ytdlpEnabled')
  const prompt = form.watch('media.selectBeforeDownload')
  const [editor, setEditor] = useState<FormatEditorState>({ editing: false })
  const errors = form.formState.errors.media

  function toggle(
    name:
      | 'media.ytdlpEnabled'
      | 'media.autoDetectMediaLinks'
      | 'media.selectBeforeDownload'
      | 'media.autoDownloadAfterSelectionTimeout',
    label: string
  ) {
    return (
      <FormField
        control={form.control}
        name={name}
        render={({ field }) => (
          <FormItem className="flex items-center justify-between gap-3">
            <FormLabel className="leading-snug">{label}</FormLabel>
            <FormControl>
              <Switch
                ref={field.ref}
                checked={field.value}
                disabled={name === 'media.autoDetectMediaLinks' && !enabled}
                onBlur={field.onBlur}
                onCheckedChange={field.onChange}
              />
            </FormControl>
          </FormItem>
        )}
      />
    )
  }

  const enableSwitch = toggle(
    'media.ytdlpEnabled',
    t('settings.integration.media.ytdlp.title')
  )
  return (
    <section
      aria-label="yt-dlp"
      data-testid="ytdlp-tools-section"
      className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-3 pb-2 text-card-foreground"
    >
      {header ? (
        header(<div className="ms-1 border-s ps-3">{enableSwitch}</div>)
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h4 className="text-sm font-medium">
            <bdi dir="ltr">yt-dlp</bdi>
          </h4>
          {enableSwitch}
        </div>
      )}
      <div className="space-y-3 border-t pt-3">
        {toggle(
          'media.autoDetectMediaLinks',
          t('settings.integration.media.ytdlp.autoDetectMediaLinks')
        )}
        {toggle('media.selectBeforeDownload', t('mediaPicker.ask'))}
        {prompt && (
          <div className="ms-1 border-s ps-3">
            {toggle(
              'media.autoDownloadAfterSelectionTimeout',
              t('mediaPicker.timeout')
            )}
          </div>
        )}
        <FormField
          control={form.control}
          name="media.ytdlpFormat"
          render={({ field }) => (
            <SettingsFormRow className="grid min-w-0 gap-1.5">
              <YtdlpFormatPicker
                field={field}
                editor={editor}
                onEditorChange={setEditor}
              />
            </SettingsFormRow>
          )}
        />
      </div>
      {children && (
        <MediaAdvancedOptions hasError={!!errors?.ytdlpBinaryPath}>
          {children}
        </MediaAdvancedOptions>
      )}
    </section>
  )
}
