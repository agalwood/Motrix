import { RetryIcon } from '@renderer/components/icons'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { cn } from '@renderer/lib/utils'
import { searchYtdlp } from '@renderer/lib/ytdlp-search'
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import type { YtdlpRow, YtdlpSearchResult } from '@shared/schemas/ytdlp'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { YtdlpSummary } from './ytdlp-summary'

// Temporary until the form schema gets a real 'ytdlp' tab value.
export const isYtdlpTab = (tab: unknown): boolean => tab === 'ytdlp'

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

export function YtdlpTabPanel() {
  const { t } = useTranslation()
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  const urls = useWatch<AddTaskFormValues, 'urls'>({ name: 'urls' })
  const link = firstHttpLink(urls)
  const [draft, setDraft] = useState('')
  const [phase, setPhase] = useState<Phase>({ name: 'idle' })
  const [mode, setMode] = useState<'mp4' | 'webm'>('mp4')
  const requestRef = useRef(0)
  const autoLinkRef = useRef('')

  const runSearch = useCallback(async (url: string) => {
    const id = ++requestRef.current
    setPhase({ name: 'searching' })
    try {
      const result = await searchYtdlp(url)
      if (id !== requestRef.current) return
      if (result.ok) {
        setMode(
          result.mp4.length === 0 && result.webm.length > 0 ? 'webm' : 'mp4'
        )
        setPhase({ name: 'done', data: result })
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
  const showSize = Boolean(done?.youtube)
  const canSwitch = Boolean(
    done?.youtube && done.mp4.length > 0 && done.webm.length > 0
  )

  const searching = phase.name === 'searching'
  const startSearch = () => {
    const value = draft.trim()
    if (value && !searching) void runSearch(value)
  }

  const qualityText = (row: YtdlpRow) =>
    row.kind === 'audio'
      ? t('task.add.ytdlp.audioOnly')
      : row.height
        ? `${row.height}p`
        : t('task.add.ytdlp.bestAvailable')

  const sizeText = (row: YtdlpRow) =>
    row.size ? `${row.sizeExact ? '' : '~'}${formatSize1024(row.size)}` : '—'

  const renderRow = (row: YtdlpRow) => (
    <tr key={row.id} className="border-b border-border/50 text-xs">
      <td className="px-2 py-1.5">{qualityText(row)}</td>
      <td className="px-2 py-1.5">{row.codec}</td>
      {showSize && (
        <td className="px-2 py-1.5 text-right tabular-nums">{sizeText(row)}</td>
      )}
    </tr>
  )

  // Same column widths in the video box and the audio box.
  const columns = (
    <colgroup>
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
      {done && <YtdlpSummary key={done.searchId} data={done} />}
      {done && videoRows.length + audioRows.length > 0 && (
        <div
          data-testid="ytdlp-table"
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
        >
          {videoRows.length > 0 && (
            <div className="rounded-md border border-border">
              <table className="w-full table-fixed border-collapse">
                {columns}
                <thead className="sticky top-0 z-10 bg-background text-xs text-muted-foreground">
                  <tr className="border-b border-border">
                    <th className="px-2 py-1 text-left font-medium">
                      {t('task.add.ytdlp.columns.quality')}
                    </th>
                    <th className="px-2 py-1 text-left font-medium">
                      <span className="inline-flex items-center gap-1">
                        {t('task.add.ytdlp.columns.codec')}
                        {canSwitch && (
                          <button
                            type="button"
                            onClick={() =>
                              setMode((m) => (m === 'mp4' ? 'webm' : 'mp4'))
                            }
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
