import { zodResolver } from '@hookform/resolvers/zod'
import { DirectoryPicker } from '@renderer/components/desktop-kit/directory-picker'
import { SettingsDialogShell } from '@renderer/components/settings-kit/settings-dialog-shell'
import {
  SettingsSelectField,
  SettingsSwitchField,
} from '@renderer/components/settings-kit/settings-fields'
import { useSettingsSubmit } from '@renderer/components/settings-kit/use-settings-form'
import {
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField,
} from '@renderer/components/ui/form'
import { Separator } from '@renderer/components/ui/separator'
import {
  DirectoryPreferencesSection,
  DirectoryPreferencesStatus,
} from '@renderer/features/directory-preferences/directory-preferences-section'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import { downloadsOpeningViewSchema } from '@shared/schemas/app-settings'
import { createDefaultSpeedLimitSettings } from '@shared/schemas/speed-limit'
import type { ComponentProps } from 'react'
import { useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import type { SettingsCardDialogProps } from './card-types'
import {
  DOWNLOADS_DEFAULTS,
  type DownloadsFields,
  downloadsFormSchema,
  downloadsValidationError,
} from './downloads-form'
import { EngineTuningSection, UserAgentSection } from './engine-tuning-section'
import { PerformanceSection } from './performance-section'
import { SpeedLimitSection } from './speed-limit-section'
import { useDownloadsSettingsDraft } from './use-downloads-settings-draft'

export function DownloadsDialog({
  open,
  onClose,
  labelKey,
}: SettingsCardDialogProps) {
  const { t } = useTranslation()
  const { unitSystem } = useByteFormat()
  const form = useForm<DownloadsFields>({
    defaultValues: {
      ...DOWNLOADS_DEFAULTS,
      speedLimit: createDefaultSpeedLimitSettings(unitSystem),
    },
    resolver: zodResolver(downloadsFormSchema, {
      error: downloadsValidationError(t, unitSystem === 'binary' ? 1024 : 1000),
    }),
    mode: 'onBlur',
  })

  const openingViews = downloadsOpeningViewSchema.options.map((value) => ({
    value,
    label:
      value === 'remember'
        ? t('settings.downloads.rememberLastSelection')
        : t(`panel.downloads.tab.${value}`),
  }))
  const directories = useDownloadsSettingsDraft(form)
  const contentRef = useRef<HTMLDivElement>(null)
  const [defaultPicking, setDefaultPicking] = useState(false)
  const [favoritePicking, setFavoritePicking] = useState(false)
  const busy = directories.saving || defaultPicking || favoritePicking
  const disabled = busy || directories.loading || !directories.ready
  const onSubmit = useSettingsSubmit(form, async () => {
    if (disabled) return
    contentRef.current?.focus({ preventScroll: true })
    if (await directories.save()) onClose()
  })

  return (
    <SettingsDialogShell
      open={open}
      onClose={onClose}
      title={t(labelKey)}
      description={t('settings.downloads.description')}
      form={form}
      onSubmit={onSubmit}
      busy={busy}
      disabled={disabled}
      viewportRef={contentRef}
      beforeForm={
        <DirectoryPreferencesStatus
          loading={directories.loading}
          error={directories.error}
          disabled={busy}
          onRetry={() => void directories.refresh()}
        />
      }
    >
      <SettingsSelectField
        control={form.control}
        name="app.downloadsOpeningView"
        label={t('settings.downloads.openingView')}
        items={openingViews}
        disabled={disabled}
      />
      <Separator className="my-4" />
      <h3 className="text-sm font-semibold">
        {t('settings.downloads.saveFolders')}
      </h3>
      <FormField
        control={form.control}
        name="app.defaultSaveDir"
        render={({ field }) => (
          <FormItem className="space-y-2">
            <FormLabel>
              {t('settings.downloads.defaultDownloadFolder')}
            </FormLabel>
            <SettingsDirectoryPicker
              disabled={disabled}
              recordRecent={false}
              allowFavoriteEditing={false}
              onPickingChange={setDefaultPicking}
              inputProps={{
                ref: field.ref,
                onBlur: field.onBlur,
              }}
            />
            <FormMessage className="text-xs" />
          </FormItem>
        )}
      />
      <p className="text-xs text-muted-foreground">
        {t('directoryPreferences.description')}
      </p>
      <DirectoryPreferencesSection
        preferences={directories.preferences}
        onChange={directories.setPreferences}
        disabled={disabled}
        onPickingChange={setFavoritePicking}
      />
      <Separator className="my-4" />
      <h3 className="text-sm font-semibold">
        {t('settings.downloads.newTasks')}
      </h3>
      <SettingsSwitchField
        control={form.control}
        name="app.autofillClipboardLinks"
        label={t('settings.downloads.autofillFromClipboard')}
        description={t('settings.downloads.fillInLinksWhenOpeningNewTask')}
        disabled={disabled}
      />
      <UserAgentSection form={form} />
      <Separator className="my-4" />
      <PerformanceSection form={form} />
      <Separator className="my-4" />
      <SpeedLimitSection form={form} />
      <Separator className="my-4" />
      <EngineTuningSection form={form} />
    </SettingsDialogShell>
  )
}

function SettingsDirectoryPicker({
  inputProps,
  ...props
}: Omit<ComponentProps<typeof DirectoryPicker>, 'name'>) {
  const { formItemId, formMessageId, formDescriptionId, error } = useFormField()
  return (
    <DirectoryPicker
      {...props}
      name="app.defaultSaveDir"
      inputProps={{
        ...inputProps,
        id: formItemId,
        'aria-invalid': Boolean(error),
        'aria-describedby': `${formDescriptionId} ${formMessageId}`,
      }}
    />
  )
}
