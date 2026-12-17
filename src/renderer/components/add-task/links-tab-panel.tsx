import { DirectoryPicker } from '@renderer/components/desktop-kit/directory-picker'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import {
  analyzeDownloadInput,
  type DownloadInputLine,
} from '@shared/lib/download-source-input'
import { classifyMediaUrl } from '@shared/lib/media-url'
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import { type ReactNode, useEffect, useId, useMemo } from 'react'
import { useController, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { AdvancedPanel } from './advanced-panel'
import { UrlTextarea } from './url-textarea'

const noPages: string[] = []
function VideoPageOption({
  enabled,
  lines,
}: {
  enabled: boolean
  lines: DownloadInputLine[]
}) {
  const { t } = useTranslation()
  const id = useId()
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  const { field } = useController<AddTaskFormValues, 'parseAsVideoUrls'>({
    name: 'parseAsVideoUrls',
  })
  const selected = field.value ?? noPages
  const pages = useMemo(
    () =>
      enabled
        ? [
            ...new Set(
              lines.flatMap((line) =>
                line.valid &&
                /^https?:\/\//i.test(line.url) &&
                classifyMediaUrl(line.url) === 'unknown'
                  ? [line.url]
                  : []
              )
            ),
          ]
        : [],
    [enabled, lines]
  )
  useEffect(() => {
    const kept = selected.filter((url) => pages.includes(url))
    if (kept.length !== selected.length) field.onChange(kept)
  }, [selected, pages, field.onChange])
  if (tab !== 'links' || !pages.length) return null
  const single = lines.length === 1
  const controls = pages.map((page, index) => (
    <div key={page} className="flex min-w-0 items-center gap-2">
      <Checkbox
        id={id + index}
        checked={selected.includes(page)}
        onCheckedChange={(checked) =>
          field.onChange(
            checked
              ? [...selected, page]
              : selected.filter((url) => url !== page)
          )
        }
      />
      <Label htmlFor={id + index} title={page} className="min-w-0 truncate">
        {single ? t('task.add.parseAsVideo') : page}
      </Label>
    </div>
  ))
  return single ? (
    <div className="space-y-1">
      {controls}
      <p className="ms-6 text-xs text-muted-foreground">
        {t('task.add.parseAsVideoDesc')}
      </p>
    </div>
  ) : (
    <details className="text-sm">
      <summary className="cursor-pointer">{t('task.add.parseAsVideo')}</summary>
      <div className="mt-2 max-h-32 space-y-2 overflow-y-auto">{controls}</div>
    </details>
  )
}

function MagnetDownloadOption() {
  const { t } = useTranslation()
  const id = useId()
  const { field } = useController<AddTaskFormValues, 'downloadAllMagnetFiles'>({
    name: 'downloadAllMagnetFiles',
  })
  return (
    <div className="flex items-center gap-2">
      <Checkbox
        id={id}
        checked={field.value === true}
        onCheckedChange={field.onChange}
      />
      <Label htmlFor={id}>{t('task.add.downloadAllMagnetFiles')}</Label>
    </div>
  )
}

function FilenameField({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation()
  const id = useId()
  const { field } = useController<AddTaskFormValues, 'filename'>({
    name: 'filename',
  })
  return (
    <div className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-center gap-3 ps-3">
      <Label htmlFor={id} className="text-xs font-normal text-muted-foreground">
        {t('task.add.filename')}
      </Label>
      <Input
        {...field}
        id={id}
        value={field.value ?? ''}
        disabled={disabled}
        placeholder={t('task.add.filenameAuto')}
        className="h-8 text-xs"
      />
    </div>
  )
}

export function LinksTabPanel({
  advancedDefaultOpen = false,
  allowVideoPageOption = false,
  allowMagnetDownloadOption = false,
  preview,
}: {
  advancedDefaultOpen?: boolean
  allowVideoPageOption?: boolean
  allowMagnetDownloadOption?: boolean
  preview?: ReactNode
}) {
  const { t } = useTranslation()
  const urls = useWatch<AddTaskFormValues, 'urls'>({ name: 'urls' })
  const lines = useMemo(() => analyzeDownloadInput(urls ?? ''), [urls])
  const validLinks = lines.filter((line) => line.valid)
  const hasMagnet = validLinks.some((line) => line.url.startsWith('magnet:?'))
  const requestOptions = useWatch<AddTaskFormValues, 'legacyRequestOptions'>({
    name: 'legacyRequestOptions',
  })
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      {requestOptions !== undefined && (
        <Alert>
          <AlertDescription className="space-y-1 text-xs">
            <p>{t('legacyImport.requestSettingsDescription')}</p>
            {requestOptions.length > 0 && (
              <p className="break-words">
                {t('legacyImport.requestOptions', {
                  options: requestOptions.join(', '),
                })}
              </p>
            )}
            {requestOptions.some(
              (name) =>
                [
                  'load-cookies',
                  'http-user',
                  'http-passwd',
                  'no-netrc',
                ].includes(name) || name.includes('proxy')
            ) && <p>{t('legacyImport.requestSettingsHelp')}</p>}
          </AlertDescription>
        </Alert>
      )}
      <UrlTextarea name="urls" autoFocus />
      {allowMagnetDownloadOption && hasMagnet && <MagnetDownloadOption />}
      <VideoPageOption enabled={allowVideoPageOption} lines={lines} />
      {preview}
      <DirectoryPicker
        name="saveDir"
        variant="compact"
        showHistory
        prefixLabel={t('task.add.saveTo')}
        placeholder={t('task.add.saveDirEmpty')}
      />
      <FilenameField disabled={hasMagnet || validLinks.length > 1} />
      <AdvancedPanel defaultOpen={advancedDefaultOpen} />
    </div>
  )
}
