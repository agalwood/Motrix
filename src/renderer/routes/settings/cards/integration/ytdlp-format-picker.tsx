import { SettingsSelectTrigger } from '@renderer/components/settings-kit/settings-select-trigger'
import {
  FormControl,
  FormDescription,
  FormLabel,
  useFormField,
} from '@renderer/components/ui/form'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectValue,
} from '@renderer/components/ui/select'
import { Fragment } from 'react'
import { type ControllerRenderProps, useController } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import type { IntegrationFormValues } from './integration-dialog'

const choices = [
  { value: 'auto', format: '' },
  { value: 'max2160', height: 2160 },
  { value: 'max1080', height: 1080 },
  { value: 'max720', height: 720 },
  { value: 'single', format: "b[protocol~='^https?$']" },
  { value: 'audio', format: "ba[protocol~='^https?$']" },
  { value: 'custom' },
] as const
type Choice = (typeof choices)[number]

/** Kept by the section so collapsing Advanced options preserves the current edit. */
export interface FormatEditorState {
  editing: boolean
  previousCustom?: string
}

export function YtdlpFormatPicker({
  field,
  editor,
  onEditorChange,
}: {
  field: ControllerRenderProps<IntegrationFormValues, 'media.ytdlpFormat'>
  editor: FormatEditorState
  onEditorChange: (state: FormatEditorState) => void
}) {
  const { t } = useTranslation()
  const { formDescriptionId, formMessageId, error } = useFormField()
  const { field: maxHeight } = useController<
    IntegrationFormValues,
    'media.ytdlpMaxHeight'
  >({
    name: 'media.ytdlpMaxHeight',
  })
  const heightPreset = choices.find(
    (item) => 'height' in item && item.height === maxHeight.value
  )
  const formatPreset = choices.find(
    (item) => 'format' in item && item.format === field.value
  )
  const selected =
    heightPreset?.value ??
    (editor.editing ? 'custom' : (formatPreset?.value ?? 'custom'))
  const items = choices.map(({ value }) => ({
    value,
    label: t(`settings.integration.media.ytdlp.formatPresets.${value}`),
  }))

  function choose(value: Choice['value'] | null) {
    const next = choices.find((item) => item.value === value)
    if (!next || next.value === selected) return
    const previousCustom =
      selected === 'custom' || (heightPreset && !formatPreset)
        ? field.value
        : editor.previousCustom
    onEditorChange({ editing: next.value === 'custom', previousCustom })
    if ('height' in next) {
      // Keep the saved selector available when the user returns to Custom.
      maxHeight.onChange(next.height)
      return
    }
    if (maxHeight.value !== null) maxHeight.onChange(null)
    field.onChange(
      next.value === 'custom' ? (previousCustom ?? field.value) : next.format
    )
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <FormLabel>{t('settings.integration.media.ytdlp.format')}</FormLabel>
        <Select items={items} value={selected} onValueChange={choose}>
          <FormControl>
            <SettingsSelectTrigger
              ref={selected === 'custom' ? undefined : field.ref}
              data-testid="ytdlp-format-preset"
              onBlur={field.onBlur}
              className="max-w-full sm:max-w-64"
            >
              <SelectValue />
            </SettingsSelectTrigger>
          </FormControl>
          <SelectContent>
            {items.map(({ label, value }) => (
              <Fragment key={value}>
                {value === 'custom' && <SelectSeparator />}
                <SelectItem value={value}>{label}</SelectItem>
              </Fragment>
            ))}
          </SelectContent>
        </Select>
      </div>
      {selected === 'custom' && (
        <Input
          {...field}
          dir="ltr"
          spellCheck={false}
          aria-label={t('settings.integration.media.ytdlp.customFormat')}
          aria-describedby={
            error ? `${formDescriptionId} ${formMessageId}` : formDescriptionId
          }
          aria-invalid={Boolean(error)}
          data-testid="ytdlp-format-input"
          placeholder="bv*+ba/b"
          className="h-8 font-mono text-xs md:text-xs"
          onChange={(event) => {
            if (!editor.editing) onEditorChange({ ...editor, editing: true })
            field.onChange(event)
          }}
        />
      )}
      <FormDescription className="text-xs">
        {heightPreset
          ? t('settings.integration.media.ytdlp.formatHints.maxHeight', {
              height: maxHeight.value,
            })
          : t(`settings.integration.media.ytdlp.formatHints.${selected}`)}
      </FormDescription>
    </>
  )
}
