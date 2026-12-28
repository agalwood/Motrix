import { Button } from '@renderer/components/ui/button'

import { useTransportMirror } from '@renderer/hooks/use-transport-mirror'
import {
  mediaFailureMessage,
  mediaSelection,
} from '@renderer/lib/media-selection'
import { usePlatformServices } from '@renderer/platform/services'
import { validMediaChoice } from '@shared/lib/media-choice'
import { Events } from '@shared/protocol/events'
import type {
  MediaChoice,
  MediaWaitingItem,
} from '@shared/schemas/media-selection'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { MediaCard, MediaOptions } from './media-options'

function useWaiting(catalogId?: string) {
  const [items, setItems] = useState<MediaWaitingItem[]>([])
  const [error, setError] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const { refresh } = useTransportMirror({
    events: [Events.MediaSelectionChanged],
    refreshOnSettingsSave: false,
    refetchOnVisibility: true,
    load: async (stale) => {
      try {
        const list = await mediaSelection({ action: 'list', catalogId })
        if (!stale()) {
          setItems(list)
          setError(false)
          setLoaded(true)
        }
      } catch (err) {
        if (!stale()) setError(true)
        throw err
      }
    },
  })
  useEffect(() => {
    if (catalogId) void refresh()
  }, [catalogId, refresh])
  return { items, error, loaded, refresh }
}
const defaultChoice: MediaChoice = { height: null, subtitles: [] }
export function MediaSelectionPanel({
  ids,
  onClose,
  footer,
}: {
  ids: string[]
  footer: HTMLElement | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  const platform = usePlatformServices()
  const [selected, select] = useState(ids[0])
  const { items, error, loaded, refresh } = useWaiting(selected)
  const [choices, setChoices] = useState<Record<string, MediaChoice>>({})
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(Date.now)
  const rows = items.filter(
    (row) =>
      ids.includes(row.id) &&
      row.phase !== 'subtitles' &&
      row.phase !== 'starting'
  )
  const current = rows.find((row) => row.id === selected) ?? rows[0]
  const choice = current
    ? (choices[current.id] ?? current.choice ?? defaultChoice)
    : defaultChoice
  const canConfirm =
    current?.phase === 'ready' &&
    !!current.catalog &&
    validMediaChoice(current.catalog, choice)
  const currentId = current?.id
  useEffect(() => {
    if (currentId && currentId !== selected) select(currentId)
  }, [currentId, selected])
  useEffect(() => {
    if (loaded && !rows.length && !error) onClose()
  }, [rows.length, loaded, error, onClose])
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [])
  const run = async (action: Parameters<typeof mediaSelection>[0]) => {
    setBusy(true)
    setFailed(false)
    try {
      await mediaSelection(action)
      await refresh()
      return true
    } catch {
      setFailed(true)
      return false
    } finally {
      setBusy(false)
    }
  }
  const hold = () => {
    if (current?.deadline != null)
      void run({ action: 'hold', ids: [current.id] })
  }
  const edit = (next: MediaChoice) => {
    if (!current) return
    hold()
    setChoices((c) => ({ ...c, [current.id]: next }))
  }
  return (
    <section aria-label={t('mediaPicker.choose')} className="min-w-0 space-y-3">
      {(error || failed) && <p role="alert">{t('mediaPicker.failed')}</p>}
      {current && (
        <MediaCard
          catalog={current.catalog ?? undefined}
          loadingCover={
            current.phase === 'inspecting' ||
            (current.phase === 'ready' && !current.catalog)
          }
          url={current.url}
          status={
            current.deadline == null
              ? undefined
              : t('mediaPicker.countdown', {
                  seconds: Math.max(
                    0,
                    Math.ceil((current.deadline - now) / 1000)
                  ),
                })
          }
          batch={
            rows.length > 1
              ? {
                  items: rows.map((r, i) => ({
                    value: r.id,
                    label: `${i + 1}. ${r.title || r.url}`,
                  })),
                  value: current.id,
                  select,
                }
              : undefined
          }
        >
          {current?.phase === 'failed' ? (
            <div role="alert" className="space-y-2">
              <p>
                {t(
                  current.reason === 'subtitles'
                    ? 'mediaPicker.subtitleFailed'
                    : current.reason === 'format'
                      ? 'mediaDownloads.unavailable'
                      : mediaFailureMessage(
                          current.reason,
                          platform.kind === 'web'
                        ),
                  { tool: 'yt-dlp' }
                )}
              </p>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void run({ action: 'retry', ids: [current.id] })}
              >
                {t('common.retry')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void run({ action: 'discard', ids: [current.id] })
                }
              >
                {t('common.remove')}
              </Button>
            </div>
          ) : current?.phase === 'ready' && current.catalog ? (
            <>
              {current.reason === 'format' && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t('mediaDownloads.reselect')}
                </p>
              )}
              <MediaOptions
                key={current.id}
                catalog={current.catalog}
                choice={choice}
                edit={edit}
                hold={hold}
              />
            </>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          )}
        </MediaCard>
      )}
      {footer &&
        createPortal(
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="ghost"
              className="me-auto"
              size="sm"
              disabled={busy}
              onClick={async () => {
                if (await run({ action: 'hold', ids })) onClose()
              }}
            >
              {t('mediaPicker.later')}
            </Button>
            {rows.length > 1 && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !canConfirm}
                onClick={async () => {
                  if (!current) return
                  if (
                    (await run({
                      action: 'confirm',
                      id: current.id,
                      choice,
                    })) &&
                    (await run({
                      action: 'defaults',
                      ids: rows
                        .filter((r) => r.id !== current.id)
                        .map((r) => r.id),
                    }))
                  )
                    onClose()
                }}
              >
                {t('mediaPicker.remaining')}
              </Button>
            )}
            <Button
              size="sm"
              disabled={busy || !canConfirm}
              onClick={() =>
                current &&
                void run({ action: 'confirm', id: current.id, choice })
              }
            >
              {t('common.download')}
            </Button>
          </div>,
          footer
        )}
    </section>
  )
}
export function SubtitleDownloadStatus({ taskId }: { taskId: string }) {
  const { t } = useTranslation()
  const { items, refresh } = useWaiting()
  const entry = items.find(
    (e) =>
      e.taskId === taskId && e.reason === 'subtitles' && e.phase === 'failed'
  )
  const [busy, setBusy] = useState(false)
  if (!entry) return null
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm"
    >
      <span>{t('mediaPicker.subtitleFailed')}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          try {
            await mediaSelection({ action: 'retry', ids: [entry.id] })
          } catch {
            /* The durable error remains available for retry. */
          } finally {
            setBusy(false)
            await refresh()
          }
        }}
      >
        {t('common.retry')}
      </Button>
    </div>
  )
}
