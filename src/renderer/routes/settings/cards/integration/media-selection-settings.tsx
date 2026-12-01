import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
} from '@renderer/components/ui/form'
import { Switch } from '@renderer/components/ui/switch'
import { useState } from 'react'
import { useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import type { IntegrationFormValues } from './integration-dialog'
import {
  type FormatEditorState,
  YtdlpFormatPicker,
} from './ytdlp-format-picker'

export function MediaSelectionSettings({ server }: { server: boolean }) {
  const { t } = useTranslation()
  const form = useFormContext<IntegrationFormValues>()
  const enabled = form.watch('media.ytdlpEnabled')
  const prompt = form.watch('media.selectBeforeDownload')
  const [editor, setEditor] = useState<FormatEditorState>({ editing: false })
  function toggle(
    name:
      | 'media.ytdlpEnabled'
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
            <FormLabel>{label}</FormLabel>
            <FormControl>
              <Switch checked={field.value} onCheckedChange={field.onChange} />
            </FormControl>
          </FormItem>
        )}
      />
    )
  }
  if (!server && !enabled) return null
  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3">
      {server &&
        toggle(
          'media.ytdlpEnabled',
          t('settings.integration.media.ytdlp.title')
        )}
      {server && enabled && (
        <FormField
          control={form.control}
          name="media.ytdlpFormat"
          render={({ field }) => (
            <FormItem>
              <YtdlpFormatPicker
                field={field}
                editor={editor}
                onEditorChange={setEditor}
              />
            </FormItem>
          )}
        />
      )}
      {enabled && toggle('media.selectBeforeDownload', t('mediaPicker.ask'))}
      {enabled &&
        prompt &&
        toggle(
          'media.autoDownloadAfterSelectionTimeout',
          t('mediaPicker.timeout')
        )}
    </div>
  )
}
