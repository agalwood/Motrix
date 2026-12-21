import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import { Commands } from '@shared/protocol/commands'
import { Queries } from '@shared/protocol/queries'
import {
  type DiscoveryDetail,
  discoveryDetailSchema,
  discoveryEditSchema,
  discoveryRetrySchema,
  type MagnetResolution,
  type TrackerReport,
} from '@shared/schemas/magnet-resolution'
import type { DownloadTask } from '@shared/types/task'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

type Identity = Pick<DownloadTask, 'id' | 'engineTaskId' | 'errorDetailKey'>

export function useDiscoveryDetail(
  { id: taskId, engineTaskId: engineGid }: Identity,
  enabled: boolean
) {
  const [detail, setDetail] = useState<DiscoveryDetail | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    setDetail(null)
    setFailed(false)
    if (!enabled || !engineGid) return
    let disposed = false
    let finished = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        if (document.visibilityState === 'hidden') return
        const next = discoveryDetailSchema.parse(
          await transport.invoke(Queries.GetTaskDiscovery, {
            taskId,
            engineGid,
          })
        )
        if (disposed) return
        if (next.retry) finished = true
        setDetail(next)
        setFailed(false)
      } catch {
        if (!disposed) {
          setDetail(null)
          setFailed(true)
        }
      } finally {
        if (!disposed && !finished) timer = setTimeout(poll, 2000)
      }
    }
    void poll()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [taskId, engineGid, enabled])
  return { detail, failed }
}

function clock(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000)
  return [Math.floor(seconds / 60), seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}

export function discoveryStage(snapshot: MagnetResolution) {
  const { milestones: m, state, cache } = snapshot
  if (snapshot.noSources) return 'trackers.discovery.noSources'
  if (state === 'failed') return 'task.error.reason.btMetadataFailed'
  if (state === 'ready') return 'panel.downloads.status.metadataReady'
  if (state === 'paused') return 'panel.downloads.status.paused'
  if (state === 'queued' || m.admittedMs == null)
    return 'panel.downloads.status.queued'
  if (cache) return 'trackers.discovery.cached'
  if (m.infoVerifiedMs != null) return 'trackers.discovery.verified'
  if (m.firstInfoBlockMs != null) return 'trackers.discovery.block'
  if (m.firstHandshakeMs != null) return 'trackers.discovery.handshake'
  if (m.firstCandidateMs != null) return 'trackers.discovery.candidate'
  return snapshot.elapsedMs - m.admittedMs >= 30000
    ? 'trackers.discovery.noCandidate'
    : 'trackers.discovery.search'
}

export function TrackerResult({ report }: { report?: TrackerReport }) {
  const { t } = useTranslation()
  const keys = {
    working: 'trackers.discovery.responded',
    waiting: 'trackers.sync.details.state.pending',
    error: 'common.error',
    disabled: 'trackers.sync.details.disabled',
  }
  if (!report) return <span />
  return (
    <span
      className={cn(
        'shrink-0 text-xs text-muted-foreground',
        report.status === 'working' && 'text-emerald-700 dark:text-emerald-400',
        report.status === 'error' && 'text-destructive'
      )}
    >
      {t(keys[report.status])}
    </span>
  )
}

function DiscoveryTimes({
  elapsed,
  budget,
}: {
  elapsed: number
  budget: number | null
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
      <span className="inline-flex items-center gap-1.5">
        {t('trackers.discovery.elapsed')} <bdi>{clock(elapsed)}</bdi>
      </span>
      {budget !== null && (
        <span className="border-s ps-3">
          {t('trackers.discovery.remaining', {
            time: clock(Math.ceil((budget - elapsed) / 1000) * 1000),
          })}
        </span>
      )}
    </div>
  )
}

function DiscoveryStats({
  stats,
}: {
  stats: NonNullable<MagnetResolution['discovery']>
}) {
  const { t } = useTranslation()
  return (
    <dl className="grid grid-cols-6 gap-y-2 rounded-xl bg-muted/70 py-2 @xl:py-2.5 @min-[30rem]:grid-cols-5">
      {(
        [
          'activePeers',
          'dhtCandidates',
          'responded',
          'empty',
          'failed',
        ] as const
      ).map((key, index) => (
        <div
          key={key}
          className={cn(
            'flex min-w-0 flex-col items-center gap-1 px-1 text-center @min-[30rem]:col-span-1',
            index < 2 ? 'col-span-3' : 'col-span-2',
            index === 2 ? '@min-[30rem]:border-s' : index !== 0 && 'border-s'
          )}
        >
          <dt className="text-[11px] @xl:text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {t(`trackers.discovery.${key}`)}
          </dt>
          <dd
            className={cn(
              'mt-auto text-base font-semibold leading-5 tabular-nums',
              key === 'activePeers' &&
                stats[key] > 0 &&
                'text-blue-700 dark:text-blue-400',
              key === 'failed' && stats[key] > 0 && 'text-destructive'
            )}
          >
            {stats[key]}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function displayHost(value: string) {
  try {
    return new URL(value).host || '—'
  } catch {
    return '—'
  }
}

export function MagnetDiscovery({ task }: { task: Identity }) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<{
    text: string
    base: DiscoveryDetail
  } | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const { detail, failed } = useDiscoveryDetail(task, !draft)
  const data = draft?.base ?? detail
  if (!data)
    return failed ? (
      <p className="text-xs text-muted-foreground">
        {t('trackers.discovery.unavailable')}
      </p>
    ) : (
      <div
        className="space-y-3"
        role="status"
        aria-busy="true"
        aria-label={t('common.loading')}
      >
        <Skeleton className="h-5 w-36" />
        <Skeleton className="h-16 rounded-xl" />
      </div>
    )
  const r = data.resolution
  const admitted = r?.milestones.admittedMs
  const elapsed =
    r && r.state === 'resolving' && admitted != null
      ? r.elapsedMs - admitted
      : null
  const stats = r?.discovery
  const input =
    draft &&
    (data.retry ? discoveryRetrySchema : discoveryEditSchema).safeParse({
      retry: data.retry,
      taskId: task.id,
      engineGid: task.engineTaskId,
      attemptId: r?.attemptId,
      trackerRevision: r?.trackerRevision,
      trackers: [
        ...new Set(
          draft.text
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
        ),
      ],
    })
  const apply = async () => {
    if (saving || !input?.success) return
    setSaving(true)
    try {
      await transport.invoke(Commands.SetMagnetTrackers, input.data)
      setDraft(null)
      setError(false)
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }
  const statuses = new Map(data.reports.map((row) => [row.url, row]))
  const urls = [...new Set([...data.trackers, ...statuses.keys()])]
  const problem = data.retry || r?.noSources || r?.state === 'failed'
  const label = r
    ? discoveryStage(r)
    : data.retry
      ? task.errorDetailKey === 'trackers.discovery.noSources'
        ? 'trackers.discovery.noSources'
        : 'task.error.reason.btMetadataFailed'
      : 'trackers.discovery.unavailable'
  return (
    <div className="@container flex min-w-0 flex-col gap-2.5 text-xs">
      {!draft && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div
              role="status"
              className={cn(
                'min-w-0 text-sm font-semibold',
                problem && 'text-amber-700 dark:text-amber-400'
              )}
            >
              {t(label)}
            </div>
            {elapsed !== null && (
              <DiscoveryTimes elapsed={elapsed} budget={data.budgetMs} />
            )}
          </div>
          {stats && <DiscoveryStats stats={stats} />}
        </>
      )}
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap min-h-7 items-center justify-between gap-2">
          <h3 className="text-xs font-medium">
            {draft
              ? t('panel.downloads.inspector.tab.trackers')
              : urls.length
                ? t('panel.downloads.inspector.trackers.summary', {
                    count: urls.length,
                  })
                : t('panel.downloads.inspector.trackers.empty')}
          </h3>
          {!draft && data.editable && (
            <Button
              variant="outline"
              size="xs"
              className="h-7 px-3"
              onClick={() =>
                setDraft({ text: data.trackers.join('\n'), base: data })
              }
            >
              {t('panel.downloads.inspector.trackers.action.edit')}
            </Button>
          )}
          {draft && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="ghost"
                size="xs"
                disabled={saving}
                onClick={() =>
                  setDraft({ ...draft, text: data.original.join('\n') })
                }
              >
                {t('common.reset')}
              </Button>
              <Button
                variant="outline"
                size="xs"
                disabled={saving}
                onClick={() => {
                  setError(false)
                  setDraft(null)
                }}
              >
                {t('common.cancel')}
              </Button>
              <Button
                size="xs"
                disabled={saving || !input?.success || error}
                onClick={apply}
              >
                {saving ? (
                  <Spinner />
                ) : (
                  t(data.retry ? 'common.retry' : 'common.apply')
                )}
              </Button>
            </div>
          )}
        </div>
        {draft ? (
          <div className="space-y-3">
            {!!data.pinned?.length && (
              <div className="flex max-h-24 flex-wrap items-center gap-1.5 overflow-auto text-muted-foreground">
                <span>{t('trackers.discovery.pinned')}</span>
                {data.pinned.map((url) => (
                  <Button
                    key={url}
                    size="xs"
                    variant="outline"
                    disabled={saving || draft.text.split(/\r?\n/).includes(url)}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        text: [url, draft.text].filter(Boolean).join('\n'),
                      })
                    }
                  >
                    <bdi>{displayHost(url)}</bdi>
                  </Button>
                ))}
              </div>
            )}
            <Textarea
              dir="ltr"
              autoFocus
              aria-label={t('panel.downloads.inspector.tab.trackers')}
              className="min-h-20 max-h-44 resize-y bg-background font-mono text-xs leading-6 shadow-none md:text-xs"
              spellCheck={false}
              aria-invalid={Boolean(draft.text.trim()) && !input?.success}
              aria-describedby="magnet-edit-scope"
              disabled={saving}
              value={draft.text}
              onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            />
            <p
              id="magnet-edit-scope"
              className="text-muted-foreground leading-5"
            >
              {t('trackers.discovery.scope')}
            </p>
            {!input?.success && draft.text.trim() !== '' && (
              <p role="alert" className="text-destructive">
                {t('trackers.discovery.invalid')}
              </p>
            )}
            {error && (
              <p role="alert" className="text-destructive">
                {t('trackers.discovery.conflict')}
              </p>
            )}
          </div>
        ) : urls.length ? (
          <ul className="max-h-56 divide-y divide-border/70 overflow-auto rounded-lg border">
            {urls.map((url) => (
              <li
                key={url}
                className="flex min-h-10 items-center justify-between gap-2 px-3 py-2 hover:bg-muted/50"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <bdi dir="ltr" className="truncate font-medium">
                    {displayHost(url)}
                  </bdi>
                  <span className="hidden text-[11px] text-muted-foreground uppercase @sm:inline">
                    {url.match(/^(https?|udp):/i)?.[1]}
                  </span>
                </div>
                <TrackerResult report={statuses.get(url)} />
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  )
}
