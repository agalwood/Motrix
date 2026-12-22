import { MoreIcon } from '@renderer/components/icons'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@renderer/components/ui/select'
import { toast } from '@renderer/components/ui/toast'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import type {
  BtTransferChange,
  BtTransferSettings,
} from '@shared/schemas/bt-transfer-policy'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export function useBtTransferPolicy(
  taskId: string,
  engineTaskId: string,
  enabled: boolean,
  refetch: () => Promise<void>
) {
  const { t } = useTranslation()
  const [settings, setSettings] = useState<BtTransferSettings>()
  const [pending, setPending] = useState(false)
  const revision = useRef(0)
  const refresh = useCallback(async () => {
    if (!enabled) return
    const id = ++revision.current
    try {
      const value = await transport.invoke(Queries.GetBtTransferPolicy, {
        taskId,
        engineTaskId,
      })
      if (id === revision.current) setSettings(value as BtTransferSettings)
    } catch {
      if (id === revision.current) setSettings(undefined)
    }
  }, [taskId, engineTaskId, enabled])

  useEffect(() => {
    if (!enabled) {
      setSettings(undefined)
      return
    }
    const onUpdated = (...args: unknown[]) => {
      if ((args[0] as { taskId?: string } | undefined)?.taskId === taskId)
        void refresh()
    }
    transport.on(Events.TaskFilesUpdated, onUpdated)
    const detach = transport.onConnectionChange?.((event) => {
      if (event.state === 'connected') void refresh()
    })
    void refresh()
    return () => {
      revision.current++
      detach?.()
      transport.off(Events.TaskFilesUpdated, onUpdated)
    }
  }, [enabled, refresh, taskId])

  async function change(value: BtTransferChange) {
    if (pending || !enabled) return
    setPending(true)
    const id = ++revision.current
    try {
      const result = await transport.invoke(Commands.SetBtTransferPolicy, {
        taskId,
        engineTaskId,
        change: value,
      })
      if (id === revision.current) setSettings(result as BtTransferSettings)
    } catch {
      toast.add({ type: 'error', title: t('task.transferPolicy.failed') })
      await refresh()
    } finally {
      if (value.kind === 'priority') await refetch()
      setPending(false)
    }
  }

  return { settings, pending, change }
}

interface ControlProps {
  disabled: boolean
  change: (change: BtTransferChange) => void
}

export function BtTransferControls({
  settings,
  disabled,
  change,
}: ControlProps & { settings: BtTransferSettings }) {
  const { t } = useTranslation()
  const scheduler = {
    rarest: t('task.transferPolicy.rarest'),
    sequential: t('task.transferPolicy.sequential'),
    streaming: t('task.transferPolicy.streaming'),
  }
  const tiers = {
    auto: t('task.transferPolicy.auto'),
    throughput: t('task.transferPolicy.throughput'),
    ssd: t('task.transferPolicy.ssd'),
    hdd: t('task.transferPolicy.hdd'),
  }
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 pt-2 text-xs">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">
          {t('task.transferPolicy.scheduler')}
        </span>
        <Select
          value={settings.scheduler}
          disabled={disabled}
          onValueChange={(value) => {
            if (value && value !== 'streaming')
              change({ kind: 'scheduler', scheduler: value })
          }}
        >
          <SelectTrigger
            size="sm"
            className="px-2 text-xs"
            aria-label={t('task.transferPolicy.scheduler')}
          >
            {scheduler[settings.scheduler]}
          </SelectTrigger>
          <SelectContent position="popper">
            {(['rarest', 'sequential'] as const).map((value) => (
              <SelectItem key={value} value={value}>
                {scheduler[value]}
              </SelectItem>
            ))}
            {settings.scheduler === 'streaming' && (
              <SelectItem value="streaming" disabled>
                {scheduler.streaming}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">
          {t('task.transferPolicy.disk')}
        </span>
        <Select
          value={settings.diskTier}
          disabled={disabled}
          onValueChange={(value) => {
            if (value) change({ kind: 'disk', diskTier: value })
          }}
        >
          <SelectTrigger
            size="sm"
            className="px-2 text-xs"
            aria-label={t('task.transferPolicy.disk')}
          >
            {tiers[settings.diskTier]}
          </SelectTrigger>
          <SelectContent position="popper">
            {(['auto', 'throughput', 'ssd', 'hdd'] as const).map((value) => (
              <SelectItem
                key={value}
                value={value}
                disabled={value === 'auto' && !settings.canResetDisk}
              >
                {tiers[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}

export function BtPrioritySelect({
  disabled,
  change,
  priority,
  path,
  indices,
  includesAllSelected,
}: ControlProps & {
  priority?: number
  path: string
  indices: () => number[]
  includesAllSelected: boolean
}) {
  const { t } = useTranslation()
  const title = t('task.transferPolicy.priority')
  function label(value: number) {
    if (value < 0) return t('task.transferPolicy.skip')
    if (value === 0) return t('task.transferPolicy.normal')
    return t('task.transferPolicy.high', { level: value })
  }
  return (
    <Select<number>
      value={priority ?? null}
      disabled={disabled}
      onValueChange={(value) => {
        if (value !== null)
          change({ kind: 'priority', indices: indices(), priority: value })
      }}
    >
      <SelectTrigger
        size="sm"
        className="w-full gap-0 border-0 px-1 text-xs tabular-nums shadow-none hover:bg-accent data-[size=sm]:h-6"
        title={priority === undefined ? title : label(priority)}
        aria-label={`${title} · ${path}`}
      >
        {priority === undefined ? (
          <MoreIcon />
        ) : priority < 0 ? (
          '−'
        ) : priority > 0 ? (
          `+${priority}`
        ) : (
          '0'
        )}
      </SelectTrigger>
      <SelectContent position="popper">
        {[-1, 0, 1, 2, 3, 4, 5, 6, 7].map((value) => (
          <SelectItem
            key={value}
            value={value}
            disabled={value === -1 && includesAllSelected}
          >
            {label(value)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
