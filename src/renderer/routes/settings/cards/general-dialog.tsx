import { ArrowUpRightIcon } from '@renderer/components/icons'
import { SettingsDialogShell } from '@renderer/components/settings-kit/settings-dialog-shell'
import {
  SettingsSelectField,
  SettingsSwitchField,
} from '@renderer/components/settings-kit/settings-fields'
import { SettingsFormRow } from '@renderer/components/settings-kit/settings-form-row'
import { SettingsSelectTrigger } from '@renderer/components/settings-kit/settings-select-trigger'
import {
  useSettingsForm,
  useSettingsSubmit,
} from '@renderer/components/settings-kit/use-settings-form'
import { FormControl, FormField, FormLabel } from '@renderer/components/ui/form'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectValue,
} from '@renderer/components/ui/select'
import { Separator } from '@renderer/components/ui/separator'
import { DirectoryPreferencesStatus } from '@renderer/features/directory-preferences/directory-preferences-section'
import { useDirectoryPreferencesDraft } from '@renderer/features/directory-preferences/use-directory-preferences-draft'
import { usePortableMode } from '@renderer/hooks/use-portable-mode'
import { pickDirty } from '@renderer/lib/form-utils'
import { transport } from '@renderer/lib/transport'
import { RunMode } from '@shared/constants'
import { getLinuxAutostartUrl } from '@shared/external-urls'
import { DEFAULT_APP_SETTINGS } from '@shared/schemas'
import { GeneralSettingsAppSchema } from '@shared/schemas/general-settings'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { SettingsCardDialogProps } from './card-types'
import { generalFormSchema } from './settings-form-schemas'

const POPPER_END = { position: 'popper', align: 'end' } as const

export function GeneralDialog({
  open,
  onClose,
  labelKey,
}: SettingsCardDialogProps) {
  const { t, i18n } = useTranslation()
  const portable = usePortableMode()
  const isWeb = transport.platform === 'web'
  const isMac = transport.platform === 'darwin'
  const isLinux = transport.platform === 'linux'
  const form = useSettingsForm(
    generalFormSchema,
    generalFormSchema.parse(DEFAULT_APP_SETTINGS)
  )
  const baseline = useRef(GeneralSettingsAppSchema.parse(DEFAULT_APP_SETTINGS))
  const directories = useDirectoryPreferencesDraft({
    getAppDraft: () => ({
      values: { ...baseline.current, ...form.getValues() },
      dirty: pickDirty(form.getValues(), form.formState.dirtyFields) ?? {},
    }),
    onAppRebase: (authority, intent) => {
      baseline.current = authority
      form.reset(
        generalFormSchema.parse({
          ...authority,
          runMode:
            !isWeb && !isMac && authority.runMode === RunMode.HideTray
              ? RunMode.Standard
              : authority.runMode,
        })
      )
      const edits = generalFormSchema.partial().parse(intent)
      for (const [key, value] of Object.entries(edits))
        form.setValue(key as keyof typeof edits, value as never, {
          shouldDirty: true,
        })
    },
  })
  const busy = form.formState.isSubmitting || directories.saving
  const disabled = !directories.ready || directories.loading || busy
  const onSubmit = useSettingsSubmit(form, async () => {
    if (!directories.ready || directories.loading) return
    if (await directories.save()) onClose()
  })

  const boolRow = (
    name:
      | 'launchAtStartup'
      | 'showMainWindowAtLogin'
      | 'lightweightMode'
      | 'warnBeforeQuit'
      | 'notifyInAppOnComplete'
      | 'notifyInAppOnError',
    description?: string,
    dependsOn = true
  ) => (
    <SettingsSwitchField
      control={form.control}
      name={name}
      label={t(`settings.general.${name}`)}
      description={description ? t(description) : undefined}
      disabled={disabled || !dependsOn}
    />
  )

  const notificationRow = (
    system: 'notifyOnComplete' | 'notifyOnError',
    inside: 'notifyInAppOnComplete' | 'notifyInAppOnError',
    label: string
  ) => {
    const os = form.watch(system)
    const app = form.watch(inside)
    const value = os ? (app ? 'both' : 'system') : app ? 'app' : 'none'
    const options = [
      { value: 'none', label: t('settings.general.notificationOff') },
      { value: 'system', label: t('settings.general.notificationSystem') },
      { value: 'app', label: t('settings.general.notificationInApp') },
      { value: 'both', label: t('settings.general.notificationBoth') },
    ]
    return (
      <FormField
        control={form.control}
        name={system}
        render={() => (
          <SettingsFormRow>
            <FormLabel>{t(label)}</FormLabel>
            <FormControl>
              <Select
                items={options}
                value={value}
                disabled={disabled}
                onValueChange={(v) => {
                  if (!v) return
                  form.setValue(system, v === 'system' || v === 'both', {
                    shouldDirty: true,
                  })
                  form.setValue(inside, v === 'app' || v === 'both', {
                    shouldDirty: true,
                  })
                }}
              >
                <SettingsSelectTrigger>
                  <SelectValue />
                </SettingsSelectTrigger>
                <SelectContent {...POPPER_END}>
                  <SelectGroup>
                    {options.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </FormControl>
          </SettingsFormRow>
        )}
      />
    )
  }

  const runModeOptions = isMac
    ? [
        {
          value: RunMode.Standard,
          label: t('settings.general.runModeStandard'),
        },
        { value: RunMode.TrayOnly, label: t('settings.general.runModeTray') },
        {
          value: RunMode.HideTray,
          label: t('settings.general.runModeHideTray'),
        },
      ]
    : [
        {
          value: RunMode.Standard,
          label: t('settings.appearance.runModeStandardDesktop'),
        },
        {
          value: RunMode.TrayOnly,
          label: t('settings.appearance.runModeTrayDesktop'),
        },
      ]
  const badgeOptions = ['count', 'dot', 'hidden'].map((value) => ({
    value,
    label: t(
      `settings.general.notificationBadge${value[0].toUpperCase()}${value.slice(1)}`
    ),
  }))

  return (
    <SettingsDialogShell
      open={open}
      onClose={onClose}
      title={t(labelKey)}
      description={t(
        isWeb
          ? 'settings.general.inAppNotificationsDesc'
          : 'settings.general.description'
      )}
      form={form}
      onSubmit={onSubmit}
      busy={busy}
      disabled={disabled}
      beforeForm={
        <DirectoryPreferencesStatus
          loading={directories.loading}
          error={directories.error}
          disabled={busy}
          onRetry={() => void directories.refresh()}
        />
      }
    >
      {!isWeb && (
        <>
          <h3 className="text-sm font-semibold">
            {t('settings.general.startupAndQuitting')}
          </h3>
          {isLinux ? (
            <div className="space-y-1">
              <p className="text-sm font-medium">
                {t('settings.general.launchAtStartup')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('settings.general.linuxAutostartDesc')}
              </p>
              <a
                href={getLinuxAutostartUrl(
                  i18n.resolvedLanguage ?? i18n.language
                )}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-0.5 rounded-sm py-0.5 text-xs text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('settings.general.linuxAutostartGuide')}
                <ArrowUpRightIcon aria-hidden="true" className="size-3" />
              </a>
            </div>
          ) : (
            <>
              {boolRow(
                'launchAtStartup',
                portable
                  ? 'settings.portable.integrationUnavailable'
                  : undefined,
                !portable
              )}
              {boolRow(
                'showMainWindowAtLogin',
                undefined,
                !portable && form.watch('launchAtStartup')
              )}
            </>
          )}
          <SettingsSelectField
            control={form.control}
            name="runMode"
            label={t(
              isMac
                ? 'settings.general.runMode'
                : 'settings.appearance.runModeLaunch'
            )}
            description={
              isLinux ? t('settings.appearance.runModeLinuxDesc') : undefined
            }
            items={runModeOptions}
            disabled={disabled}
            triggerClassName="min-w-48"
            contentProps={POPPER_END}
          />
          {boolRow('lightweightMode', 'settings.general.lightweightModeDesc')}
          {boolRow('warnBeforeQuit', 'settings.general.warnBeforeQuitDesc')}
          <Separator className="my-4" />
        </>
      )}
      <h3 className="text-sm font-semibold">
        {t('settings.general.notifications')}
      </h3>
      {!isWeb && (
        <p className="text-xs text-muted-foreground">
          {t('settings.general.notificationsDesc')}
        </p>
      )}
      {isWeb
        ? boolRow('notifyInAppOnComplete')
        : notificationRow(
            'notifyOnComplete',
            'notifyInAppOnComplete',
            'settings.general.downloadCompleted'
          )}
      {isWeb
        ? boolRow('notifyInAppOnError')
        : notificationRow(
            'notifyOnError',
            'notifyInAppOnError',
            'settings.general.downloadFailed'
          )}
      <SettingsSelectField
        control={form.control}
        name="notificationBadgeStyle"
        label={t('settings.general.notificationBadgeStyle')}
        description={t('settings.general.notificationBadgeDesc')}
        items={badgeOptions}
        disabled={disabled}
        contentProps={POPPER_END}
      />
    </SettingsDialogShell>
  )
}
