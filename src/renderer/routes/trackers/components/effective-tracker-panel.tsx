import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
  ScrollBar,
} from '@renderer/components/ui/scroll-area'
import { Switch } from '@renderer/components/ui/switch'
import { useTrackerList } from '@renderer/hooks/use-tracker-list'
import { saveSettings } from '@renderer/lib/settings-save'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import { Queries } from '@shared/protocol/queries'
import type { AppSettings } from '@shared/types/settings'
import type { TrackerHealth, TrackerSource } from '@shared/types/tracker'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TrackerOverrides } from './tracker-overrides'
import { TrackerSourceCombobox } from './tracker-source-combobox'

const HEALTH_LABELS = {
  healthy: 'trackers.discovery.reachable',
  slow: 'trackers.discovery.slow',
  unreachable: 'trackers.discovery.failed',
  unknown: 'trackers.discovery.unknown',
} as const satisfies Record<TrackerHealth['status'], string>

interface EffectiveTrackerPanelProps {
  filter?: string
  syncMessage?: string
}

export function EffectiveTrackerPanel({
  filter,
  syncMessage,
}: EffectiveTrackerPanelProps = {}) {
  const { t } = useTranslation()
  const { list } = useTrackerList()
  const [enabled, setEnabled] = useState(true)
  const [pinned, setPinned] = useState<string[]>([])
  const [sources, setSources] = useState<TrackerSource[]>([])

  useEffect(() => {
    transport
      .invoke(Queries.GetSettings)
      .then((data) => {
        const all = data as AppSettings
        if (all?.tracker) {
          setEnabled(all.tracker.sourcesEnabled)
          setSources(all.tracker.sources)
          setPinned(all.tracker.pinned ?? [])
        }
      })
      .catch(() => {})
  }, [])

  const handleEnabledChange = async (next: boolean) => {
    setEnabled(next)
    await saveSettings({
      tracker: { sourcesEnabled: next },
    })
  }

  const handleSourcesChange = async (next: TrackerSource[]) => {
    setSources(next)
    await saveSettings({
      tracker: { sources: next },
    })
  }

  const visibleRows = useMemo(() => {
    const sourcesById = new Map(sources.map((s) => [s.id, s.label]))
    const pins = new Set(pinned.map((url) => new URL(url).href))
    const needle = filter?.trim().toLowerCase()
    return list.effective
      .map((url) => {
        const health = list.healthMap[url]
        const sourceLabels = pins.has(url)
          ? t('trackers.discovery.pinned')
          : (list.sourceMap[url] ?? [])
              .map((id) => sourcesById.get(id))
              .filter(Boolean)
              .join(', ')
        return {
          url,
          health: health?.status ?? 'unknown',
          responseTimeMs: health?.lastProbeMs ?? null,
          lastProbedAt: health?.lastProbeAt
            ? new Date(health.lastProbeAt).toLocaleString()
            : null,
          sourceLabels,
        }
      })
      .filter((row) =>
        needle
          ? row.url.toLowerCase().includes(needle) ||
            row.sourceLabels.toLowerCase().includes(needle)
          : true
      )
  }, [list, sources, filter, pinned, t])

  return (
    <div className="@container flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 items-center justify-between gap-4">
        <div className="space-y-1">
          <span className="text-sm font-medium">
            {t('trackers.effective.enabled')}
          </span>
          <p className="text-xs text-muted-foreground">
            {t('trackers.effective.enabledDesc')}
          </p>
        </div>
        <Switch
          aria-label={t('trackers.effective.enabled')}
          checked={enabled}
          onCheckedChange={handleEnabledChange}
        />
      </div>

      <div className="flex shrink-0 flex-col items-stretch gap-2 @lg:flex-row @lg:items-center">
        <div className="min-w-0 @lg:flex-1">
          <TrackerSourceCombobox
            sources={sources}
            onChange={handleSourcesChange}
          />
        </div>
        <TrackerOverrides onSaved={setPinned} />
      </div>
      {enabled && list.reachability && list.effective.length > 0 && (
        <dl className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
          {(['reachable', 'failed', 'unknown'] as const).map((key) => (
            <div key={key} className="inline-flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">
                {t(`trackers.discovery.${key}`)}
              </dt>
              <dd
                className={cn(
                  'font-semibold tabular-nums',
                  key === 'reachable' &&
                    list.reachability?.reachable &&
                    'text-emerald-700 dark:text-emerald-400',
                  key === 'failed' &&
                    list.reachability?.failed &&
                    'text-destructive'
                )}
              >
                {list.reachability?.[key]}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {!enabled ? (
        <div className="flex min-h-0 flex-1 items-start rounded-md border border-border p-4 text-sm text-muted-foreground">
          {t('trackers.effective.disabled')}
        </div>
      ) : (
        <ScrollArea className="min-h-0 min-w-0 flex-1 rounded-lg border border-border">
          <ScrollAreaViewport
            role="region"
            aria-label={t('panel.trackers.tab.effective')}
            aria-busy={Boolean(syncMessage)}
            className="overscroll-contain"
          >
            <ScrollAreaContent style={{ minWidth: '100%' }}>
              <div className="sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_7rem] @lg:grid-cols-[minmax(0,1fr)_8rem_9rem] @xl:grid-cols-[minmax(0,1fr)_8rem_9rem_7rem] items-center gap-3 border-b border-border bg-muted px-3 py-2 text-xs font-medium text-muted-foreground">
                <div>{t('trackers.effective.column.url')}</div>
                <div className="text-end">
                  {t('trackers.effective.column.health')}
                </div>
                <div className="hidden text-end @lg:block">
                  {t('trackers.effective.column.lastProbedAt')}
                </div>
                <div className="hidden ps-2 @xl:block">
                  {t('trackers.effective.column.source')}
                </div>
              </div>
              {list.effective.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                  {syncMessage ?? t('trackers.effective.empty')}
                </div>
              ) : (
                visibleRows.map((row) => (
                  <div
                    key={row.url}
                    className="grid grid-cols-[minmax(0,1fr)_7rem] @lg:grid-cols-[minmax(0,1fr)_8rem_9rem] @xl:grid-cols-[minmax(0,1fr)_8rem_9rem_7rem] items-center gap-3 border-b border-border px-3 py-2.5 text-sm hover:bg-muted/40 last:border-b-0"
                  >
                    <span className="truncate text-xs" title={row.url}>
                      {row.url}
                    </span>
                    <span className="flex min-w-0 flex-wrap items-baseline justify-end gap-x-2 text-end text-xs">
                      <span
                        className={cn(
                          '[overflow-wrap:anywhere]',
                          row.health === 'healthy' &&
                            'text-emerald-700 dark:text-emerald-400',
                          row.health === 'slow' &&
                            'text-amber-700 dark:text-amber-400',
                          row.health === 'unreachable' && 'text-destructive',
                          row.health === 'unknown' && 'text-muted-foreground'
                        )}
                      >
                        {t(HEALTH_LABELS[row.health])}
                      </span>
                      {row.responseTimeMs !== null && (
                        <bdi
                          dir="ltr"
                          className="whitespace-nowrap text-muted-foreground tabular-nums"
                        >
                          {`${row.responseTimeMs} ms`}
                        </bdi>
                      )}
                    </span>
                    <span className="hidden text-xs text-end text-muted-foreground tabular-nums @lg:block">
                      {row.lastProbedAt ?? '—'}
                    </span>
                    <span
                      className="hidden truncate ps-2 text-xs text-muted-foreground @xl:block"
                      title={row.sourceLabels}
                    >
                      {row.sourceLabels || '—'}
                    </span>
                  </div>
                ))
              )}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar />
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
      )}
    </div>
  )
}
