import { PresetChips } from '@renderer/components/settings-kit/preset-chips'
import { SettingsDialogShell } from '@renderer/components/settings-kit/settings-dialog-shell'
import {
  SettingsNumberField,
  SettingsSwitchField,
} from '@renderer/components/settings-kit/settings-fields'
import {
  useSettingsForm,
  useSettingsSubmit,
} from '@renderer/components/settings-kit/use-settings-form'
import { useSettingsLoad } from '@renderer/components/settings-kit/use-settings-load'
import { Separator } from '@renderer/components/ui/separator'
import { pickDirty } from '@renderer/lib/form-utils'
import { saveSettings } from '@renderer/lib/settings-save'
import { DEFAULT_APP_SETTINGS, DEFAULT_ENGINE_SETTINGS } from '@shared/schemas'
import {
  MAGNET_FILE_SELECTION_TIMEOUT_MAX_SECONDS,
  MAGNET_FILE_SELECTION_TIMEOUT_MIN_SECONDS,
} from '@shared/schemas/app-settings'
import { DEFAULT_GEOIP_SETTINGS } from '@shared/schemas/geoip-settings'
import { DEFAULT_TRACKER_SETTINGS } from '@shared/schemas/tracker-settings'
import { useTranslation } from 'react-i18next'
import type { z } from 'zod'
import { BtPeerGeoSection } from './bt-peer-geo-section'
import type { SettingsCardDialogProps } from './card-types'
import { bitTorrentFormSchema } from './settings-form-schemas'

export type BtFields = z.infer<typeof bitTorrentFormSchema>

const DEFAULTS: BtFields = {
  geoip: DEFAULT_GEOIP_SETTINGS,
  engine: {
    magnetResolveTimeout: DEFAULT_ENGINE_SETTINGS.magnetResolveTimeout,
    listenPort: DEFAULT_ENGINE_SETTINGS.listenPort,
    dhtListenPort: DEFAULT_ENGINE_SETTINGS.dhtListenPort,
    dhtEnabled: DEFAULT_ENGINE_SETTINGS.dhtEnabled,
    btMaxPeers: DEFAULT_ENGINE_SETTINGS.btMaxPeers,
    btEnableLpd: DEFAULT_ENGINE_SETTINGS.btEnableLpd,
    seedRatio: DEFAULT_ENGINE_SETTINGS.seedRatio,
    seedTime: DEFAULT_ENGINE_SETTINGS.seedTime,
  },
  app: {
    magnetFileSelection: DEFAULT_APP_SETTINGS.magnetFileSelection,
    magnetFileSelectionAutoDownload:
      DEFAULT_APP_SETTINGS.magnetFileSelectionAutoDownload,
    magnetFileSelectionTimeoutSeconds:
      DEFAULT_APP_SETTINGS.magnetFileSelectionTimeoutSeconds,
  },
  tracker: {
    autoSync: DEFAULT_TRACKER_SETTINGS.autoSync,
    syncIntervalHours: DEFAULT_TRACKER_SETTINGS.syncIntervalHours,
    probeEnabled: DEFAULT_TRACKER_SETTINGS.probeEnabled,
    probeTimeoutMs: DEFAULT_TRACKER_SETTINGS.probeTimeoutMs,
    healthyThresholdMs: DEFAULT_TRACKER_SETTINGS.healthyThresholdMs,
    minSuccessRate: DEFAULT_TRACKER_SETTINGS.minSuccessRate,
    maxTrackerCount: DEFAULT_TRACKER_SETTINGS.maxTrackerCount,
  },
}

export function BitTorrentDialog({
  open,
  onClose,
  labelKey,
}: SettingsCardDialogProps) {
  const { t } = useTranslation()
  const form = useSettingsForm<BtFields>(bitTorrentFormSchema, DEFAULTS)
  const fileSelectionEnabled = form.watch('app.magnetFileSelection')
  const autoDownloadEnabled = form.watch('app.magnetFileSelectionAutoDownload')

  const load = useSettingsLoad((all) => {
    if (!all?.engine || !all.app || !all.tracker)
      throw new Error('Missing settings baseline')
    form.reset({
      geoip: { ...DEFAULT_GEOIP_SETTINGS, ...all.geoip },
      engine: {
        magnetResolveTimeout:
          all.engine.magnetResolveTimeout ??
          DEFAULT_ENGINE_SETTINGS.magnetResolveTimeout,
        listenPort: all.engine.listenPort,
        dhtListenPort: all.engine.dhtListenPort,
        dhtEnabled: all.engine.dhtEnabled,
        btMaxPeers: all.engine.btMaxPeers,
        btEnableLpd: all.engine.btEnableLpd,
        seedRatio: all.engine.seedRatio,
        seedTime: all.engine.seedTime,
      },
      app: {
        magnetFileSelection: all.app.magnetFileSelection,
        magnetFileSelectionAutoDownload:
          all.app.magnetFileSelectionAutoDownload,
        magnetFileSelectionTimeoutSeconds:
          all.app.magnetFileSelectionTimeoutSeconds,
      },
      tracker: {
        autoSync: all.tracker.autoSync,
        syncIntervalHours: all.tracker.syncIntervalHours,
        probeEnabled: all.tracker.probeEnabled,
        probeTimeoutMs: all.tracker.probeTimeoutMs,
        healthyThresholdMs: all.tracker.healthyThresholdMs,
        minSuccessRate: all.tracker.minSuccessRate,
        maxTrackerCount: all.tracker.maxTrackerCount,
      },
    })
  })

  const onSubmit = useSettingsSubmit(form, async (values) => {
    if (!load.ready) return
    // biome-ignore lint/suspicious/noExplicitAny: dirtyFields array items don't fit DirtyTree; cast is safe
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
      description={t('settings.bittorrent.description')}
      form={form}
      load={load}
      onSubmit={onSubmit}
    >
      <h3 className="text-sm font-semibold">
        {t('settings.bittorrent.newMagnetTasks')}
      </h3>
      <SettingsSwitchField
        control={form.control}
        name="app.magnetFileSelection"
        label={t('settings.bittorrent.peers.magnetFileSelection')}
        description={t('settings.bittorrent.peers.magnetFileSelectionDesc')}
      />
      <SettingsSwitchField
        control={form.control}
        name="app.magnetFileSelectionAutoDownload"
        label={t('settings.bittorrent.peers.magnetFileSelectionAutoDownload')}
        description={t(
          'settings.bittorrent.peers.magnetFileSelectionAutoDownloadDesc'
        )}
        disabled={!fileSelectionEnabled}
      />
      {(autoDownloadEnabled ||
        form.formState.errors.app?.magnetFileSelectionTimeoutSeconds) && (
        <SettingsNumberField
          control={form.control}
          name="app.magnetFileSelectionTimeoutSeconds"
          label={t(
            'settings.bittorrent.peers.magnetFileSelectionTimeoutSeconds'
          )}
          description={t(
            'settings.bittorrent.peers.magnetFileSelectionTimeoutSecondsDesc'
          )}
          min={MAGNET_FILE_SELECTION_TIMEOUT_MIN_SECONDS}
          max={MAGNET_FILE_SELECTION_TIMEOUT_MAX_SECONDS}
          step={1}
          disabled={
            !fileSelectionEnabled &&
            !form.formState.errors.app?.magnetFileSelectionTimeoutSeconds
          }
        />
      )}
      <SettingsNumberField
        control={form.control}
        name="engine.magnetResolveTimeout"
        label={t('settings.downloads.magnet.magnetResolveTimeout')}
        description={t('settings.downloads.magnet.magnetResolveTimeoutDesc')}
        min={30}
        max={900}
      />
      <Separator className="my-4" />
      <h3 className="text-sm font-semibold text-foreground">
        {t('settings.bittorrent.seeding.title')}
      </h3>
      <SettingsNumberField
        control={form.control}
        name="engine.seedRatio"
        label={t('settings.bittorrent.seeding.seedRatio')}
        description={t('settings.bittorrent.seeding.seedRatioDesc')}
        min={0}
        max={100}
        step={0.1}
      />
      <SettingsNumberField
        control={form.control}
        name="engine.seedTime"
        label={t('settings.bittorrent.seeding.seedTime')}
        description={t('settings.bittorrent.seeding.seedTimeDesc')}
        min={0}
        max={525600}
      />
      <Separator className="my-4" />
      <h3 className="text-sm font-semibold text-foreground">
        {t('settings.bittorrent.trackers.title')}
      </h3>
      <p className="text-xs text-muted-foreground">
        {t('settings.bittorrent.trackers.manageSourcesHint')}
      </p>
      <SettingsSwitchField
        control={form.control}
        name="tracker.autoSync"
        label={t('settings.bittorrent.trackers.autoSync')}
        description={t('settings.bittorrent.trackers.autoSyncDesc')}
      />
      <SettingsNumberField
        control={form.control}
        name="tracker.syncIntervalHours"
        label={t('settings.bittorrent.trackers.syncInterval')}
        description={t('settings.bittorrent.trackers.syncIntervalDesc')}
        min={1}
        max={168}
        footer={
          <PresetChips
            name="tracker.syncIntervalHours"
            options={[
              { label: '6h', value: 6 },
              { label: '12h', value: 12 },
              { label: '24h', value: 24 },
            ]}
          />
        }
      />
      <SettingsSwitchField
        control={form.control}
        name="tracker.probeEnabled"
        label={t('settings.bittorrent.trackers.enableProbe')}
        description={t('settings.bittorrent.trackers.enableProbeDesc')}
      />
      <SettingsNumberField
        control={form.control}
        name="tracker.probeTimeoutMs"
        label={t('settings.bittorrent.trackers.probeTimeout')}
        description={t('settings.bittorrent.trackers.probeTimeoutDesc')}
        min={1000}
        max={30000}
        step={500}
        footer={
          <PresetChips
            name="tracker.probeTimeoutMs"
            options={[
              { label: '3s', value: 3000 },
              { label: '5s', value: 5000 },
              { label: '10s', value: 10000 },
            ]}
          />
        }
      />
      <SettingsNumberField
        control={form.control}
        name="tracker.healthyThresholdMs"
        label={t('settings.bittorrent.trackers.healthyThreshold')}
        description={t('settings.bittorrent.trackers.healthyThresholdDesc')}
        min={500}
        max={10000}
        step={100}
        footer={
          <PresetChips
            name="tracker.healthyThresholdMs"
            options={[
              { label: '1s', value: 1000 },
              { label: '2s', value: 2000 },
              { label: '5s', value: 5000 },
            ]}
          />
        }
      />
      <SettingsNumberField
        control={form.control}
        name="tracker.minSuccessRate"
        label={t('settings.bittorrent.trackers.minSuccessRate')}
        description={t('settings.bittorrent.trackers.minSuccessRateDesc')}
        min={0}
        max={1}
        step={0.05}
      />
      <SettingsNumberField
        control={form.control}
        name="tracker.maxTrackerCount"
        label={t('settings.bittorrent.trackers.maxTrackerCount')}
        description={t('settings.bittorrent.trackers.maxTrackerCountDesc')}
        min={5}
        max={200}
        footer={
          <PresetChips
            name="tracker.maxTrackerCount"
            options={[
              { label: '20', value: 20 },
              { label: '50', value: 50 },
              { label: '100', value: 100 },
            ]}
          />
        }
      />
      <p className="text-xs text-muted-foreground">
        {t('settings.bittorrent.trackers.blacklistMovedInfo')}
      </p>
      <Separator className="my-4" />
      <h3 className="text-sm font-semibold text-foreground">
        {t('settings.bittorrent.listen.title')}
      </h3>
      <SettingsNumberField
        control={form.control}
        name="engine.listenPort"
        label={t('settings.bittorrent.listen.listenPort')}
        description={t('settings.bittorrent.listen.listenPortDesc')}
        min={1024}
        max={65535}
      />
      <SettingsNumberField
        control={form.control}
        name="engine.dhtListenPort"
        label={t('settings.bittorrent.listen.dhtListenPort')}
        description={t('settings.bittorrent.listen.dhtListenPortDesc')}
        min={1024}
        max={65535}
      />
      <SettingsSwitchField
        control={form.control}
        name="engine.dhtEnabled"
        label={t('settings.bittorrent.listen.dhtEnabled')}
        description={t('settings.bittorrent.listen.dhtEnabledDesc')}
      />
      <Separator className="my-4" />
      <h3 className="text-sm font-semibold text-foreground">
        {t('settings.bittorrent.peers.title')}
      </h3>
      <SettingsNumberField
        control={form.control}
        name="engine.btMaxPeers"
        label={t('settings.bittorrent.peers.btMaxPeers')}
        description={t('settings.bittorrent.peers.btMaxPeersDesc')}
        min={1}
        max={1000}
      />
      <SettingsSwitchField
        control={form.control}
        name="engine.btEnableLpd"
        label={t('settings.bittorrent.peers.btEnableLpd')}
        description={t('settings.bittorrent.peers.btEnableLpdDesc')}
      />
      <Separator className="my-4" />
      <BtPeerGeoSection form={form} ready={load.ready} />
    </SettingsDialogShell>
  )
}
