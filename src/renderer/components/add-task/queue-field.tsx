import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import {
  queueDisplayName,
  refreshDownloadQueues,
  runQueueCommand,
  useDownloadQueues,
} from '@renderer/lib/download-queues'
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import { useEffect, useId, useState } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

const NO_QUEUE = 'none'

/**
 * Optional queue for new downloads. "No queue" is the default, which keeps the
 * ordinary start-immediately behaviour.
 */
export function QueueField({ blocked }: { blocked: boolean }) {
  const { t } = useTranslation()
  const id = useId()
  const data = useDownloadQueues()
  const { setValue } = useFormContext<AddTaskFormValues>()
  const selected = useWatch<AddTaskFormValues, 'queueId'>({ name: 'queueId' })
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const queue = data?.queues.find((entry) => entry.id === selected)
  // Drop a selection that was deleted or no longer applies to the input.
  const stale = Boolean(selected) && (blocked || (data !== null && !queue))
  useEffect(() => {
    if (stale) setValue('queueId', undefined)
  }, [stale, setValue])

  const select = (value: string | undefined) =>
    setValue('queueId', value, { shouldDirty: true })
  const create = async () => {
    if (!name.trim() || saving) return
    setSaving(true)
    try {
      const result = await runQueueCommand(
        { action: 'create', name: name.trim() },
        t
      )
      if (result.ok && result.id) {
        // The reply can arrive before the pushed snapshot that lists the queue.
        await refreshDownloadQueues()
        select(result.id)
        setCreating(false)
        setName('')
      }
    } finally {
      setSaving(false)
    }
  }

  if (!data) return null
  const labelFor = (value: unknown) => {
    const entry = data.queues.find((item) => item.id === value)
    return entry ? queueDisplayName(entry, t) : t('queues.addTask.none')
  }
  return (
    <div className="mt-2 flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span id={id} className="text-sm text-muted-foreground">
          {t('queues.addTask.label')}
        </span>
        <Select
          value={queue?.id ?? NO_QUEUE}
          disabled={blocked}
          onValueChange={(value) =>
            select(
              typeof value === 'string' && value !== NO_QUEUE
                ? value
                : undefined
            )
          }
        >
          <SelectTrigger
            size="sm"
            aria-labelledby={id}
            className="min-w-40 max-w-64"
          >
            <SelectValue>{labelFor}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_QUEUE}>{t('queues.addTask.none')}</SelectItem>
            {data.queues.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {queueDisplayName(entry, t)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {creating ? (
          <>
            <Input
              autoFocus
              maxLength={80}
              value={name}
              aria-label={t('queues.editor.name')}
              placeholder={t('queues.editor.name')}
              className="h-8 w-40"
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                // Keep Enter and Escape from submitting or closing the dialog.
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  event.stopPropagation()
                  void create()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setCreating(false)
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!name.trim() || saving}
              onClick={() => void create()}
            >
              {t('queues.addTask.create')}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={blocked}
            onClick={() => setCreating(true)}
          >
            {t('queues.newQueue')}
          </Button>
        )}
      </div>
      {blocked ? (
        <p className="text-xs text-muted-foreground">
          {t('queues.addTask.unavailable')}
        </p>
      ) : (
        queue &&
        queue.status !== 'running' &&
        queue.status !== 'idle' && (
          <p className="text-xs text-muted-foreground">
            {t('queues.addTask.willWait', {
              status: t(`queues.status.${queue.status}`),
            })}
          </p>
        )
      )}
    </div>
  )
}
