import {
  BatchRenameIcon,
  HelpIcon,
  RevealIcon,
} from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@renderer/components/ui/input-group'
import { Label } from '@renderer/components/ui/label'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { Toggle } from '@renderer/components/ui/toggle'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import type { BatchRename } from '@renderer/hooks/use-batch-rename'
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

function FilenamePreview({ batch }: { batch: BatchRename }) {
  const { t } = useTranslation()
  const { names, pending, count } = batch
  const label = t('task.add.renamePreview', { count })
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        aria-label={label}
        disabled={!names && !pending}
        render={<InputGroupButton size="icon-xs" variant="ghost" />}
      >
        {pending ? <Spinner aria-hidden /> : <RevealIcon aria-hidden />}
      </PopoverTrigger>
      {(names || pending) && (
        <PopoverContent
          align="end"
          aria-label={label}
          className="w-80 max-w-[calc(100vw-2rem)] space-y-2 p-3 text-xs"
        >
          <p className="font-medium">{label}</p>
          {names ? (
            <ol className="list-decimal space-y-1 ps-6 tabular-nums marker:text-muted-foreground">
              {names.map((name) => (
                <li key={name} className="wrap-anywhere">
                  <bdi>{name}</bdi>
                </li>
              ))}
            </ol>
          ) : (
            <p role="status">{t('common.loading')}</p>
          )}
        </PopoverContent>
      )}
    </Popover>
  )
}

export function FilenameField({ batch }: { batch: BatchRename }) {
  const { t } = useTranslation()
  const id = useId()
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
  const { available, on, error } = batch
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
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 ps-3">
        <div className="flex min-w-20 max-w-32 items-center gap-0.5 text-muted-foreground">
          <Label htmlFor={id} className="text-xs font-normal">
            {t('task.add.filename')}
          </Label>
          <FilenameHelp
            insert={available && !isSubmitting ? insert : undefined}
          />
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <InputGroup className="h-8 flex-1">
            <InputGroupInput
              {...field}
              id={id}
              value={disabled ? '' : (field.value ?? '')}
              disabled={isSubmitting || disabled}
              aria-invalid={!!error}
              aria-describedby={error ? hintId : undefined}
              maxLength={on ? 512 : undefined}
              placeholder={
                on ? t('task.add.renameExample') : t('task.add.filenameAuto')
              }
              className="h-8 text-xs"
            />
            {on && (
              <InputGroupAddon align="inline-end">
                <FilenamePreview batch={batch} />
              </InputGroupAddon>
            )}
          </InputGroup>
          {available && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    size="sm"
                    variant="outline"
                    aria-label={t('task.add.batchRename')}
                    pressed={on}
                    onPressedChange={toggle}
                    disabled={isSubmitting}
                    className="size-8 shrink-0 text-muted-foreground data-pressed:border-primary data-pressed:bg-primary data-pressed:text-primary-foreground"
                  />
                }
              >
                <BatchRenameIcon aria-hidden />
              </TooltipTrigger>
              <TooltipContent>{t('task.add.batchRename')}</TooltipContent>
            </Tooltip>
          )}
        </div>
        {error && (
          <p
            id={hintId}
            role="status"
            className="col-span-full min-w-0 text-xs text-destructive @min-[28rem]/rename:col-start-2"
          >
            {t(
              error === 'invalid'
                ? 'task.add.renameInvalid'
                : 'task.add.renameUnavailable'
            )}
          </p>
        )}
      </div>
    </div>
  )
}
