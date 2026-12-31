import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { NumberInput } from '@renderer/components/ui/number-input'
import { Switch } from '@renderer/components/ui/switch'
import {
  queueDisplayName,
  runQueueCommand,
} from '@renderer/lib/download-queues'
import { cn } from '@renderer/lib/utils'
import {
  DEFAULT_QUEUE_CONCURRENCY,
  DEFAULT_QUEUE_ID,
  type DownloadQueueView,
  MAX_QUEUE_CONCURRENCY,
  QUEUE_CONCURRENCY_PRESETS,
  type QueueSchedule,
  queueScheduleSchema,
} from '@shared/schemas/download-queue'
import { type FormEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { weekdayNames } from './queue-format'

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]
const WORKDAYS = [1, 2, 3, 4, 5]

function todayInputValue(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function defaultSchedule(): QueueSchedule {
  return {
    enabled: false,
    kind: 'weekly',
    date: todayInputValue(),
    days: ALL_DAYS,
    startTime: '01:00',
    stopTime: '07:00',
  }
}

/** Create a queue, or edit one when `queue` is given. */
export function QueueEditorDialog({
  queue,
  globalLimit,
  onClose,
}: {
  queue: DownloadQueueView | null
  globalLimit: number
  onClose: () => void
}) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const [name, setName] = useState(queue ? queueDisplayName(queue, t) : '')
  const [limit, setLimit] = useState<number | undefined>(
    queue?.maxConcurrent ?? DEFAULT_QUEUE_CONCURRENCY
  )
  const [schedule, setSchedule] = useState<QueueSchedule>(() => ({
    ...defaultSchedule(),
    ...queue?.schedule,
  }))
  const [error, setError] = useState<'name' | 'limit' | 'schedule' | null>(null)
  const [saving, setSaving] = useState(false)
  const createdId = useRef<string | undefined>(undefined)
  const patch = (next: Partial<QueueSchedule>) => {
    setSchedule((current) => ({ ...current, ...next }))
    setError(null)
  }
  const days = weekdayNames(i18n.language)

  const scheduleError = (): string => {
    if (schedule.startTime === schedule.stopTime)
      return t('queues.validation.sameTime')
    if (schedule.kind === 'weekly' && schedule.days.length === 0)
      return t('queues.validation.noDays')
    return t('queues.validation.schedule')
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    const trimmed = name.trim()
    if (!trimmed) return setError('name')
    if (
      limit === undefined ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_QUEUE_CONCURRENCY
    )
      return setError('limit')
    const parsed = queueScheduleSchema.safeParse({
      ...schedule,
      date: schedule.date || undefined,
    })
    // A schedule that was never switched on is not stored.
    const keepSchedule = schedule.enabled || Boolean(queue?.schedule)
    if (keepSchedule && !parsed.success) return setError('schedule')
    setSaving(true)
    try {
      // A retry after a failed update must not create the queue again.
      let queueId = queue?.id ?? createdId.current
      if (!queueId) {
        const created = await runQueueCommand(
          { action: 'create', name: trimmed, maxConcurrent: limit },
          t
        )
        if (!created.ok || !created.id) return
        queueId = created.id
        createdId.current = created.id
        if (!keepSchedule) return onClose()
      }
      // Leave the localized default name unstored unless the user changes it.
      const unchangedDefault =
        queue?.id === DEFAULT_QUEUE_ID &&
        !queue.name &&
        trimmed === t('queues.defaultName')
      const result = await runQueueCommand(
        {
          action: 'update',
          id: queueId,
          ...(unchangedDefault ? {} : { name: trimmed }),
          maxConcurrent: limit,
          ...(keepSchedule && parsed.success ? { schedule: parsed.data } : {}),
        },
        t
      )
      if (result.ok) onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {t(queue ? 'queues.editor.editTitle' : 'queues.editor.newTitle')}
          </DialogTitle>
          <DialogDescription>
            {t('queues.editor.description')}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-name`}>{t('queues.editor.name')}</Label>
            <Input
              id={`${id}-name`}
              autoFocus
              maxLength={80}
              value={name}
              aria-invalid={error === 'name' || undefined}
              aria-describedby={error === 'name' ? `${id}-error` : undefined}
              onChange={(event) => {
                setName(event.target.value)
                setError(null)
              }}
            />
          </div>

          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 text-sm font-medium">
              {t('queues.editor.concurrency')}
            </legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {QUEUE_CONCURRENCY_PRESETS.map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  size="sm"
                  variant={limit === preset ? 'default' : 'outline'}
                  aria-pressed={limit === preset}
                  onClick={() => {
                    setLimit(preset)
                    setError(null)
                  }}
                >
                  {preset}
                </Button>
              ))}
              <NumberInput
                value={limit}
                min={1}
                max={MAX_QUEUE_CONCURRENCY}
                aria-label={t('queues.editor.customConcurrency')}
                aria-invalid={error === 'limit' || undefined}
                onChange={(value) => {
                  setLimit(value)
                  setError(null)
                }}
                className="w-32"
              />
            </div>
            <p
              className={cn(
                'text-xs text-muted-foreground',
                (limit ?? 0) > globalLimit && 'text-foreground'
              )}
            >
              {t('queues.editor.globalLimit', { limit: globalLimit })}
            </p>
          </fieldset>

          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={`${id}-scheduled`}>
              {t('queues.schedule.enable')}
            </Label>
            <Switch
              id={`${id}-scheduled`}
              checked={schedule.enabled}
              onCheckedChange={(enabled) => patch({ enabled })}
            />
          </div>

          {schedule.enabled && (
            <div className="flex flex-col gap-3 rounded-md border p-3">
              <fieldset className="flex flex-wrap gap-1.5">
                <legend className="sr-only">
                  {t('queues.schedule.repeat')}
                </legend>
                {(['weekly', 'once'] as const).map((kind) => (
                  <Button
                    key={kind}
                    type="button"
                    size="sm"
                    variant={schedule.kind === kind ? 'default' : 'outline'}
                    aria-pressed={schedule.kind === kind}
                    onClick={() => patch({ kind })}
                  >
                    {t(`queues.schedule.${kind}`)}
                  </Button>
                ))}
              </fieldset>

              {schedule.kind === 'once' ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${id}-date`}>
                    {t('queues.schedule.date')}
                  </Label>
                  <Input
                    id={`${id}-date`}
                    type="date"
                    value={schedule.date ?? ''}
                    onChange={(event) => patch({ date: event.target.value })}
                  />
                </div>
              ) : (
                <fieldset>
                  <legend className="mb-1.5 text-sm font-medium">
                    {t('queues.schedule.days')}
                  </legend>
                  <div className="flex flex-wrap gap-x-3 gap-y-2">
                    {ALL_DAYS.map((day) => (
                      <Label
                        key={day}
                        className="flex items-center gap-1.5 font-normal"
                      >
                        <Checkbox
                          checked={schedule.days.includes(day)}
                          onCheckedChange={(checked) =>
                            patch({
                              days: checked
                                ? [...schedule.days, day].sort()
                                : schedule.days.filter((d) => d !== day),
                            })
                          }
                        />
                        {days[day]}
                      </Label>
                    ))}
                  </div>
                  <div className="mt-2 flex gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => patch({ days: ALL_DAYS })}
                    >
                      {t('queues.schedule.everyDay')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => patch({ days: WORKDAYS })}
                    >
                      {t('queues.schedule.weekdays')}
                    </Button>
                  </div>
                </fieldset>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${id}-start`}>
                    {t('queues.schedule.startTime')}
                  </Label>
                  <Input
                    id={`${id}-start`}
                    type="time"
                    value={schedule.startTime}
                    onChange={(event) =>
                      patch({ startTime: event.target.value })
                    }
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${id}-stop`}>
                    {t('queues.schedule.stopTime')}
                  </Label>
                  <Input
                    id={`${id}-stop`}
                    type="time"
                    value={schedule.stopTime}
                    onChange={(event) =>
                      patch({ stopTime: event.target.value })
                    }
                  />
                </div>
              </div>
              {schedule.stopTime < schedule.startTime && (
                <p className="text-xs text-muted-foreground">
                  {t('queues.schedule.overnight')}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {t('queues.schedule.localTime')}
              </p>
            </div>
          )}

          {error && (
            <p
              id={`${id}-error`}
              role="alert"
              className="text-sm text-destructive"
            >
              {error === 'name'
                ? t('queues.validation.name')
                : error === 'limit'
                  ? t('queues.validation.limit', { max: MAX_QUEUE_CONCURRENCY })
                  : scheduleError()}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving}>
              {t('queues.editor.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
