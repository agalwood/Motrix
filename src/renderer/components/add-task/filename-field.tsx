import { ChevronDownIcon, HelpIcon } from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import type { BatchRename } from '@renderer/hooks/use-batch-rename'
import { cn } from '@renderer/lib/utils'
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import { useId, useState } from 'react'
import { useController, useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

const examples = [
  ['(01+)', '01 → 02 → 03'],
  ['(001+)', '001 → 002 → 003'],
  ['(01+2)', '01 → 03 → 05'],
  ['(10-)', '10 → 09 → 08'],
  ['(10-2)', '10 → 08 → 06'],
] as const

function FilenameHelp({ insert }: { insert?: (token: string) => void }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={t('task.add.renameHelp')}
          />
        }
      >
        <HelpIcon aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={t('task.add.renameHelp')}
        className="w-72 max-w-[calc(100vw-2rem)] space-y-2 p-3 text-xs"
      >
        <p className="font-medium">{t('task.add.renameHelp')}</p>
        <p className="text-muted-foreground">{t('task.add.renameGuide')}</p>
        <div className="space-y-0.5 font-mono tabular-nums" dir="ltr">
          {examples.map(([token, sample]) => {
            const row = (
              <>
                <span>{token}</span>
                <span className="text-muted-foreground">{sample}</span>
              </>
            )
            return insert ? (
              <Button
                key={token}
                type="button"
                variant="ghost"
                size="xs"
                className="w-full justify-between"
                onClick={() => {
                  insert(token)
                  setOpen(false)
                }}
              >
                {row}
              </Button>
            ) : (
              <div
                key={token}
                className="flex h-6 items-center justify-between px-2"
              >
                {row}
              </div>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function insertToken(text: string, token: string) {
  if (/\(\d+[+-]\d*\)/.test(text)) return text.replace(/\(\d+[+-]\d*\)/, token)
  const dot = text.lastIndexOf('.')
  const split = dot > 0 ? dot : text.length
  return text.slice(0, split) + token + text.slice(split)
}

function FilenamePreview({ names }: { names: string[] }) {
  const { t } = useTranslation()
  const label = t('task.add.renamePreview', { count: names.length })
  const sample =
    names.length > 3 ? [names[0], names[1], names[names.length - 1]] : names
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className="flex w-full min-w-0 items-center gap-1 rounded-sm text-start hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="shrink-0">{label}</span>
        <ChevronDownIcon className="me-1 size-3 shrink-0" aria-hidden />
        <span className="truncate">
          {sample.map((name, index) => (
            <bdi key={name}>
              {index === 0
                ? ''
                : index === 2 && names.length > 3
                  ? ' … '
                  : ' · '}
              {name}
            </bdi>
          ))}
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={label}
        className="w-96 max-w-[calc(100vw-2rem)] p-3 text-xs"
      >
        <ol className="list-decimal space-y-1 ps-6 tabular-nums marker:text-muted-foreground">
          {names.map((name) => (
            <li key={name} className="wrap-anywhere">
              <bdi>{name}</bdi>
            </li>
          ))}
        </ol>
      </PopoverContent>
    </Popover>
  )
}

export function FilenameField({ batch }: { batch: BatchRename }) {
  const { t } = useTranslation()
  const id = useId()
  const switchId = useId()
  const hintId = useId()
  const {
    setValue,
    setFocus,
    formState: { isSubmitting },
  } = useFormContext<AddTaskFormValues>()
  const { field: filename } = useController<AddTaskFormValues, 'filename'>({
    name: 'filename',
  })
  const { field: rule } = useController<AddTaskFormValues, 'batchRenameRule'>({
    name: 'batchRenameRule',
  })
  const { available, on, names, error, pending } = batch
  const field = on ? rule : filename
  const disabled = !on && batch.singleDisabled
  const toggle = (checked: boolean) => {
    setValue('batchRenameEnabled', checked, { shouldDirty: true })
    if (checked) requestAnimationFrame(() => setFocus('batchRenameRule'))
  }
  const insert = (token: string) => {
    rule.onChange(insertToken(rule.value || filename.value || '', token))
    toggle(true)
  }
  return (
    <div className="@container/rename min-w-0">
      <div
        className={cn(
          'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 ps-3',
          available && '@min-[28rem]/rename:grid-cols-[auto_minmax(0,1fr)_auto]'
        )}
      >
        <div className="flex min-w-20 max-w-32 items-center gap-0.5 text-muted-foreground">
          <Label htmlFor={id} className="text-xs font-normal">
            {t('task.add.filename')}
          </Label>
          <FilenameHelp
            insert={available && !isSubmitting ? insert : undefined}
          />
        </div>
        <Input
          {...field}
          id={id}
          value={disabled ? '' : (field.value ?? '')}
          disabled={isSubmitting || disabled}
          aria-invalid={!!error}
          aria-describedby={on ? hintId : undefined}
          maxLength={on ? 512 : undefined}
          placeholder={
            on ? t('task.add.renameExample') : t('task.add.filenameAuto')
          }
          className="col-start-2 h-8 text-xs"
        />
        {available && (
          <div className="col-start-2 row-start-2 flex items-center justify-end gap-2 @min-[28rem]/rename:col-start-3 @min-[28rem]/rename:row-start-1">
            <Label htmlFor={switchId} className="text-xs font-normal">
              {t('task.add.batchRename')}
            </Label>
            <Switch
              id={switchId}
              size="sm"
              checked={on}
              onCheckedChange={toggle}
              disabled={isSubmitting}
            />
          </div>
        )}
        {on && (
          <div
            id={hintId}
            role="status"
            className="col-span-full min-w-0 text-xs text-muted-foreground @min-[28rem]/rename:col-start-2"
          >
            {error ? (
              <span className="text-destructive">
                {t(
                  error === 'invalid'
                    ? 'task.add.renameInvalid'
                    : 'task.add.renameUnavailable'
                )}
              </span>
            ) : names ? (
              <FilenamePreview names={names} />
            ) : pending ? (
              t('common.loading')
            ) : (
              <span dir="ltr" className="font-mono">
                (01+) → 01 · 02 · 03 …
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
