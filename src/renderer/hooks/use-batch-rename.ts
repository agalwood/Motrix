import { transport } from '@renderer/lib/transport'
import { analyzeDownloadInput } from '@shared/lib/download-source-input'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import {
  type BatchRenameResult,
  batchRenameInputSchema,
  batchRenameResultSchema,
} from '@shared/schemas/batch-rename'
import { useEffect, useMemo, useState } from 'react'
import { type UseFormReturn, useWatch } from 'react-hook-form'

interface Preview {
  fileKey: string
  rule: string
  result: BatchRenameResult
}

export function useBatchRename(
  form: UseFormReturn<AddTaskFormValues>,
  urls: string,
  active: boolean
) {
  const [enabled, draft, mediaBatch] = useWatch({
    control: form.control,
    name: ['batchRenameEnabled', 'batchRenameRule', 'mediaBatch'],
  })
  const lines = useMemo(() => analyzeDownloadInput(urls), [urls])
  const valid = lines.filter((line) => line.valid)
  const files = valid.filter((line) => !line.url.startsWith('magnet:?'))
  const [preview, setPreview] = useState<Preview>()
  const rule = draft?.trim() ?? ''
  const count = mediaBatch?.formats.length ?? files.length
  // Ignore edits to invalid lines, whitespace and magnets. Remaining files
  // must keep their original ordinals and request IDs after a partial retry.
  const fileKey = mediaBatch
    ? JSON.stringify(mediaBatch.formats.map((row) => row.key))
    : files.map((line) => line.url).join('\n')
  const current =
    preview?.fileKey === fileKey && preview.rule === rule
      ? preview.result
      : undefined
  const rawNames = current && 'names' in current ? current.names : undefined
  // A single template can cover multiple containers. Preview the actual
  // media extension for every row, including audio-only downloads.
  const names = mediaBatch
    ? rawNames?.map((name, index) => {
        const stem = name.replace(
          /\.(?:mp4|m4v|webm|mkv|mov|avi|ogv|flv|3gp|m4a|aac|opus|mp3|ogg|oga|wav|flac)$/i,
          ''
        )
        return `${stem}.${mediaBatch.formats[index].ext}`
      })
    : rawNames
  const available = count > 1
  const on = active && available && !!enabled

  // An open draft can outlive plugin enablement in another window. Retry
  // unavailable previews without replacing already accepted retry names.
  useEffect(() => {
    if (
      !on ||
      !current ||
      !('error' in current) ||
      current.error !== 'unavailable'
    )
      return
    const retry = () => setPreview(undefined)
    transport.on(Events.ContributionIndexChanged, retry)
    return () => transport.off(Events.ContributionIndexChanged, retry)
  }, [on, current])

  useEffect(() => {
    if (!enabled || !rule || !available) {
      setPreview(undefined)
      return
    }
    if (!active || current) return
    const input = batchRenameInputSchema.safeParse({ rule, count })
    if (!input.success) {
      setPreview({ fileKey, rule, result: { error: 'invalid' } })
      return
    }
    let stale = false
    const timer = setTimeout(async () => {
      try {
        const result = batchRenameResultSchema.parse(
          await transport.invoke(Commands.PreviewBatchRename, input.data)
        )
        if ('names' in result && result.names.length !== count)
          throw new Error('Unexpected preview size')
        if (!stale) setPreview({ fileKey, rule, result })
      } catch {
        if (!stale)
          setPreview({ fileKey, rule, result: { error: 'unavailable' } })
      }
    }, 160)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [enabled, active, available, fileKey, count, rule, current])

  // Only remove successful rows. Failed rows keep their original names and
  // request identities, including when a magnet conflict interrupts a batch.
  function removeCompleted(completed: Set<number>) {
    if (!completed.size || form.getValues('urls') !== urls) return
    const remaining = urls
      .split('\n')
      .filter((_, i) => !completed.has(i))
      .join('\n')
    if (on && names) {
      const kept = names.filter((_, i) => !completed.has(files[i].line))
      if (kept.length === 1) {
        form.setValue('filename', kept[0], { shouldDirty: true })
      }
      if (kept.length < 2) {
        form.setValue('batchRenameEnabled', false)
      } else {
        const remainingFiles = files.filter((line) => !completed.has(line.line))
        setPreview({
          fileKey: remainingFiles.map((line) => line.url).join('\n'),
          rule,
          result: { names: kept },
        })
      }
    }
    form.setValue('urls', remaining, {
      shouldDirty: true,
      shouldValidate: false,
    })
  }

  return {
    lines,
    hasMagnet: valid.length > count,
    canSubmit: valid.length > 0 && (!on || !!names),
    singleDisabled: valid.length > 0 && count !== 1,
    available,
    count,
    on,
    names: on ? names : undefined,
    error: on && current && 'error' in current ? current.error : undefined,
    pending: on && !!rule && !current,
    matches(values: AddTaskFormValues) {
      if (values.tab !== 'links') return true
      return (
        values.urls === urls &&
        (!available ||
          (!values.batchRenameEnabled && !on) ||
          (on &&
            !!values.batchRenameEnabled &&
            rule === values.batchRenameRule?.trim() &&
            !!names))
      )
    },
    removeCompleted,
  }
}

export type BatchRename = ReturnType<typeof useBatchRename>
