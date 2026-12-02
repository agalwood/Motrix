import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { formatDurationHMS } from '@renderer/lib/format'
import type { MediaCatalog, MediaChoice } from '@shared/schemas/media-selection'
import { type ReactNode, useState } from 'react'
import './media-cover.css'
import { useTranslation } from 'react-i18next'
import { MediaSubtitleSelect } from './media-subtitle-select'

export function MediaCover({
  src,
  loading,
  duration,
}: {
  src?: string
  loading: boolean
  duration?: number
}) {
  const [result, setResult] = useState<{ src: string; ok: boolean } | null>(
    null
  )
  const settled = Boolean(src && result?.src === src)
  const shimmer = src ? !settled : loading
  return (
    <div
      data-slot="media-cover"
      data-loading={shimmer || undefined}
      className="relative isolate aspect-video w-[6.5rem] shrink-0 overflow-hidden rounded-md bg-muted sm:w-[7.5rem]"
    >
      {src && (!settled || result?.ok) && (
        <img
          key={src}
          alt=""
          data-testid="media-cover"
          src={src}
          className={
            settled
              ? 'size-full object-cover'
              : 'invisible size-full object-cover'
          }
          onLoad={async (event) => {
            const image = event.currentTarget
            try {
              await image.decode()
              if (image.isConnected) setResult({ src, ok: true })
            } catch {
              if (image.isConnected) setResult({ src, ok: false })
            }
          }}
          onError={() => setResult({ src, ok: false })}
        />
      )}
      {duration ? (
        <span className="absolute bottom-1 end-1 rounded bg-black/70 px-1 text-[10px] leading-4 font-medium tabular-nums text-white">
          {formatDurationHMS(duration)}
        </span>
      ) : null}
    </div>
  )
}

export function MediaCard({
  catalog,
  loadingCover = false,
  url,
  batch,
  status,
  children,
}: {
  catalog?: MediaCatalog
  loadingCover?: boolean
  url: string
  batch?: {
    items: { value: string; label: string }[]
    value: string
    select: (key: string) => void
  }
  status?: string
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const host = new URL(url).hostname.replace(/^www\./, '')
  const title = catalog?.title || host
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-lg bg-muted/45 p-2.5">
      <MediaCover
        key={url}
        src={catalog?.cover}
        loading={loadingCover}
        duration={catalog?.duration}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
          <span className="truncate" title={url}>
            {host}
          </span>
          {status && (
            <span className="ms-auto truncate tabular-nums" title={status}>
              {status}
            </span>
          )}
          {batch && (
            <span className="shrink-0 tabular-nums">
              {batch.items.findIndex((i) => i.value === batch.value) + 1} /{' '}
              {batch.items.length}
            </span>
          )}
        </div>
        {batch ? (
          <Select
            items={batch.items}
            value={batch.value}
            onValueChange={(v) => {
              if (v) batch.select(v)
            }}
          >
            <SelectTrigger
              aria-label={t('task.add.filterBy.video')}
              size="sm"
              className="-ms-1 max-w-full min-w-0 justify-start gap-1 border-0 bg-transparent px-1 py-0 text-sm font-semibold shadow-none hover:bg-accent data-[size=sm]:h-6 dark:bg-transparent"
            >
              <SelectValue className="min-w-0 truncate" title={title}>
                {title}
              </SelectValue>
            </SelectTrigger>
            <SelectContent
              position="popper"
              align="start"
              className="max-w-[min(26rem,85vw)]"
            >
              {batch.items.map((i) => (
                <SelectItem key={i.value} value={i.value}>
                  <span className="truncate">{i.label}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <p className="truncate text-sm font-semibold leading-6" title={title}>
            {title}
          </p>
        )}
        {children}
      </div>
    </div>
  )
}
export function MediaOptions({
  catalog,
  choice,
  edit,
  hold,
}: {
  catalog: MediaCatalog
  choice: MediaChoice
  edit: (next: MediaChoice) => void
  hold?: () => void
}) {
  const { t } = useTranslation()
  const sources = catalog.sources?.length ? catalog.sources : undefined
  const items = sources
    ? sources.map((source) => ({
        value: `source:${source.id}`,
        label: source.label,
      }))
    : catalog.heights.map((height) => ({
        value: String(height),
        label: `${height}p`,
      }))
  const defaultLabel = sources?.find(
    (source) => source.id === catalog.defaultSourceId
  )?.label
  return (
    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Select
        value={
          choice.sourceId && sources
            ? `source:${choice.sourceId}`
            : choice.height !== null && !sources
              ? String(choice.height)
              : catalog.defaultAvailable === false
                ? null
                : 'default'
        }
        onOpenChange={(open) => {
          if (open) hold?.()
        }}
        items={[
          { value: 'default', label: t('mediaPicker.default') },
          ...items,
        ]}
        onValueChange={(v) => {
          if (!v) return
          edit({
            subtitles: choice.subtitles,
            ...(v.startsWith('source:') && sources
              ? { sourceId: v.slice('source:'.length), height: null }
              : { height: v === 'default' ? null : Number(v) }),
          })
        }}
      >
        <SelectTrigger
          size="sm"
          className="-ms-1 min-w-0 max-w-full gap-1 border-0 px-1 py-0 text-xs shadow-none hover:bg-accent data-[size=sm]:h-6 dark:bg-transparent"
          aria-label={t('mediaPicker.quality')}
        >
          <span className="text-muted-foreground">
            {t('mediaPicker.quality')}
          </span>
          <SelectValue placeholder={t('mediaPicker.defaultUnavailable')} />
        </SelectTrigger>
        <SelectContent position="popper" align="end">
          <SelectItem
            value="default"
            disabled={catalog.defaultAvailable === false}
          >
            {t('mediaPicker.default')}
            {defaultLabel
              ? ` (${defaultLabel})`
              : catalog.defaultHeight
                ? ` (${catalog.defaultHeight}p)`
                : ''}
          </SelectItem>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <MediaSubtitleSelect
        tracks={catalog.subtitles}
        value={choice.subtitles}
        onOpen={hold}
        onChange={(subtitles) => edit({ ...choice, subtitles })}
      />
    </div>
  )
}

export function isMediaQualityChoiceAvailable(
  catalog: MediaCatalog,
  choice: MediaChoice
) {
  if (choice.sourceId)
    return (
      catalog.sources?.some((source) => source.id === choice.sourceId) === true
    )
  if (choice.height !== null)
    return !catalog.sources?.length && catalog.heights.includes(choice.height)
  return catalog.defaultAvailable !== false
}
