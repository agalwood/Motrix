// biome-ignore-all lint/a11y/useSemanticElements: the keyboard grid needs role="grid" on its scroll box
import { RetryIcon } from '@renderer/components/icons'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { cn } from '@renderer/lib/utils'
import { searchYtdlp } from '@renderer/lib/ytdlp-search'
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import type { YtdlpRow, YtdlpSearchResult } from '@shared/schemas/ytdlp'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { MediaSubtitleSelect } from './media-subtitle-select'
import { YtdlpSummary } from './ytdlp-summary'

// Temporary until the form schema gets a real 'ytdlp' tab value.
export const isYtdlpTab = (tab: unknown): boolean => tab === 'ytdlp'

/** What is ticked now. The form sends this to the download command. */
export interface YtdlpSelection {
  searchId: string
  mode: 'mp4' | 'webm'
  rowIds: string[]
  /** Keys of the chosen subtitle tracks (at most 2). */
  subtitles?: string[]
}

const ERROR_KEYS = {
  'no-path': 'task.add.ytdlp.errors.noPath',
  'not-found': 'task.add.ytdlp.errors.notFound',
  'bad-url': 'task.add.ytdlp.errors.badUrl',
  proxy: 'task.add.ytdlp.errors.proxy',
  timeout: 'task.add.ytdlp.errors.timeout',
  failed: 'task.add.ytdlp.errors.failed',
} as const

type Done = Extract<YtdlpSearchResult, { ok: true }>

type Phase =
  | { name: 'idle' }
  | { name: 'searching' }
  | { name: 'done'; data: Done }
  | { name: 'error'; reason: keyof typeof ERROR_KEYS; message?: string }

const NO_ROWS: YtdlpRow[] = []

function firstHttpLink(text: string | undefined): string {
  for (const line of (text ?? '').split('\n')) {
    const candidate = line.trim()
    try {
      const u = new URL(candidate)
      if (u.protocol === 'http:' || u.protocol === 'https:') return candidate
    } catch {
      // not a link
    }
  }
  return ''
}

// Same rounding as cli.js: 1 MB = 1024 KB.
function formatSize1024(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function YtdlpTabPanel({
  onSelectionChange,
}: {
  onSelectionChange?: (selection: YtdlpSelection | null) => void
}) {
  const { t } = useTranslation()
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  const urls = useWatch<AddTaskFormValues, 'urls'>({ name: 'urls' })
  const link = firstHttpLink(urls)
  const { setValue } = useFormContext<AddTaskFormValues>()
  const preRowId = useWatch({ name: 'ytdlpRowId' as never }) as unknown as
    | string
    | undefined
  const preMode = useWatch({ name: 'ytdlpMode' as never }) as unknown as
    | 'mp4'
    | 'webm'
    | undefined
  const preselectRef = useRef<{ rowId: string; mode?: 'mp4' | 'webm' } | null>(
    null
  )
  const [draft, setDraft] = useState('')
  const [phase, setPhase] = useState<Phase>({ name: 'idle' })
  const [mode, setMode] = useState<'mp4' | 'webm'>('mp4')
  const [ticked, setTicked] = useState<Set<string>>(() => new Set())
  const [activeId, setActiveId] = useState<string | null>(null)
  const [subKeys, setSubKeys] = useState<string[]>([])
  const requestRef = useRef(0)
  const autoLinkRef = useRef('')
  const tableRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>())

  const runSearch = useCallback(async (url: string) => {
    const id = ++requestRef.current
    const pre = preselectRef.current
    preselectRef.current = null
    setPhase({ name: 'searching' })
    try {
      const result = await searchYtdlp(url)
      if (id !== requestRef.current) return
      if (result.ok) {
        setMode(
          result.mp4.length === 0 && result.webm.length > 0 ? 'webm' : 'mp4'
        )
        setTicked(new Set())
        setSubKeys([])
        setActiveId(result.mp4[0]?.id ?? result.audio[0]?.id ?? null)
        setPhase({ name: 'done', data: result })
        if (pre) {
          const inMp4 = result.mp4.some((r) => r.id === pre.rowId)
          const inWebm = result.webm.some((r) => r.id === pre.rowId)
          const inAudio = result.audio.some((r) => r.id === pre.rowId)
          if (inMp4 || inWebm || inAudio) {
            if (pre.mode === 'webm' && inWebm) setMode('webm')
            else if (inMp4) setMode('mp4')
            setTicked(new Set([pre.rowId]))
            setActiveId(pre.rowId)
          }
        }
      } else {
        setPhase({
          name: 'error',
          reason: result.reason,
          message: result.message,
        })
      }
    } catch {
      if (id !== requestRef.current) return
      setPhase({ name: 'error', reason: 'failed' })
    }
  }, [])

  // Redownload: search the saved link and tick the saved row, once.
  useEffect(() => {
    if (!preRowId || !link) return
    preselectRef.current = {
      rowId: preRowId,
      ...(preMode ? { mode: preMode } : {}),
    }
    autoLinkRef.current = link
    setDraft(link)
    setValue('ytdlpRowId' as never, undefined as never, { shouldDirty: false })
    setValue('ytdlpMode' as never, undefined as never, { shouldDirty: false })
    void runSearch(link)
  }, [preRowId, preMode, link, runSearch, setValue])

  // Opening the tab with a link already in the form searches it once.
  useEffect(() => {
    if (!isYtdlpTab(tab) || !link || link === autoLinkRef.current) return
    autoLinkRef.current = link
    setDraft(link)
    void runSearch(link)
  }, [tab, link, runSearch])

  const done = phase.name === 'done' ? phase.data : null
  const videoRows = done ? (mode === 'webm' ? done.webm : done.mp4) : NO_ROWS
  const audioRows = done ? done.audio : NO_ROWS
  const navRows = useMemo(
    () => [...videoRows, ...audioRows],
    [videoRows, audioRows]
  )
  const activeRowId = navRows.some((r) => r.id === activeId)
    ? activeId
    : (navRows[0]?.id ?? null)
  const showSize = Boolean(done?.youtube)
  const canSwitch = Boolean(
    done?.youtube && done.mp4.length > 0 && done.webm.length > 0
  )

  // Tell the form what is ticked (null when nothing is).
  useEffect(() => {
    if (!done) {
      onSelectionChange?.(null)
      return
    }
    const rowIds = navRows.filter((r) => ticked.has(r.id)).map((r) => r.id)
    onSelectionChange?.(
      rowIds.length > 0
        ? { searchId: done.searchId, mode, rowIds, subtitles: subKeys }
        : null
    )
  }, [done, navRows, ticked, mode, subKeys, onSelectionChange])

  // Put the keyboard on the table when a search ends or the tab opens.
  // preventScroll: while the window is still growing, a normal focus would
  // scroll the whole form and the user would see it slide.
  useEffect(() => {
    if (isYtdlpTab(tab) && phase.name === 'done')
      tableRef.current?.focus({ preventScroll: true })
  }, [tab, phase])
  useEffect(() => {
    if (phase.name === 'done') tableRef.current?.focus({ preventScroll: true })
  }, [phase])

  // Keep the active row inside the table box. This moves only the table box.
  // scrollIntoView would also move the whole form while the window grows.
  useEffect(() => {
    if (!activeRowId) return
    const box = tableRef.current
    const row = rowRefs.current.get(activeRowId)
    if (!box || !row) return
    const boxRect = box.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const headerHeight = 36
    if (rowRect.top < boxRect.top + headerHeight) {
      box.scrollTop -= boxRect.top + headerHeight - rowRect.top
    } else if (rowRect.bottom > boxRect.bottom) {
      box.scrollTop += rowRect.bottom - boxRect.bottom
    }
  }, [activeRowId])

  const searching = phase.name === 'searching'
  const startSearch = () => {
    const value = draft.trim()
    if (value && !searching) void runSearch(value)
  }

  // At most 2 subtitle tracks. A third pick drops the oldest one.
  const pickSubtitles = (keys: string[]) => {
    if (keys.length <= 2) {
      setSubKeys(keys)
      return
    }
    const kept = keys.filter((k) => subKeys.includes(k))
    const added = keys.filter((k) => !subKeys.includes(k))
    setSubKeys([...kept, ...added].slice(-2))
  }

  const toggle = (id: string) =>
    setTicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const onTableKeyDown = (e: React.KeyboardEvent) => {
    // Ctrl+Enter belongs to the download.
    if (e.ctrlKey || e.metaKey || e.altKey || navRows.length === 0) return
    const index = Math.max(
      0,
      navRows.findIndex((r) => r.id === activeRowId)
    )
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveId(navRows[Math.min(index + 1, navRows.length - 1)]?.id ?? null)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveId(navRows[Math.max(index - 1, 0)]?.id ?? null)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const row = navRows[index]
      if (row) toggle(row.id)
    }
  }

  const qualityText = (row: YtdlpRow) =>
    row.kind === 'audio'
      ? t('task.add.ytdlp.audioOnly')
      : row.height
        ? `${row.height}p`
        : t('task.add.ytdlp.bestAvailable')

  const sizeText = (row: YtdlpRow) =>
    row.size ? `${row.sizeExact ? '' : '~'}${formatSize1024(row.size)}` : '—'

  const renderRow = (row: YtdlpRow) => {
    const isTicked = ticked.has(row.id)
    return (
      <tr
        key={row.id}
        id={`ytdlp-row-${row.id}`}
        ref={(el) => {
          if (el) rowRefs.current.set(row.id, el)
          else rowRefs.current.delete(row.id)
        }}
        aria-selected={isTicked}
        onClick={() => {
          setActiveId(row.id)
          toggle(row.id)
          tableRef.current?.focus()
        }}
        className={cn(
          'scroll-mt-9 cursor-pointer border-b border-border/50 text-xs',
          row.id === activeRowId && 'bg-accent'
        )}
      >
        <td className="w-8 px-2 py-1.5">
          <span
            className={cn(
              'flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input',
              isTicked && 'border-primary bg-primary text-primary-foreground'
            )}
          >
            <span className="sr-only">{t('task.add.ytdlp.select')}</span>
            {isTicked && (
              <svg
                viewBox="0 0 16 16"
                className="size-3"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <title>{t('task.add.ytdlp.select')}</title>
                <path d="M3 8.5l3.2 3.2L13 4.5" />
              </svg>
            )}
          </span>
        </td>
        <td className="px-2 py-1.5">{qualityText(row)}</td>
        <td className="px-2 py-1.5">{row.codec}</td>
        {showSize && (
          <td className="px-2 py-1.5 text-right tabular-nums">
            {sizeText(row)}
          </td>
        )}
      </tr>
    )
  }

  // Same column widths in the video box and the audio box.
  const columns = (
    <colgroup>
      <col className="w-8" />
      <col className="w-[28%]" />
      <col />
      {showSize && <col className="w-24" />}
    </colgroup>
  )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex gap-2">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
              e.preventDefault()
              startSearch()
            }
          }}
          data-testid="ytdlp-link-input"
          className={cn(
            'h-8 text-xs',
            done && 'text-foreground/60 focus:text-foreground'
          )}
          placeholder={t('task.add.ytdlp.linkPlaceholder')}
        />
        <Button
          type="button"
          className="h-8"
          disabled={searching || !draft.trim()}
          onClick={startSearch}
          data-testid="ytdlp-search-button"
        >
          {searching
            ? t('task.add.ytdlp.searching')
            : t('task.add.ytdlp.search')}
        </Button>
      </div>
      {done && (
        <YtdlpSummary
          key={done.searchId}
          data={done}
          subtitles={
            done.subtitles && done.subtitles.length > 0 ? (
              <MediaSubtitleSelect
                tracks={done.subtitles}
                value={subKeys}
                onChange={pickSubtitles}
              />
            ) : undefined
          }
        />
      )}
      {done && navRows.length > 0 && (
        <div
          ref={tableRef}
          role="grid"
          aria-multiselectable="true"
          aria-activedescendant={
            activeRowId ? `ytdlp-row-${activeRowId}` : undefined
          }
          tabIndex={0}
          onKeyDown={onTableKeyDown}
          data-testid="ytdlp-table"
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto outline-none"
        >
          {videoRows.length > 0 && (
            <div className="rounded-md border border-border">
              <table className="w-full table-fixed border-collapse">
                {columns}
                <thead className="sticky top-0 z-10 bg-background text-xs text-muted-foreground">
                  <tr className="border-b border-border">
                    <th className="px-2 py-1" />
                    <th className="px-2 py-1 text-left font-medium">
                      {t('task.add.ytdlp.columns.quality')}
                    </th>
                    <th className="px-2 py-1 text-left font-medium">
                      <span className="inline-flex items-center gap-1">
                        {t('task.add.ytdlp.columns.codec')}
                        {canSwitch && (
                          <button
                            type="button"
                            onClick={() => {
                              setMode((m) => (m === 'mp4' ? 'webm' : 'mp4'))
                              // One download per quality: video ticks do not carry over.
                              setTicked(
                                (prev) =>
                                  new Set(
                                    [...prev].filter(
                                      (id) => !id.startsWith('v-')
                                    )
                                  )
                              )
                              tableRef.current?.focus()
                            }}
                            aria-label={t('task.add.ytdlp.switchCodec')}
                            title={t('task.add.ytdlp.switchCodec')}
                            data-testid="ytdlp-codec-switch"
                            className="inline-flex size-7 items-center justify-center rounded-md hover:bg-accent"
                          >
                            <RetryIcon className="size-4" />
                          </button>
                        )}
                      </span>
                    </th>
                    {showSize && (
                      <th className="px-2 py-1 text-right font-medium">
                        {t('task.add.ytdlp.columns.size')}
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>{videoRows.map(renderRow)}</tbody>
              </table>
            </div>
          )}
          {audioRows.length > 0 && (
            <div
              className="rounded-md border border-border"
              data-testid="ytdlp-audio-box"
            >
              <table className="w-full table-fixed border-collapse">
                {columns}
                <tbody>{audioRows.map(renderRow)}</tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {phase.name === 'error' && (
        <Alert>
          <AlertDescription className="break-words text-xs">
            {phase.reason === 'failed' && phase.message
              ? phase.message
              : t(ERROR_KEYS[phase.reason])}
          </AlertDescription>
        </Alert>
      )}
    </div>
  )
}
