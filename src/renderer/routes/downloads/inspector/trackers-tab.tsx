import { VirtualList } from '@renderer/components/desktop-kit/virtual-list/virtual-list'
import { LockedIcon, RemoveIcon } from '@renderer/components/icons'
import { Alert } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { useTaskBtDetail } from '@renderer/hooks/use-task-bt-detail'
import { useTaskBtTracker } from '@renderer/hooks/use-task-bt-tracker'
import { useTrackerList } from '@renderer/hooks/use-tracker-list'
import { parseTrackerInput } from '@renderer/lib/trackers'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import { Commands } from '@shared/protocol/commands'
import { Queries } from '@shared/protocol/queries'
import {
  type TaskTrackerPlan,
  taskTrackerPlanSchema,
} from '@shared/schemas/task-tracker'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus, TaskType } from '@shared/types/task'
import {
  canRetryMagnetMetadata,
  hasLegacyImport,
} from '@shared/types/task-actions'
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  MagnetDiscovery,
  TrackerResult,
  useDiscoveryDetail,
} from './magnet-discovery'
import { TaskTrackerDialog } from './task-tracker-dialog'

interface TrackerRowData {
  url: string
  deletable: boolean
}

interface TrackersTabProps {
  task: DownloadTask
}

const ROW_HEIGHT = 32

/** Longer than the 1 Hz authoritative poll, so a retry observes its result. */
const EMPTY_BASELINE_RETRY_DELAY_MS = 1_500
const EMPTY_BASELINE_RETRY_LIMIT = 2

export function TrackersTab({ task }: TrackersTabProps) {
  if (
    !hasLegacyImport(task) &&
    (canRetryMagnetMetadata(task) ||
      task.status === TaskStatus.FetchingMetadata ||
      (task.type === TaskType.Magnet &&
        (task.status === TaskStatus.Queued ||
          task.status === TaskStatus.Paused)))
  ) {
    return (
      <MagnetDiscovery
        key={JSON.stringify([task.id, task.engineTaskId, task.status])}
        task={task}
      />
    )
  }
  return <TorrentTrackers task={task} />
}

function TorrentTrackers({ task }: TrackersTabProps) {
  const { detail: discovery } = useDiscoveryDetail(
    task,
    !hasLegacyImport(task) &&
      (task.status === TaskStatus.Downloading ||
        task.status === TaskStatus.Seeding)
  )
  const { t } = useTranslation()
  const { effective, isLoading, error, refresh } = useTaskBtTracker(
    task.engineTaskId
  )
  const { list } = useTrackerList()
  const [nativeUrls, setNativeUrls] = useState<string[] | null>(null)

  // announceList is projected out of the broadcast (option E); read the
  // static seed list on demand from the full per-task detail. Keyed on
  // engineTaskId too: re-add / magnet swap keep the public id but replace
  // the engine generation, which is when the seed list materializes.
  const detail = useTaskBtDetail(task.id, task.engineTaskId)
  const { announceList } = detail
  const detailReady = !detail.isLoading && detail.error === null
  const announceFlat = useMemo(
    () => nativeUrls ?? announceList.flat(),
    [nativeUrls, announceList]
  )
  const announceSet = useMemo(() => new Set(announceFlat), [announceFlat])
  const isPrivate = task.bt?.isPrivate === true
  const isLegacy = hasLegacyImport(task)
  // Tasks that aria2 no longer holds (Completed-and-evicted, Error,
  // Removed) cannot accept SetTaskBtTracker / SyncTaskBtTracker —
  // aria2.changeOption raises "GID not found". Hide Edit/Sync and the
  // drift indicator entirely so we don't offer actions that 100% fail.
  const isEditable =
    !isLegacy &&
    task.status !== TaskStatus.MetadataReady &&
    task.status !== TaskStatus.Finalizing &&
    task.status !== TaskStatus.Completed &&
    task.status !== TaskStatus.Error &&
    task.status !== TaskStatus.Removed

  const rows = useMemo<TrackerRowData[]>(() => {
    const seen = new Set<string>()
    const out: TrackerRowData[] = []
    for (const url of announceFlat) {
      if (seen.has(url)) continue
      seen.add(url)
      out.push({ url, deletable: false })
    }
    for (const url of effective) {
      if (announceSet.has(url) || seen.has(url)) continue
      seen.add(url)
      // While the announce baseline is loading or failed, an "effective
      // only" classification is unreliable — a private torrent's native
      // trackers must never be presented as removable extras.
      out.push({ url, deletable: detailReady && isEditable })
    }
    return out
  }, [announceFlat, announceSet, effective, detailReady, isEditable])

  const planRequest = JSON.stringify({
    taskId: task.id,
    engineGid: task.engineTaskId,
    effective,
    selected: list.effective,
  })
  const [driftCount, setDriftCount] = useState(0)
  useEffect(() => {
    let disposed = false
    setDriftCount(0)
    if (!isEditable) return
    const { taskId, engineGid } = JSON.parse(planRequest)
    void transport
      .invoke(Queries.GetTaskTrackerPlan, { taskId, engineGid })
      .then((raw) => {
        const result = taskTrackerPlanSchema.safeParse(raw)
        if (!disposed && result.success) {
          setNativeUrls(result.data.original)
          setDriftCount(
            isPrivate
              ? 0
              : result.data.added.length + result.data.removed.length
          )
        }
      })
      .catch(() => undefined)
    return () => {
      disposed = true
    }
  }, [planRequest, isEditable, isPrivate])

  const [syncPlan, setSyncPlan] = useState<TaskTrackerPlan | null>(null)
  const [planOpen, setPlanOpen] = useState(false)
  const [mode, setMode] = useState<'read' | 'edit'>('read')
  const [draft, setDraft] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [isSyncing, setIsSyncing] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // The task/generation the edit-session state currently belongs to. The
  // component does not remount on task switch, so async continuations
  // (save/sync/delete captured across an await) must verify this key before
  // touching mode/isSaving/toasts — otherwise task A's deferred save closes
  // the editor the user just opened on task B.
  const taskKeyRef = useRef(`${task.id}:${task.engineTaskId}`)

  useEffect(() => {
    // engineTaskId is part of the key: re-add and the magnet→BT swap keep
    // the public id but replace the engine generation, and a draft seeded
    // from the old generation's effective list must not be committed
    // against the new gid.
    taskKeyRef.current = `${task.id}:${task.engineTaskId}`
    setMode('read')
    setIsSaving(false)
    setIsSyncing(false)
    setSyncPlan(null)
    setNativeUrls(null)
    setPlanOpen(false)
  }, [task.id, task.engineTaskId])

  // If a task transitions out of editable state mid-edit (e.g. polling
  // observes Seeding→Completed while the textarea is open), drop back
  // to read mode so the now-hidden Save button can't be reached.
  useEffect(() => {
    if (!isEditable) setMode('read')
  }, [isEditable])

  // First-second gap: a just-created BT task has an empty announceList
  // until the FIRST authoritative poll (~1s) copies it into TaskManager,
  // so an immediate re-query would land before that poll and cache the
  // pre-poll emptiness. Retry an empty baseline on a delay longer than the
  // poll cadence with a bounded budget per engine generation — after which
  // an empty baseline is accepted as legitimate (DHT-only torrents have
  // none). The retry deliberately does NOT require a non-empty effective
  // list (a private torrent's bt-tracker extras are legitimately empty)
  // and also covers a transiently failed detail query (detail.error).
  const emptyRetryRef = useRef({ key: '', attempts: 0 })
  useEffect(() => {
    if (detail.isLoading) return
    if (announceList.length > 0) return
    const key = `${task.id}:${task.engineTaskId}`
    if (emptyRetryRef.current.key !== key) {
      emptyRetryRef.current = { key, attempts: 0 }
    }
    if (emptyRetryRef.current.attempts >= EMPTY_BASELINE_RETRY_LIMIT) return
    // Self-driving chain: a refresh that returns the same empty result
    // leaves every dependency unchanged, so this effect would NOT re-run
    // to arm the next attempt. Each fire schedules its successor; a
    // non-empty result re-renders with a changed announceList.length,
    // which re-runs the effect and disposes the chain via cleanup.
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const arm = () => {
      timer = setTimeout(async () => {
        emptyRetryRef.current.attempts += 1
        await detail.refresh()
        if (disposed) return
        if (emptyRetryRef.current.attempts < EMPTY_BASELINE_RETRY_LIMIT) {
          arm()
        }
      }, EMPTY_BASELINE_RETRY_DELAY_MS)
    }
    arm()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [
    detail.isLoading,
    announceList.length,
    task.id,
    task.engineTaskId,
    detail.refresh,
  ])

  const editableEffective = useMemo(
    () => effective.filter((u) => !announceSet.has(u)),
    [effective, announceSet]
  )

  const startEdit = () => {
    if (!isEditable) return
    setDraft(editableEffective.join('\n'))
    setMode('edit')
  }

  const cancelEdit = () => setMode('read')

  const sameSet = (a: string[], b: string[]) =>
    a.length === b.length &&
    new Set(a).size === b.length &&
    a.every((x) => b.includes(x))

  const save = async () => {
    if (!isEditable) return
    const { valid, dropped } = parseTrackerInput(draft)
    if (dropped > 0) {
      toast.add({
        title: t('panel.downloads.inspector.trackers.invalidLines', {
          count: dropped,
        }),
        type: 'warning',
      })
    }
    if (sameSet(valid, editableEffective)) {
      setMode('read')
      return
    }
    const taskKey = taskKeyRef.current
    setIsSaving(true)
    try {
      await transport.invoke(Commands.SetTaskBtTracker, {
        taskId: task.id,
        engineGid: task.engineTaskId,
        trackers: valid,
      })
      await refresh()
      if (taskKeyRef.current !== taskKey) return
      setMode('read')
    } catch (e) {
      if (taskKeyRef.current !== taskKey) return
      toast.add({
        title: t('panel.downloads.inspector.trackers.saveFailed', {
          reason: e instanceof Error ? e.message : String(e),
        }),
        type: 'error',
      })
      // stay in edit mode
    } finally {
      if (taskKeyRef.current === taskKey) setIsSaving(false)
    }
  }

  const sync = async () => {
    if (!isEditable || isPrivate) return // defensive — button is also disabled
    const taskKey = taskKeyRef.current
    setIsSyncing(true)
    try {
      const plan = taskTrackerPlanSchema.parse(
        await transport.invoke(Queries.GetTaskTrackerPlan, {
          taskId: task.id,
          engineGid: task.engineTaskId,
        })
      )
      if (taskKeyRef.current !== taskKey) return
      setSyncPlan(plan)
      setPlanOpen(true)
    } catch (e) {
      if (taskKeyRef.current !== taskKey) return
      toast.add({
        title: t('panel.downloads.inspector.trackers.syncFailed', {
          reason: e instanceof Error ? e.message : String(e),
        }),
        type: 'error',
      })
    } finally {
      if (taskKeyRef.current === taskKey) setIsSyncing(false)
    }
  }

  const applyPlan = async () => {
    if (!isEditable || !syncPlan || isSyncing) return
    const taskKey = taskKeyRef.current
    setIsSyncing(true)
    try {
      await transport.invoke(Commands.ApplyTaskTrackerPlan, {
        taskId: syncPlan.taskId,
        engineGid: syncPlan.engineGid,
        fingerprint: syncPlan.fingerprint,
      })
      await refresh()
      if (taskKeyRef.current === taskKey) setPlanOpen(false)
    } catch (error) {
      if (taskKeyRef.current !== taskKey) return
      toast.add({
        title: t('panel.downloads.inspector.trackers.syncFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
      })
      // Refresh the diff after a stale preview or partial failure. Applying the
      // newly computed plan still requires an explicit click.
      await sync()
    } finally {
      if (taskKeyRef.current === taskKey) setIsSyncing(false)
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      save()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelEdit()
    }
  }

  const handleDelete = async (url: string) => {
    if (!isEditable) return
    const taskKey = taskKeyRef.current
    const next = effective.filter((u) => u !== url)
    try {
      await transport.invoke(Commands.SetTaskBtTracker, {
        taskId: task.id,
        engineGid: task.engineTaskId,
        trackers: next,
      })
      await refresh()
    } catch (e) {
      if (taskKeyRef.current !== taskKey) return
      toast.add({
        title: t('panel.downloads.inspector.trackers.deleteFailed', {
          reason: e instanceof Error ? e.message : String(e),
        }),
        type: 'error',
      })
    }
  }

  if (!task.bt) return null

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <TaskTrackerDialog
        plan={syncPlan}
        open={planOpen}
        onOpenChange={setPlanOpen}
        onApply={applyPlan}
        busy={isSyncing}
      />
      {isPrivate && (
        <Alert className="shrink-0 flex items-center gap-2">
          <LockedIcon className="size-3.5 shrink-0" />
          <span className="text-xs">
            {t('panel.downloads.inspector.trackers.privateBanner')}
          </span>
        </Alert>
      )}
      {isLegacy && (
        <p className="shrink-0 text-xs text-muted-foreground">
          {t('legacyImport.trackersReadOnly')}
        </p>
      )}

      <div className="flex flex-wrap shrink-0 items-center justify-between gap-2 text-xs">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 font-medium">
          {t('panel.downloads.inspector.trackers.summary', {
            count: rows.length,
          })}
          {driftCount > 0 && (
            <span className="text-muted-foreground font-normal">
              {t('panel.downloads.inspector.trackers.preview.changesPending', {
                count: driftCount,
              })}
            </span>
          )}
        </span>
        <div className="flex items-center gap-2">
          {mode === 'read' ? (
            isEditable ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={startEdit}
                  disabled={isSyncing}
                >
                  {t('panel.downloads.inspector.trackers.action.edit')}
                </Button>
                <Button
                  size="xs"
                  variant={driftCount > 0 ? 'default' : 'outline'}
                  onClick={sync}
                  disabled={isPrivate || isSyncing}
                  title={
                    isPrivate
                      ? t(
                          'panel.downloads.inspector.trackers.syncPrivateDisabled'
                        )
                      : undefined
                  }
                >
                  {t('panel.downloads.inspector.trackers.action.sync')}
                </Button>
              </>
            ) : null
          ) : (
            <>
              <Button size="xs" variant="ghost" onClick={cancelEdit}>
                {t('common.cancel')}
              </Button>
              <Button
                size="xs"
                variant="default"
                onClick={save}
                disabled={isSaving}
              >
                {isSaving ? <Spinner /> : t('common.save')}
              </Button>
            </>
          )}
        </div>
      </div>

      {error && (
        <Alert variant="destructive" className="shrink-0">
          {t('panel.downloads.inspector.trackers.loadFailed', {
            reason: error.message,
          })}
        </Alert>
      )}

      {mode === 'edit' ? (
        <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-border p-[2px] pb-0 bg-muted/30">
          <Textarea
            ref={textareaRef}
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t(
              'panel.downloads.inspector.trackers.editPlaceholder'
            )}
            dir="ltr"
            spellCheck={false}
            className="min-h-28 max-h-52 flex-1 resize-none font-mono text-xs md:text-xs shadow-none leading-6 bg-background"
          />
          <p className="p-2 shrink-0 text-xs text-muted-foreground">
            {t('panel.downloads.inspector.trackers.editHint')}
          </p>
        </div>
      ) : !isLoading && rows.length === 0 ? (
        <div className="flex min-h-[120px] flex-1 items-center justify-center rounded-lg border border-border text-sm text-muted-foreground">
          {t('panel.downloads.inspector.trackers.empty')}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-border">
          <VirtualList<TrackerRowData>
            scrollbar="custom"
            items={rows}
            getId={(r) => r.url}
            rowHeight={ROW_HEIGHT}
            className="max-h-56 py-1"
            renderRow={({ item }) => (
              <TrackerRow
                row={item}
                onDelete={handleDelete}
                t={t}
                report={discovery?.reports.find((r) => r.url === item.url)}
              />
            )}
          />
        </div>
      )}
    </div>
  )
}

interface TrackerRowProps {
  row: TrackerRowData
  report?: import('@shared/schemas/magnet-resolution').TrackerReport
  onDelete: (url: string) => void | Promise<void>
  t: (key: string) => string
}

function TrackerRow({ row, onDelete, t, report }: TrackerRowProps) {
  return (
    <div
      data-row=""
      className={cn(
        'group grid grid-cols-[minmax(0,1fr)_auto_24px] h-8 items-center gap-2 px-3 text-xs hover:bg-muted/50',
        'border-b border-border/40 last:border-b-0'
      )}
    >
      <span className="truncate text-foreground" title={row.url}>
        {row.url}
      </span>
      <TrackerResult report={report} />
      {row.deletable ? (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t('panel.downloads.inspector.trackers.action.delete')}
          className="opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-focus-within:opacity-100"
          onClick={() => onDelete(row.url)}
        >
          <RemoveIcon className="size-3.5" />
        </Button>
      ) : (
        <span className="size-6 shrink-0" aria-hidden="true" />
      )}
    </div>
  )
}
