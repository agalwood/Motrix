import { AudioIcon, VideoIcon } from '@renderer/components/icons'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
  ScrollBar,
} from '@renderer/components/ui/scroll-area'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@renderer/components/ui/tabs'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import { cn } from '@renderer/lib/utils'
import type { MediaFormat } from '@shared/schemas/media-format'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useMediaPage } from './store'

function quality(row: MediaFormat) {
  if (row.kind === 'audio')
    return row.bitrate ? `${Math.round(row.bitrate)} kbps` : '—'
  return row.height ? `${row.height}p` : '—'
}

function describeCodec(codec?: string) {
  if (!codec) return ''
  const base = codec.split('.')[0].toLowerCase()
  switch (base) {
    case 'avc1':
    case 'h264':
      return 'H.264'
    case 'hvc1':
    case 'hev1':
      return 'HEVC'
    case 'vp09':
    case 'vp9':
      return 'VP9'
    case 'av01':
      return 'AV1'
    case 'mp4a':
      return 'AAC'
    default:
      return base.toUpperCase()
  }
}

function toggle(row: MediaFormat) {
  useMediaPage.setState((state) => {
    if (state.submitting) return state
    const selected = state.selected.includes(row.key)
      ? state.selected.filter((k) => k !== row.key)
      : [...state.selected, row.key]
    return { selected, error: undefined, reselect: false }
  })
}

function FormatRows({
  kind,
  rows,
}: {
  kind: MediaFormat['kind']
  rows: MediaFormat[]
}) {
  const { t } = useTranslation()
  const { formatBytes } = useByteFormat()
  const selected = useMediaPage((s) => s.selected)
  const busy = useMediaPage((s) => s.submitting)
  const video = kind === 'video'
  const grid =
    'grid grid-cols-[1.25rem_minmax(2.75rem,1fr)_minmax(3rem,1fr)_minmax(6rem,1.25fr)] items-center gap-x-2 ps-2 pe-4 @lg:grid-cols-[1.25rem_minmax(4rem,1fr)_minmax(4rem,1fr)_minmax(5rem,1.5fr)_minmax(4rem,1fr)_minmax(5rem,1fr)] @lg:ps-3 @lg:pe-5'
  return (
    <ScrollArea className="min-h-0 min-w-0 flex-1 rounded-lg border">
      <ScrollAreaViewport className="overscroll-contain [scroll-padding-top:2.5rem]">
        <ScrollAreaContent style={{ minWidth: '100%' }}>
          <div
            aria-hidden
            className={cn(
              grid,
              'sticky top-0 z-10 border-b bg-background py-2 text-[11px] font-medium uppercase text-muted-foreground [&>span]:truncate'
            )}
          >
            <span />
            <span>
              {t(video ? 'mediaPicker.quality' : 'mediaDownloads.bitrate')}
            </span>
            <span>{t('mediaDownloads.format')}</span>
            <span className="hidden @lg:block">
              {t('mediaDownloads.codec')}
            </span>
            <span className="hidden @lg:block">
              {t(video ? 'mediaDownloads.fps' : 'settings.appearance.language')}
            </span>
            <span className="text-end">{t('mediaDownloads.size')}</span>
          </div>
          {rows.map((row, index) => {
            const checked = selected.includes(row.key)
            const entry =
              row.entry &&
              [`#${row.entry.index}`, row.entry.title]
                .filter(Boolean)
                .join(' · ')
            const firstInEntry =
              row.entry && row.entry.index !== rows[index - 1]?.entry?.index
            const codec = [
              describeCodec(row.videoCodec),
              describeCodec(row.audioCodec),
            ]
              .filter(Boolean)
              .join(' + ')
            const description = video
              ? [
                  row.videoOnly && t('mediaDownloads.videoOnly'),
                  row.language,
                  row.bitrate && `${Math.round(row.bitrate)} kbps`,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : ''
            const detail = video
              ? row.fps
                ? `${Number(row.fps.toFixed(2))} fps`
                : ''
              : row.language
            const size = row.size
              ? (row.approximate ? '≈ ' : '') + formatBytes(row.size)
              : '—'
            const exact = [row.videoCodec, row.audioCodec]
              .filter(Boolean)
              .join(' + ')
            return (
              <label
                htmlFor={row.key}
                key={row.key}
                className={cn(
                  grid,
                  'min-h-10 cursor-pointer border-b py-2 text-xs tabular-nums last:border-b-0 hover:bg-muted/50 has-focus-visible:bg-accent',
                  checked && 'bg-accent/50',
                  busy && 'cursor-default'
                )}
              >
                {firstInEntry && (
                  <span
                    className="col-span-full truncate pb-0.5 font-medium"
                    title={entry}
                  >
                    <bdi>{entry}</bdi>
                  </span>
                )}
                <Checkbox
                  id={row.key}
                  disabled={busy}
                  checked={checked}
                  onCheckedChange={() => toggle(row)}
                  aria-label={[
                    entry,
                    quality(row),
                    row.ext,
                    exact,
                    detail,
                    description,
                    size,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                />
                <span className="truncate font-medium">{quality(row)}</span>
                <span className="truncate">{row.ext.toUpperCase()}</span>
                <span
                  className="hidden min-w-0 @lg:block"
                  title={[exact, description].filter(Boolean).join(' · ')}
                >
                  <span className="block truncate">{codec || '—'}</span>
                  {description && (
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {description}
                    </span>
                  )}
                </span>
                <span className="hidden truncate @lg:block">
                  {detail || '—'}
                </span>
                <span
                  title={
                    row.approximate ? t('mediaDownloads.estimated') : undefined
                  }
                  className="truncate text-end"
                >
                  {size}
                </span>
                <span className="col-span-3 col-start-2 text-muted-foreground @lg:hidden">
                  {[codec, detail, description].filter(Boolean).join(' · ')}
                </span>
              </label>
            )
          })}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollArea>
  )
}

export function FormatList({
  formats,
  notice,
}: {
  formats: MediaFormat[]
  notice?: ReactNode
}) {
  const { t } = useTranslation()
  const kind = useMediaPage((s) => s.kind)
  const selected = useMediaPage((s) => s.selected)
  const sections = (
    [
      { id: 'video', label: t('mediaDownloads.video'), icon: VideoIcon },
      { id: 'audio', label: t('mediaDownloads.audio'), icon: AudioIcon },
    ] as const
  )
    .map((item) => ({
      ...item,
      rows: formats.filter((row) => row.kind === item.id),
    }))
    .filter((item) => item.rows.length)
  return (
    <Tabs
      value={
        sections.some((section) => section.id === kind) ? kind : sections[0]?.id
      }
      onValueChange={(v) => {
        if (v === 'video' || v === 'audio') useMediaPage.setState({ kind: v })
      }}
      className="@container min-h-0 flex-1 gap-3"
    >
      <div className="flex shrink-0 items-center justify-between gap-2">
        <TabsList
          aria-label={t('mediaDownloads.results')}
          className="min-w-0 max-w-full bg-tab-background"
        >
          {sections.map(({ id, label, icon: Icon, rows }) => {
            const count = rows.filter((row) =>
              selected.includes(row.key)
            ).length
            return (
              <TabsTrigger
                key={id}
                value={id}
                className="min-w-0 flex-initial gap-1 @md:gap-1.5"
              >
                <Icon
                  aria-hidden
                  className={cn(
                    'hidden @sm:inline',
                    id === 'video' ? 'text-blue-500' : 'text-violet-500'
                  )}
                />
                <span className="truncate">{label}</span>
                <bdi
                  dir="ltr"
                  className="shrink-0 text-xs text-muted-foreground tabular-nums"
                >
                  {count ? `${count}/` : ''}
                  {rows.length}
                </bdi>
              </TabsTrigger>
            )
          })}
        </TabsList>
        {notice}
      </div>
      {sections.map(({ id, rows }) => (
        <TabsContent
          key={id}
          value={id}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <FormatRows kind={id} rows={rows} />
        </TabsContent>
      ))}
    </Tabs>
  )
}
