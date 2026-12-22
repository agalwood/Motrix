// src/renderer/routes/dashboard/tiles/active-tile.tsx

import {
  DurationIcon,
  type MotrixIcon,
  TransferDownIcon,
  TransferUpIcon,
} from '@renderer/components/icons'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import { useTaskList } from '@renderer/hooks/use-task-list'
import { cn } from '@renderer/lib/utils'
import type { GlobalStats } from '@shared/types/stats'
import { TaskStatus } from '@shared/types/task'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { StatusDot } from '../components/status-dot'
import { TileShell } from '../components/tile-shell'
import { TileTitle } from '../components/tile-title'
import type { DashboardTileViewport } from '../layout/dashboard-registry'

export interface ActiveTileProps {
  activeCount: number
  pools?: GlobalStats['pools']
  waitingCount?: number
  engineOnline?: boolean
  viewport: DashboardTileViewport
  className?: string
}

export function ActiveTile({
  activeCount,
  pools,
  waitingCount,
  engineOnline = true,
  viewport,
  className,
}: ActiveTileProps) {
  const { t } = useTranslation()
  const { tasks } = useTaskList()

  const fallback = useMemo(() => {
    const c = { downloading: 0, seeding: 0, waiting: 0, error: 0 }
    for (const task of tasks) {
      switch (task.status) {
        case TaskStatus.Downloading:
          c.downloading += 1
          break
        case TaskStatus.Seeding:
          c.seeding += 1
          break
        case TaskStatus.Queued:
        case TaskStatus.FetchingMetadata:
          c.waiting += 1
          break
        case TaskStatus.Error:
          c.error += 1
          break
        default:
          break
      }
    }
    return c
  }, [tasks])

  const counts = pools
    ? {
        downloading: pools.download,
        seeding: pools.seed,
        waiting: waitingCount ?? fallback.waiting,
        error: fallback.error,
      }
    : fallback
  const showPhases = pools && (pools.check > 0 || pools.synthesis > 0)
  const dotColor =
    engineOnline && activeCount > 0
      ? 'bg-emerald-500'
      : 'bg-muted-foreground/40'
  const compact = viewport.contentLevel === 'compact'
  const detailed =
    viewport.contentLevel === 'detailed' || viewport.contentLevel === 'focus'
  const focus = viewport.contentLevel === 'focus'
  const visibleSubItems: Array<[string, number]> = [
    ['panel.dashboard.active.downloading', counts.downloading],
    ['panel.dashboard.active.seeding', counts.seeding],
  ]
  if (showPhases) {
    visibleSubItems.push(
      ['panel.downloads.status.checking', pools.check],
      ['panel.downloads.media.muxing', pools.synthesis]
    )
  }
  if (detailed || !showPhases)
    visibleSubItems.splice(1, 0, [
      'panel.dashboard.active.waiting',
      counts.waiting,
    ])
  if (detailed)
    visibleSubItems.push(['panel.dashboard.active.error', counts.error])
  const details = showPhases
    ? visibleSubItems.map(([key, count]) => `${t(key)} ${count}`).join(' · ')
    : undefined

  return (
    <TileShell
      label={t('panel.dashboard.active.title')}
      action={
        <StatusDot
          pulse={engineOnline && activeCount > 0}
          className={cn(dotColor)}
        />
      }
      className={className}
    >
      <div
        data-testid="active-content"
        className="flex min-h-0 flex-1 flex-col justify-between gap-3"
      >
        <TileTitle
          value={activeCount}
          title={
            engineOnline ? details : t('panel.dashboard.active.engineOffline')
          }
        />
        {compact ? (
          <dl
            data-testid="active-compact-breakdown"
            className="mt-auto flex min-w-0 items-center justify-between gap-2 text-muted-foreground"
          >
            <CompactStatus
              icon={TransferDownIcon}
              label={t('panel.dashboard.active.downloading')}
              count={counts.downloading}
            />
            <CompactStatus
              icon={DurationIcon}
              label={t('panel.dashboard.active.waiting')}
              count={counts.waiting}
            />
            <CompactStatus
              icon={TransferUpIcon}
              label={t('panel.dashboard.active.seeding')}
              count={counts.seeding}
            />
          </dl>
        ) : (
          <div
            data-testid="active-breakdown"
            className={cn(
              'mt-auto grid min-w-0 text-muted-foreground',
              showPhases
                ? detailed
                  ? 'grid-cols-3 gap-y-4'
                  : 'grid-cols-4'
                : focus
                  ? 'grid-cols-4'
                  : detailed
                    ? 'grid-cols-2 gap-y-4'
                    : 'grid-cols-3'
            )}
          >
            {visibleSubItems.map(([key, count]) => (
              <div
                key={key}
                className="min-w-0 border-border/70 border-s px-3 first:border-s-0 first:ps-0 last:pe-0"
              >
                <span className="mb-1 block text-[20px] leading-none text-foreground font-semibold">
                  {count}
                </span>
                <span className="block truncate text-[10px] uppercase leading-none">
                  {t(key)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </TileShell>
  )
}

function CompactStatus({
  icon: Icon,
  label,
  count,
}: {
  icon: MotrixIcon
  label: string
  count: number
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<div className="flex min-w-0 items-center gap-1" />}
      >
        <dt className="shrink-0">
          <Icon className="size-3" aria-hidden />
          <span className="sr-only">{label}</span>
        </dt>
        <dd
          className={cn(
            'min-w-0 truncate text-xs leading-4 tabular-nums',
            count > 0 && 'font-medium text-foreground/80'
          )}
        >
          {count}
        </dd>
      </TooltipTrigger>
      <TooltipContent>
        {label}: {count}
      </TooltipContent>
    </Tooltip>
  )
}
