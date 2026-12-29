import { DirectoryPicker } from '@renderer/components/desktop-kit/directory-picker'
import {
  CheckIcon,
  ChevronDownIcon,
  VideoIcon,
} from '@renderer/components/icons'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Label } from '@renderer/components/ui/label'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { Toggle } from '@renderer/components/ui/toggle'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import type { BatchRename } from '@renderer/hooks/use-batch-rename'
import type { DownloadInputLine } from '@shared/lib/download-source-input'
import { mediaLinkIntent } from '@shared/lib/media-url'
import type { AddTaskFormValues, MediaBatch } from '@shared/schemas/add-task'
import { type ReactNode, useEffect, useId, useMemo } from 'react'
import { useController, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { AdvancedPanel } from './advanced-panel'
import { FilenameField } from './filename-field'
import { UrlTextarea } from './url-textarea'

const noOverrides: Record<string, boolean> = {}
function MediaLinkOption({
  enabled,
  autoDetect,
  lines,
}: {
  enabled: boolean
  autoDetect: boolean
  lines: DownloadInputLine[]
}) {
  const { t } = useTranslation()
  const id = useId()
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  const { field } = useController<AddTaskFormValues, 'mediaLinkOverrides'>({
    name: 'mediaLinkOverrides',
  })
  const overrides = field.value ?? noOverrides
  const links = useMemo(() => {
    const result = new Map<string, boolean>()
    if (enabled)
      for (const line of lines) {
        if (!line.valid || result.has(line.url)) continue
        const intent = mediaLinkIntent(
          line.url,
          autoDetect,
          overrides[line.url]
        )
        if (intent !== null) result.set(line.url, intent !== 'off')
      }
    return result
  }, [enabled, lines, autoDetect, overrides])
  useEffect(() => {
    const retained = Object.entries(overrides).filter(([url]) => links.has(url))
    if (retained.length !== Object.keys(overrides).length)
      field.onChange(Object.fromEntries(retained))
  }, [links, overrides, field.onChange])
  if (tab !== 'links' || !links.size) return null
  const pages = [...links.keys()]
  const count = pages.filter((page) => links.get(page)).length
  const label = t('task.add.parseAsVideo')
  const controlClass =
    '-my-1 -me-1.5 h-6 min-w-0 max-w-full gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground data-pressed:bg-accent data-pressed:text-accent-foreground'
  const toggle = (page: string, checked: boolean) =>
    field.onChange({ ...overrides, [page]: checked })
  if (lines.length === 1) {
    const pressed = count > 0
    const Icon = pressed ? CheckIcon : VideoIcon
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Toggle
              type="button"
              size="sm"
              className={controlClass}
              pressed={pressed}
              onPressedChange={(checked) => toggle(pages[0], checked)}
            />
          }
        >
          <Icon aria-hidden className="size-3.5" />
          <span className="truncate">{label}</span>
        </TooltipTrigger>
        <TooltipContent align="end">
          {t('task.add.parseAsVideoDesc')}
        </TooltipContent>
      </Tooltip>
    )
  }
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={controlClass}
            data-pressed={count ? '' : undefined}
          />
        }
      >
        <VideoIcon aria-hidden className="size-3.5" />
        <span className="truncate">{label}</span>
        {count > 0 && (
          <span className="tabular-nums">
            {count}/{pages.length}
          </span>
        )}
        <ChevronDownIcon aria-hidden className="size-3" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={label}
        className="max-h-60 w-80 max-w-[calc(100vw-2rem)] p-1"
      >
        {pages.map((page, index) => (
          <Label
            key={page}
            htmlFor={id + index}
            className="flex min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 py-2 text-xs font-normal hover:bg-accent focus-within:bg-accent"
          >
            <Checkbox
              id={id + index}
              checked={links.get(page)}
              onCheckedChange={(checked) => toggle(page, checked)}
            />
            <bdi dir="ltr" title={page} className="min-w-0 truncate">
              {page}
            </bdi>
          </Label>
        ))}
      </PopoverContent>
    </Popover>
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
  autoDetectMediaLinks = true,
  allowMagnetDownloadOption = false,
  preview,
}: {
  mediaBatch?: MediaBatch
  batchRename: BatchRename
  advancedDefaultOpen?: boolean
  allowVideoPageOption?: boolean
  autoDetectMediaLinks?: boolean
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
                  row.entry && `#${row.entry.index}`,
                  row.kind === 'video'
                    ? row.height
                      ? `${row.height}p`
                      : t('mediaDownloads.video')
                    : t('mediaDownloads.audio'),
                  row.ext.toUpperCase(),
                  row.videoCodec,
                  row.audioCodec,
                  row.videoOnly && t('mediaDownloads.videoOnly'),
                  row.fps && `${String(row.fps)} fps`,
                  row.bitrate && `${Math.round(row.bitrate)} kbps`,
                  row.language,
                  row.entry?.title,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <UrlTextarea
          name="urls"
          autoFocus
          footerAction={
            <MediaLinkOption
              enabled={allowVideoPageOption}
              autoDetect={autoDetectMediaLinks}
              lines={lines}
            />
          }
        />
      )}
      {allowMagnetDownloadOption && hasMagnet && <MagnetDownloadOption />}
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
