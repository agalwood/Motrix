import { Button } from '@renderer/components/ui/button'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from '@renderer/components/ui/combobox'
import type { MediaCatalog } from '@shared/schemas/media-selection'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

export function MediaSubtitleSelect({
  tracks,
  value,
  onChange,
  onOpen,
}: {
  tracks: MediaCatalog['subtitles']
  value: string[]
  onChange: (keys: string[]) => void
  onOpen?: () => void
}) {
  const { t, i18n } = useTranslation()
  const options = useMemo(() => {
    const languages = new Intl.DisplayNames([i18n.language || 'en'], {
      type: 'language',
      fallback: 'none',
    })
    return tracks.map((track) => {
      let localName: string | undefined
      try {
        localName = languages.of(track.language)
      } catch {
        /* Providers can use non-BCP47 track identifiers. */
      }
      const name =
        track.name === track.language && localName ? localName : track.name
      const source = t(
        track.automatic ? 'mediaPicker.automatic' : 'mediaPicker.manual'
      )
      const label = `${name} (${track.language}) ${source}`
      return {
        key: track.key,
        label,
        shortName: localName || name,
        search: [label, localName, track.name].join(' ').toLocaleLowerCase(),
      }
    })
  }, [tracks, t, i18n.language])
  const selected = options.filter((o) => value.includes(o.key))
  const summary = selected.length
    ? selected[0].shortName
    : t('mediaPicker.noSelection')
  return (
    <Combobox
      multiple
      items={options}
      value={selected}
      isItemEqualToValue={(a, b) => a.key === b.key}
      filter={(o, query) => o.search.includes(query.trim().toLocaleLowerCase())}
      itemToStringLabel={(o) => o.label}
      onValueChange={(next) => onChange(next.map((o) => o.key))}
      onOpenChange={(open) => {
        if (open) onOpen?.()
      }}
      disabled={!tracks.length}
    >
      <ComboboxTrigger
        aria-label={t('mediaPicker.subtitles')}
        data-testid="media-subtitle-select"
        className="flex h-6 min-w-0 max-w-full items-center gap-1 rounded-md bg-transparent px-1 text-start text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {selected.length > 0 && (
          <span className="shrink-0 text-muted-foreground">
            {t('mediaPicker.subtitles')}
          </span>
        )}
        <span
          className="min-w-0 max-w-36 truncate"
          title={selected.map((track) => track.label).join(', ') || summary}
        >
          {tracks.length ? summary : t('mediaPicker.noSubs')}
        </span>
        {selected.length > 1 && (
          <span className="shrink-0 text-xs text-muted-foreground">
            +{selected.length - 1}
          </span>
        )}
      </ComboboxTrigger>
      <ComboboxContent
        align="end"
        className="flex max-h-[min(18rem,var(--available-height))] w-72 max-w-[min(85vw,var(--available-width))] min-w-0 flex-col"
      >
        <ComboboxInput
          aria-label={t('mediaPicker.search')}
          placeholder={t('mediaPicker.search')}
          showTrigger={false}
          showClear
        />
        <ComboboxEmpty>{t('mediaPicker.noMatches')}</ComboboxEmpty>
        <ComboboxList className="min-h-0 flex-1 overflow-y-auto">
          {(o) => (
            <ComboboxItem key={o.key} value={o}>
              <span className="min-w-0 truncate" title={o.label}>
                {o.label}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
        {value.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0 justify-start rounded-none border-t"
            onClick={() => onChange([])}
          >
            {t('mediaPicker.noSelection')}
          </Button>
        )}
      </ComboboxContent>
    </Combobox>
  )
}
