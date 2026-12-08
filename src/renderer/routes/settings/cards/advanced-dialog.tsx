import { RandomizeIcon } from '@renderer/components/icons'
import { SettingsDialogShell } from '@renderer/components/settings-kit/settings-dialog-shell'
import {
  SettingsNumberField,
  SettingsSwitchField,
} from '@renderer/components/settings-kit/settings-fields'
import { SettingsFormRow } from '@renderer/components/settings-kit/settings-form-row'
import { SettingsSelectTrigger } from '@renderer/components/settings-kit/settings-select-trigger'
import {
  useSettingsForm,
  useSettingsSubmit,
} from '@renderer/components/settings-kit/use-settings-form'
import { useSettingsLoad } from '@renderer/components/settings-kit/use-settings-load'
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
import { Label } from '@renderer/components/ui/label'
import { PasswordInput } from '@renderer/components/ui/password-input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectValue,
} from '@renderer/components/ui/select'
import { Separator } from '@renderer/components/ui/separator'
import { usePortableMode } from '@renderer/hooks/use-portable-mode'
import { pickDirty } from '@renderer/lib/form-utils'
import { saveSettings } from '@renderer/lib/settings-save'
import { LEGACY_MIGRATION_SETTINGS_ROUTE } from '@shared/lib/legacy-import-navigation'
import { DEFAULT_ENGINE_SETTINGS } from '@shared/schemas'
import type { EngineSettings } from '@shared/types/settings'
import { generateRpcSecret } from '@shared/utils/rpc-secret'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import type { SettingsCardDialogProps } from './card-types'
import { OperatorTokenSection } from './operator-token-section'
import { SettingsFileSection } from './settings-file-section'
import { advancedFormSchema } from './settings-form-schemas'

type HistoryRetentionMode = 'all' | 'limited' | 'session'

type AdvancedFields = Pick<
  EngineSettings,
  | 'sessionSaveInterval'
  | 'rpcPort'
  | 'rpcSecret'
  | 'sqlite3Persistence'
  | 'sqlite3DbPath'
  | 'sqlite3HistoryLimit'
>

const DEFAULTS: AdvancedFields = {
  sessionSaveInterval: DEFAULT_ENGINE_SETTINGS.sessionSaveInterval,
  rpcPort: DEFAULT_ENGINE_SETTINGS.rpcPort,
  rpcSecret: DEFAULT_ENGINE_SETTINGS.rpcSecret,
  sqlite3Persistence: DEFAULT_ENGINE_SETTINGS.sqlite3Persistence,
  sqlite3DbPath: DEFAULT_ENGINE_SETTINGS.sqlite3DbPath,
  sqlite3HistoryLimit: DEFAULT_ENGINE_SETTINGS.sqlite3HistoryLimit,
}

export function AdvancedDialog({
  open,
  onClose,
  labelKey,
}: SettingsCardDialogProps) {
  const { t } = useTranslation()
  const portable = usePortableMode()
  const navigate = useNavigate()
  const [historyModeOverride, setHistoryModeOverride] =
    useState<HistoryRetentionMode | null>(null)
  const historyModeRef = useRef<HistoryRetentionMode | null>(null)
  const lastHistoryCount = useRef(1000)
  const historyCountId = useId()
  const historyCountHintId = useId()
  const historyErrorId = useId()
  const form = useSettingsForm<AdvancedFields>(
    advancedFormSchema.refine(
      (values) =>
        historyModeRef.current !== 'limited' || values.sqlite3HistoryLimit > 0,
      {
        path: ['sqlite3HistoryLimit'],
        message: t('settings.advanced.persistence.historyCountPositive'),
      }
    ),
    DEFAULTS
  )
  const historyLimit = form.watch('sqlite3HistoryLimit')
  const historyMode =
    historyModeOverride ??
    (historyLimit === -1 ? 'all' : historyLimit === 0 ? 'session' : 'limited')
  const historyModeOptions = [
    { value: 'all', label: t('settings.advanced.persistence.historyKeepAll') },
    {
      value: 'limited',
      label: t('settings.advanced.persistence.historyKeepRecent'),
    },
    {
      value: 'session',
      label: t('settings.advanced.persistence.historySessionOnly'),
    },
  ] as const

  useEffect(() => {
    if (
      Number.isInteger(historyLimit) &&
      historyLimit > 0 &&
      historyLimit <= 1000000
    ) {
      lastHistoryCount.current = historyLimit
    }
  }, [historyLimit])

  const load = useSettingsLoad((all) => {
    if (!all?.engine) throw new Error('Missing settings baseline')
    historyModeRef.current = null
    setHistoryModeOverride(null)
    form.reset({
      sessionSaveInterval:
        all.engine.sessionSaveInterval ?? DEFAULTS.sessionSaveInterval,
      rpcPort: all.engine.rpcPort,
      rpcSecret: all.engine.rpcSecret,
      sqlite3Persistence: all.engine.sqlite3Persistence,
      sqlite3DbPath: all.engine.sqlite3DbPath,
      sqlite3HistoryLimit: all.engine.sqlite3HistoryLimit,
    })
  })

  const onSubmit = useSettingsSubmit(form, async (values) => {
    if (!load.ready) return
    const dirty = pickDirty(values, form.formState.dirtyFields)
    if (!dirty) {
      onClose()
      return
    }
    await saveSettings({ engine: dirty })
    onClose()
  })

  const persistenceOn = form.watch('sqlite3Persistence')

  return (
    <SettingsDialogShell
      open={open}
      onClose={onClose}
      title={t(labelKey)}
      description={t('settings.advanced.description')}
      form={form}
      load={load}
      onSubmit={onSubmit}
      afterForm={
        <>
          <Separator className="my-4" />
          <SettingsFileSection />
          {__MOTRIX_TARGET__ === 'web' && <OperatorTokenSection />}
          {__MOTRIX_TARGET__ === 'electron' && (
            <>
              <Separator className="my-4" />
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-1">
                  <h3 className="text-sm font-medium">
                    {t('legacyImport.settingsTitle')}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {t('legacyImport.settingsDescription')}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => navigate(LEGACY_MIGRATION_SETTINGS_ROUTE)}
                >
                  {t('legacyImport.settingsAction')}
                </Button>
              </div>
            </>
          )}
        </>
      }
    >
      <h3 className="text-sm font-semibold text-foreground">
        {t('settings.advanced.rpc.title')}
      </h3>

      <SettingsNumberField
        control={form.control}
        name="rpcPort"
        label={t('settings.advanced.rpc.port')}
        description={t('settings.advanced.rpc.portDesc')}
        min={1024}
        max={65535}
      />

      <FormField
        control={form.control}
        name="rpcSecret"
        render={({ field }) => (
          <FormItem className="space-y-2">
            <div className="space-y-1">
              <FormLabel>{t('settings.advanced.rpc.secret')}</FormLabel>
              <FormDescription className="text-xs">
                {t('settings.advanced.rpc.secretDesc')}
              </FormDescription>
            </div>
            <div className="flex gap-2">
              <FormControl>
                <PasswordInput
                  {...field}
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  showPasswordLabel={t('settings.common.showSecret')}
                  hidePasswordLabel={t('settings.common.hideSecret')}
                  className="flex-1"
                />
              </FormControl>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={t('settings.common.generate')}
                onClick={() => field.onChange(generateRpcSecret())}
              >
                <RandomizeIcon className="h-3 w-3" />
              </Button>
            </div>
            <FormMessage className="basis-full text-xs" />
          </FormItem>
        )}
      />

      <Separator className="my-4" />

      <h3 className="text-sm font-semibold text-foreground">
        {t('settings.advanced.persistence.title')}
      </h3>

      <SettingsSwitchField
        control={form.control}
        name="sqlite3Persistence"
        label={t('settings.advanced.persistence.enable')}
        description={t('settings.advanced.persistence.enableDesc')}
      />

      <FormField
        control={form.control}
        name="sqlite3DbPath"
        render={({ field }) => (
          <SettingsFormRow>
            <div className="space-y-1">
              <FormLabel>{t('settings.advanced.persistence.dbPath')}</FormLabel>
              <FormDescription className="text-xs">
                {t(
                  portable
                    ? 'settings.portable.enginePathDescription'
                    : 'settings.advanced.persistence.dbPathDesc'
                )}
              </FormDescription>
            </div>
            <FormControl>
              <Input
                {...field}
                className="w-56 h-8"
                placeholder={t(
                  'settings.advanced.persistence.dbPathPlaceholder'
                )}
                disabled={
                  portable ||
                  (!persistenceOn && !form.formState.errors.sqlite3DbPath)
                }
                value={field.value}
                onChange={field.onChange}
              />
            </FormControl>
          </SettingsFormRow>
        )}
      />

      <FormField
        control={form.control}
        name="sqlite3HistoryLimit"
        render={({ field, fieldState }) => {
          const disabled = !persistenceOn && !fieldState.error
          return (
            <FormItem className="space-y-3">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <FormLabel>
                    {t('settings.advanced.persistence.historyLimit')}
                  </FormLabel>
                  <FormDescription className="text-xs">
                    {t('settings.advanced.persistence.historyLimitDesc')}
                  </FormDescription>
                </div>
                <Select
                  items={historyModeOptions}
                  value={historyMode}
                  disabled={disabled}
                  onValueChange={(next: HistoryRetentionMode | null) => {
                    if (!next) return
                    historyModeRef.current = next
                    setHistoryModeOverride(next)
                    form.setValue(
                      'sqlite3HistoryLimit',
                      next === 'all'
                        ? -1
                        : next === 'session'
                          ? 0
                          : lastHistoryCount.current,
                      { shouldDirty: true, shouldValidate: true }
                    )
                  }}
                >
                  <FormControl>
                    <SettingsSelectTrigger
                      ref={historyMode === 'limited' ? undefined : field.ref}
                      onBlur={field.onBlur}
                      className="shrink-0"
                    >
                      <SelectValue />
                    </SettingsSelectTrigger>
                  </FormControl>
                  <SelectContent position="popper" align="end">
                    <SelectGroup>
                      {historyModeOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              {historyMode === 'limited' && (
                <div className="flex items-start justify-between gap-4 border-s border-border/60 ps-4">
                  <div className="space-y-1">
                    <Label htmlFor={historyCountId}>
                      {t('settings.advanced.persistence.historyCount')}
                    </Label>
                    <p
                      id={historyCountHintId}
                      className="text-xs text-muted-foreground"
                    >
                      {t('settings.advanced.persistence.historyCountHint')}
                    </p>
                  </div>
                  <Input
                    id={historyCountId}
                    ref={field.ref}
                    name={field.name}
                    type="number"
                    min={1}
                    max={1000000}
                    step={1}
                    className="w-30 h-8 shrink-0"
                    disabled={disabled}
                    aria-invalid={Boolean(fieldState.error)}
                    aria-describedby={`${historyCountHintId}${fieldState.error ? ` ${historyErrorId}` : ''}`}
                    value={Number.isFinite(field.value) ? field.value : ''}
                    onBlur={field.onBlur}
                    onChange={(event) => {
                      historyModeRef.current = 'limited'
                      setHistoryModeOverride('limited')
                      field.onChange(event.target.valueAsNumber)
                    }}
                  />
                </div>
              )}
              {fieldState.error && (
                <div id={historyErrorId}>
                  <FormMessage className="text-xs" />
                </div>
              )}
            </FormItem>
          )
        }}
      />

      <SettingsNumberField
        control={form.control}
        name="sessionSaveInterval"
        label={t('settings.downloads.disk.sessionSaveInterval')}
        description={t('settings.downloads.disk.sessionSaveIntervalDesc')}
        min={10}
        max={3600}
      />
    </SettingsDialogShell>
  )
}
