import { DirectoryPicker } from '@renderer/components/desktop-kit/directory-picker'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Label } from '@renderer/components/ui/label'
import type { BatchRename } from '@renderer/hooks/use-batch-rename'
import type { DownloadInputLine } from '@shared/lib/download-source-input'
import { classifyMediaUrl } from '@shared/lib/media-url'
import type { AddTaskFormValues, MediaBatch } from '@shared/schemas/add-task'
import { type ReactNode, useEffect, useId, useMemo } from 'react'
import { useController, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { AdvancedPanel } from './advanced-panel'
import { FilenameField } from './filename-field'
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

export function LinksTabPanel({
  batchRename,
  mediaBatch,
  advancedDefaultOpen = false,
  allowVideoPageOption = false,
  allowMagnetDownloadOption = false,
  preview,
}: {
  mediaBatch?: MediaBatch
  batchRename: BatchRename
  advancedDefaultOpen?: boolean
  allowVideoPageOption?: boolean
  allowMagnetDownloadOption?: boolean
  preview?: ReactNode
}) {
  const { t } = useTranslation()
  const { lines, hasMagnet } = batchRename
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
      {mediaBatch ? (
        <div className="rounded-lg bg-muted/50 px-3 py-2 text-xs">
          <p className="truncate text-sm font-medium" title={mediaBatch.title}>
            {mediaBatch.title}
          </p>
          <ul className="mt-1 max-h-32 overflow-y-auto text-muted-foreground">
            {mediaBatch.formats.map((row) => (
              <li key={row.key} className="truncate">
                {[
                  row.kind === 'video'
                    ? row.height
                      ? `${row.height}p`
                      : t('mediaDownloads.video')
                    : t('mediaDownloads.audio'),
                  row.ext.toUpperCase(),
                  row.videoCodec,
                  row.audioCodec,
                  row.fps && `${String(row.fps)} fps`,
                  row.bitrate && `${Math.round(row.bitrate)} kbps`,
                  row.language,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <UrlTextarea name="urls" autoFocus />
      )}
      {allowMagnetDownloadOption && hasMagnet && <MagnetDownloadOption />}
      {!mediaBatch && (
        <VideoPageOption enabled={allowVideoPageOption} lines={lines} />
      )}
      {preview}
      <FilenameField batch={batchRename} />
      <DirectoryPicker
        name="saveDir"
        variant="compact"
        showHistory
        prefixLabel={t('task.add.saveTo')}
        placeholder={t('task.add.saveDirEmpty')}
      />
      <AdvancedPanel defaultOpen={advancedDefaultOpen} />
    </div>
  )
}
