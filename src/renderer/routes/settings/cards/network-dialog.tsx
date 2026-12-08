import { EndpointList } from '@renderer/components/settings-kit/endpoint-list'
import { SettingsDialogShell } from '@renderer/components/settings-kit/settings-dialog-shell'
import {
  SettingsNumberField,
  SettingsSelectField,
  SettingsSwitchField,
} from '@renderer/components/settings-kit/settings-fields'
import {
  useSettingsForm,
  useSettingsSubmit,
} from '@renderer/components/settings-kit/use-settings-form'
import { useSettingsLoad } from '@renderer/components/settings-kit/use-settings-load'
import {
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@renderer/components/ui/form'
import { Separator } from '@renderer/components/ui/separator'
import { pickDirty } from '@renderer/lib/form-utils'
import { saveSettings } from '@renderer/lib/settings-save'
import { transport } from '@renderer/lib/transport'
import {
  DEFAULT_ENGINE_SETTINGS,
  DEFAULT_NAT_SETTINGS,
  DEFAULT_PROXY_SETTINGS,
} from '@shared/schemas'
import {
  portCheckerInputSchema,
  stunServerInputSchema,
} from '@shared/schemas/nat-settings'
import type {
  DnsResolutionMode,
  NatSettings,
  ProxySettings,
} from '@shared/types/settings'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SettingsCardDialogProps } from './card-types'
import { ProxySection } from './proxy-section'
import { networkFormSchema } from './settings-form-schemas'

export interface NetworkFields {
  proxy: ProxySettings
  nat: NatSettings
  engine: { dnsMode: DnsResolutionMode }
}

const DEFAULTS: NetworkFields = {
  proxy: { ...DEFAULT_PROXY_SETTINGS },
  nat: { ...DEFAULT_NAT_SETTINGS },
  engine: { dnsMode: DEFAULT_ENGINE_SETTINGS.dnsMode },
}

const NAT_PROTOCOL_OPTIONS = [
  { label: 'auto', value: 'auto' },
  { label: 'PCP', value: 'pcp' },
  { label: 'NAT-PMP', value: 'natpmp' },
  { label: 'UPnP', value: 'upnp' },
] as const satisfies ReadonlyArray<{
  label: string
  value: NatSettings['preferredProtocol']
}>

export function NetworkDialog({
  open,
  onClose,
  labelKey,
}: SettingsCardDialogProps) {
  const { t } = useTranslation()
  const form = useSettingsForm<NetworkFields>(networkFormSchema, DEFAULTS)
  const diagnosticSwitches = form.watch([
    'nat.natTypeDetectionEnabled',
    'nat.portReachabilityCheckEnabled',
    'nat.autoDiagnostic',
  ])
  const [revealedDiagnosticFields, setRevealedDiagnosticFields] = useState({
    stun: false,
    ports: false,
    interval: false,
  })
  const natErrors = form.formState.errors.nat
  const stunFieldsInvalid = Boolean(natErrors?.stunServers)
  const portFieldsInvalid = Boolean(natErrors?.portCheckerEndpoints)
  const intervalInvalid = Boolean(natErrors?.diagnosticIntervalSec)

  useEffect(() => {
    if (stunFieldsInvalid || portFieldsInvalid || intervalInvalid) {
      setRevealedDiagnosticFields((previous) => ({
        stun: previous.stun || stunFieldsInvalid,
        ports: previous.ports || portFieldsInvalid,
        interval: previous.interval || intervalInvalid,
      }))
    }
  }, [stunFieldsInvalid, portFieldsInvalid, intervalInvalid])

  const dnsModeOptions = [
    { value: 'auto', label: t('settings.network.dns.modeAuto') },
    { value: 'system', label: t('settings.network.dns.modeSystem') },
    { value: 'engine', label: t('settings.network.dns.modeEngine') },
  ] as const

  const natProtocolOptions = NAT_PROTOCOL_OPTIONS.map((option) => ({
    ...option,
    label:
      option.value === 'auto'
        ? t('settings.network.nat.automatic')
        : option.label,
  }))

  const load = useSettingsLoad((all) => {
    if (!all?.proxy || !all.nat) throw new Error('Missing settings baseline')
    form.reset({
      proxy: all.proxy,
      nat: all.nat,
      engine: {
        dnsMode: all.engine?.dnsMode ?? DEFAULT_ENGINE_SETTINGS.dnsMode,
      },
    })
  })

  const onSubmit = useSettingsSubmit(form, async (values) => {
    if (!load.ready) return
    // biome-ignore lint/suspicious/noExplicitAny: dirtyFields shape doesn't fit DirtyTree; cast is safe
    const dirty = pickDirty(values, form.formState.dirtyFields as any)
    if (!dirty) {
      onClose()
      return
    }
    await saveSettings(dirty)
    onClose()
  })

  return (
    <SettingsDialogShell
      open={open}
      onClose={onClose}
      title={t(labelKey)}
      description={t('settings.network.description')}
      form={form}
      load={load}
      onSubmit={onSubmit}
    >
      <ProxySection form={form} />

      <Separator className="my-4" />

      <h3 className="text-sm font-semibold text-foreground">
        {t('settings.network.dns.title')}
      </h3>
      <SettingsSelectField
        control={form.control}
        name="engine.dnsMode"
        label={t('settings.network.dns.mode')}
        description={t('settings.network.dns.modeDesc')}
        items={dnsModeOptions}
        rowClassName="flex flex-col items-stretch gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
      />

      <Separator className="my-4" />

      {transport.platform !== 'web' && (
        <>
          <h3 className="text-sm font-semibold text-foreground">
            {t('settings.network.nat.title')}
          </h3>

          <SettingsSwitchField
            control={form.control}
            name="nat.enabled"
            label={t('settings.network.nat.enable')}
            description={t('settings.network.nat.enableDesc')}
          />

          <SettingsSelectField
            control={form.control}
            name="nat.preferredProtocol"
            label={t('settings.network.nat.preferredProtocol')}
            items={natProtocolOptions}
            triggerClassName="w-30"
          />

          <SettingsNumberField
            control={form.control}
            name="nat.mappingTtl"
            label={t('settings.network.nat.mappingTtl')}
            min={1200}
            max={7200}
          />

          <Separator className="my-4" />

          <h3 className="text-sm font-semibold text-foreground">
            {t('settings.network.diagnostics')}
          </h3>
          <div className="space-y-4">
            <div className="space-y-3">
              <SettingsSwitchField
                control={form.control}
                name="nat.natTypeDetectionEnabled"
                label={t('settings.network.stun.enable')}
                description={t('settings.network.stun.privacyHint')}
              />
              <div
                hidden={
                  !diagnosticSwitches[0] &&
                  !stunFieldsInvalid &&
                  !revealedDiagnosticFields.stun
                }
                className="border-s border-border/60 ps-4"
              >
                <FormField
                  control={form.control}
                  name="nat.stunServers"
                  render={() => (
                    <FormItem className="space-y-2">
                      <FormLabel>
                        {t('settings.network.stun.servers')}
                      </FormLabel>
                      <EndpointList
                        name="nat.stunServers"
                        maxItems={10}
                        itemSchema={stunServerInputSchema}
                        placeholder="stun.example.com:3478"
                        i18nKeys={{
                          addButton: 'settings.network.stun.addServer',
                          empty: 'settings.network.stun.empty',
                        }}
                      />
                      <FormMessage className="basis-full text-xs" />
                    </FormItem>
                  )}
                />
              </div>
            </div>

            <div className="space-y-3">
              <SettingsSwitchField
                control={form.control}
                name="nat.portReachabilityCheckEnabled"
                label={t('settings.network.reachability.enable')}
                description={t('settings.network.reachability.privacyHint')}
              />
              <div
                hidden={
                  !diagnosticSwitches[1] &&
                  !portFieldsInvalid &&
                  !revealedDiagnosticFields.ports
                }
                className="border-s border-border/60 ps-4"
              >
                <FormField
                  control={form.control}
                  name="nat.portCheckerEndpoints"
                  render={() => (
                    <FormItem className="space-y-2">
                      <FormLabel>
                        {t('settings.network.reachability.endpoints')}
                      </FormLabel>
                      <EndpointList
                        name="nat.portCheckerEndpoints"
                        maxItems={5}
                        itemSchema={portCheckerInputSchema}
                        placeholder="https://example.com/check"
                        i18nKeys={{
                          addButton:
                            'settings.network.reachability.addEndpoint',
                          empty: 'settings.network.reachability.empty',
                        }}
                      />
                      <FormMessage className="basis-full text-xs" />
                    </FormItem>
                  )}
                />
              </div>
            </div>

            <Separator />

            <div className="space-y-3">
              <SettingsSwitchField
                control={form.control}
                name="nat.autoDiagnostic"
                label={t('settings.network.diagnostic.enable')}
                description={t('settings.network.diagnostic.enableDesc')}
              />
              <div
                hidden={
                  !diagnosticSwitches[2] &&
                  !intervalInvalid &&
                  !revealedDiagnosticFields.interval
                }
                className="border-s border-border/60 ps-4"
              >
                <SettingsNumberField
                  control={form.control}
                  name="nat.diagnosticIntervalSec"
                  label={t('settings.network.diagnostic.interval')}
                  min={300}
                  max={86400}
                />
              </div>
            </div>
          </div>
        </>
      )}
    </SettingsDialogShell>
  )
}
