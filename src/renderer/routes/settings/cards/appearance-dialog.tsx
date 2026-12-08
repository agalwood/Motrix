import { SettingsDialogShell } from '@renderer/components/settings-kit/settings-dialog-shell'
import {
  SettingsSelectField,
  SettingsSwitchField,
} from '@renderer/components/settings-kit/settings-fields'
import { SettingsFormRow } from '@renderer/components/settings-kit/settings-form-row'
import {
  useSettingsForm,
  useSettingsSubmit,
} from '@renderer/components/settings-kit/use-settings-form'
import { useSettingsLoad } from '@renderer/components/settings-kit/use-settings-load'
import { FormControl, FormField, FormLabel } from '@renderer/components/ui/form'
import { Separator } from '@renderer/components/ui/separator'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import { pickDirty } from '@renderer/lib/form-utils'
import { saveSettings } from '@renderer/lib/settings-save'
import { useSidebarColorState } from '@renderer/lib/sidebar-color'
import { transport } from '@renderer/lib/transport'
import { SUPPORTED_LOCALES } from '@shared/constants/locales'
import { DEFAULT_APP_SETTINGS } from '@shared/schemas'
import { resolveByteUnitSystem } from '@shared/schemas/byte-unit-system'
import type { MotrixAppSettings } from '@shared/types/settings'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import type { SettingsCardDialogProps } from './card-types'
import { appearanceFormSchema } from './settings-form-schemas'
import { SidebarColorPicker } from './sidebar-color-picker'

type AppearanceFields = Pick<
  MotrixAppSettings,
  | 'theme'
  | 'sidebarColor'
  | 'reduceMotion'
  | 'hardwareAcceleration'
  | 'language'
  | 'byteUnitSystem'
  | 'traySpeedometer'
  | 'showDownloadProgress'
  | 'keepStatsBarVisible'
  | 'trayIconColor'
  | 'liquidGlassEffect'
>

const DEFAULTS: AppearanceFields = {
  theme: DEFAULT_APP_SETTINGS.theme,
  sidebarColor: DEFAULT_APP_SETTINGS.sidebarColor,
  reduceMotion: DEFAULT_APP_SETTINGS.reduceMotion,
  hardwareAcceleration: DEFAULT_APP_SETTINGS.hardwareAcceleration,
  language: DEFAULT_APP_SETTINGS.language,
  byteUnitSystem: DEFAULT_APP_SETTINGS.byteUnitSystem,
  traySpeedometer: DEFAULT_APP_SETTINGS.traySpeedometer,
  showDownloadProgress: DEFAULT_APP_SETTINGS.showDownloadProgress,
  keepStatsBarVisible: DEFAULT_APP_SETTINGS.keepStatsBarVisible,
  trayIconColor: DEFAULT_APP_SETTINGS.trayIconColor,
  liquidGlassEffect: DEFAULT_APP_SETTINGS.liquidGlassEffect,
}

const LANGUAGE_OPTIONS = SUPPORTED_LOCALES.map(({ code, nativeName }) => ({
  value: code,
  label: nativeName,
})) satisfies Array<{
  value: AppearanceFields['language']
  label: string
}>

export function AppearanceDialog({
  open,
  onClose,
  labelKey,
}: SettingsCardDialogProps) {
  const { t } = useTranslation()
  const languageOptions = [
    {
      value: 'system' as const,
      label: t('settings.appearance.followSystem'),
    },
    ...LANGUAGE_OPTIONS,
  ]
  const form = useSettingsForm<AppearanceFields>(appearanceFormSchema, DEFAULTS)

  const load = useSettingsLoad((all) => {
    if (!all?.app) throw new Error('Missing settings baseline')
    form.reset({
      theme: all.app.theme,
      sidebarColor: all.app.sidebarColor ?? DEFAULTS.sidebarColor,
      reduceMotion: all.app.reduceMotion ?? DEFAULTS.reduceMotion,
      hardwareAcceleration:
        all.app.hardwareAcceleration ?? DEFAULTS.hardwareAcceleration,
      language: all.app.language,
      byteUnitSystem: all.app.byteUnitSystem ?? DEFAULTS.byteUnitSystem,
      traySpeedometer: all.app.traySpeedometer,
      showDownloadProgress:
        all.app.showDownloadProgress ?? DEFAULTS.showDownloadProgress,
      keepStatsBarVisible:
        all.app.keepStatsBarVisible ?? DEFAULTS.keepStatsBarVisible,
      trayIconColor: all.app.trayIconColor ?? DEFAULTS.trayIconColor,
      liquidGlassEffect: all.app.liquidGlassEffect,
    })
  })

  const sidebarColor = form.watch('sidebarColor')
  const colorIsDirty = !!form.formState.dirtyFields.sidebarColor
  useEffect(() => {
    useSidebarColorState.setState({
      preview: open && colorIsDirty ? sidebarColor : null,
    })
    return () => useSidebarColorState.setState({ preview: null })
  }, [open, colorIsDirty, sidebarColor])

  const onSubmit = useSettingsSubmit(form, async (values) => {
    if (!load.ready) return
    const dirty = pickDirty(values, form.formState.dirtyFields)
    if (!dirty) {
      onClose()
      return
    }
    await saveSettings({ app: dirty })
    if (dirty.sidebarColor !== undefined) {
      useSidebarColorState.setState((state) => ({
        saved: dirty.sidebarColor,
        revision: state.revision + 1,
      }))
    }
    onClose()
  })

  const { formatByteUnit } = useByteFormat()
  const systemUnits = resolveByteUnitSystem(
    'system',
    transport.platform === 'web' ? navigator.platform : transport.platform
  )
  const byteUnitOptions = [
    {
      value: 'system' as const,
      label: t('settings.appearance.byteUnitSystemDefault', {
        units: (systemUnits === 'binary'
          ? [formatByteUnit('MiB'), formatByteUnit('GiB')]
          : [formatByteUnit('MB'), formatByteUnit('GB')]
        ).join(', '),
      }),
    },
    {
      value: 'decimal' as const,
      label: t('settings.appearance.byteUnitDecimal', {
        megabyte: formatByteUnit('MB'),
        gigabyte: formatByteUnit('GB'),
      }),
    },
    {
      value: 'binary' as const,
      label: t('settings.appearance.byteUnitBinary', {
        megabyte: formatByteUnit('MiB'),
        gigabyte: formatByteUnit('GiB'),
      }),
    },
  ]
  const themeOptions = [
    { value: 'system' as const, label: t('settings.appearance.themeAuto') },
    { value: 'light' as const, label: t('settings.appearance.themeLight') },
    { value: 'dark' as const, label: t('settings.appearance.themeDark') },
  ]
  const trayIconColorOptions = [
    {
      value: 'auto' as const,
      label: t('settings.appearance.trayIconColorAuto'),
    },
    {
      value: 'light' as const,
      label: t('settings.appearance.trayIconColorLight'),
    },
    {
      value: 'dark' as const,
      label: t('settings.appearance.trayIconColorDark'),
    },
  ]

  const isMac = transport.platform === 'darwin'
  const isWindows = transport.platform === 'win32'
  const isLinux = transport.platform === 'linux'

  return (
    <SettingsDialogShell
      open={open}
      onClose={onClose}
      title={t(labelKey)}
      description={t('settings.appearance.description')}
      form={form}
      load={load}
      onSubmit={onSubmit}
    >
      <h3 className="text-sm font-semibold">
        {t('settings.appearance.themeAndEffects')}
      </h3>
      <SettingsSelectField
        control={form.control}
        name="theme"
        label={t('settings.appearance.theme')}
        items={themeOptions}
      />
      <FormField
        control={form.control}
        name="sidebarColor"
        render={({ field }) => (
          <SettingsFormRow className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <FormLabel className="sm:pt-2">
              {t('settings.appearance.sidebarColor')}
            </FormLabel>
            <FormControl>
              <SidebarColorPicker
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                disabled={!load.ready || form.formState.isSubmitting}
              />
            </FormControl>
          </SettingsFormRow>
        )}
      />
      <SettingsSwitchField
        control={form.control}
        name="reduceMotion"
        label={t('settings.appearance.reduceMotion')}
        description={t('settings.appearance.reduceMotionDesc')}
      />
      {isMac && (
        <SettingsSwitchField
          control={form.control}
          name="liquidGlassEffect"
          label={t('settings.appearance.liquidGlassEffect')}
          description={`${t('settings.appearance.liquidGlassEffectDesc')} ${t('settings.appearance.liquidGlassEffectMacDesc')}`}
        />
      )}
      {transport.platform !== 'web' && (
        <SettingsSwitchField
          control={form.control}
          name="hardwareAcceleration"
          label={t('settings.appearance.hardwareAcceleration')}
          description={t('settings.appearance.hardwareAccelerationDesc')}
        />
      )}
      <Separator className="my-4" />
      <h3 className="text-sm font-semibold">
        {t('settings.appearance.languageAndDisplay')}
      </h3>
      <SettingsSelectField
        control={form.control}
        name="language"
        label={t('settings.appearance.language')}
        items={languageOptions}
      />
      <SettingsSelectField
        control={form.control}
        name="byteUnitSystem"
        label={t('settings.appearance.byteUnitSystem')}
        description={t('settings.appearance.byteUnitSystemDesc')}
        items={byteUnitOptions}
      />
      <SettingsSwitchField
        control={form.control}
        name="keepStatsBarVisible"
        label={t('settings.appearance.keepStatsBarVisible')}
        description={t('settings.appearance.keepStatsBarVisibleDesc')}
      />
      {(isMac || isWindows || isLinux) && (
        <>
          <Separator className="my-4" />
          <h3 className="text-sm font-semibold">
            {t(
              isMac
                ? 'settings.appearance.dockAndMenuBar'
                : isWindows
                  ? 'settings.appearance.taskbar'
                  : 'settings.appearance.menuBar'
            )}
          </h3>
        </>
      )}
      {isLinux && (
        <SettingsSelectField
          control={form.control}
          name="trayIconColor"
          label={t('settings.appearance.trayIconColor')}
          description={t('settings.appearance.trayIconColorDesc')}
          items={trayIconColorOptions}
        />
      )}
      {(isMac || isWindows) && (
        <SettingsSwitchField
          control={form.control}
          name="showDownloadProgress"
          label={t(
            isMac
              ? 'settings.appearance.dockProgress'
              : 'settings.appearance.taskbarProgress'
          )}
          description={t(
            isMac
              ? 'settings.appearance.dockProgressDesc'
              : 'settings.appearance.taskbarProgressDesc'
          )}
        />
      )}
      {isMac && (
        <SettingsSwitchField
          control={form.control}
          name="traySpeedometer"
          label={t('settings.appearance.traySpeedometer')}
          description={t('settings.appearance.traySpeedometerDesc')}
        />
      )}
    </SettingsDialogShell>
  )
}
