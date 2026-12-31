import { PanelShell } from '@renderer/components/desktop-kit/panel/panel-shell'
import { ChevronDownIcon, ChevronUpIcon } from '@renderer/components/icons'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Switch } from '@renderer/components/ui/switch'
import { useTaskList } from '@renderer/hooks/use-task-list'
import {
  queueDisplayName,
  runQueueCommand,
  useDownloadQueues,
} from '@renderer/lib/download-queues'
import { cn } from '@renderer/lib/utils'
import {
  DEFAULT_QUEUE_ID,
  type DownloadQueueView,
} from '@shared/schemas/download-queue'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus } from '@shared/types/task'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { QueueEditorDialog } from './queue-editor-dialog'
import { formatBoundary, scheduleSummary } from './queue-format'

/** `null` closed, `'new'` creating, otherwise the queue being edited. */
type Editing = DownloadQueueView | 'new' | null

export function QueuesPage() {
  const { t } = useTranslation()
  const data = useDownloadQueues()
  const { tasks } = useTaskList()
  const [editing, setEditing] = useState<Editing>(null)
  const [deleting, setDeleting] = useState<DownloadQueueView | null>(null)
  const tasksById = new Map(tasks.map((task) => [task.id, task]))

  return (
    <PanelShell
      title={t('queues.title')}
      actions={
        <Button type="button" size="sm" onClick={() => setEditing('new')}>
          {t('queues.newQueue')}
        </Button>
      }
      contentClassName="px-6"
    >
      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        <p className="mb-3 text-xs text-muted-foreground">
          {t('queues.intro', { limit: data?.globalLimit ?? 0 })}
        </p>
        {!data ? (
          <p role="status" className="text-sm text-muted-foreground">
            {t('queues.loading')}
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {data.queues.map((queue) => (
              <QueueCard
                key={queue.id}
                queue={queue}
                queues={data.queues}
                tasksById={tasksById}
                onEdit={() => setEditing(queue)}
                onDelete={() => setDeleting(queue)}
              />
            ))}
          </ul>
        )}
      </div>
      {editing && (
        <QueueEditorDialog
          queue={editing === 'new' ? null : editing}
          globalLimit={data?.globalLimit ?? 0}
          onClose={() => setEditing(null)}
        />
      )}
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('queues.delete.title', {
                name: deleting ? queueDisplayName(deleting, t) : '',
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('queues.delete.description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleting)
                  void runQueueCommand({ action: 'delete', id: deleting.id }, t)
                setDeleting(null)
              }}
            >
              {t('queues.delete.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PanelShell>
  )
}

function QueueCard({
  queue,
  queues,
  tasksById,
  onEdit,
  onDelete,
}: {
  queue: DownloadQueueView
  queues: readonly DownloadQueueView[]
  tasksById: ReadonlyMap<string, DownloadTask>
  onEdit: () => void
  onDelete: () => void
}) {
  const { t, i18n } = useTranslation()
  const name = queueDisplayName(queue, t)
  const [dragged, setDragged] = useState<string | null>(null)
  // A paused queue, or one outside its schedule, can be started.
  const startable =
    queue.status === 'paused' ||
    queue.status === 'scheduled' ||
    queue.status === 'scheduleStopped' ||
    queue.status === 'scheduleFinished'
  const scheduled = Boolean(queue.schedule?.enabled)
  const move = (taskId: string, toIndex: number) =>
    void runQueueCommand({ action: 'move', id: queue.id, taskId, toIndex }, t)

  return (
    <li
      aria-label={name}
      data-queue-id={queue.id}
      className="rounded-lg border bg-card p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold">{name}</h2>
          <Badge variant={queue.status === 'running' ? 'default' : 'secondary'}>
            {t(`queues.status.${queue.status}`)}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Switch
            checked={queue.enabled}
            aria-label={t('queues.enableQueue', { name })}
            onCheckedChange={(enabled) =>
              void runQueueCommand(
                { action: 'update', id: queue.id, enabled },
                t
              )
            }
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!queue.enabled}
            aria-label={t(
              startable ? 'queues.startNamed' : 'queues.pauseNamed',
              { name }
            )}
            onClick={() =>
              void runQueueCommand(
                { action: startable ? 'start' : 'pause', id: queue.id },
                t
              )
            }
          >
            {t(startable ? 'queues.start' : 'queues.pause')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={t('queues.editNamed', { name })}
            onClick={onEdit}
          >
            {t('queues.edit')}
          </Button>
          {queue.id !== DEFAULT_QUEUE_ID && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={t('queues.deleteNamed', { name })}
              onClick={onDelete}
            >
              {t('queues.delete.confirm')}
            </Button>
          )}
        </div>
      </div>

      <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs">
        <Fact label={t('queues.downloads')} value={queue.items.length} />
        <Fact label={t('queues.active')} value={queue.activeCount} />
        <Fact label={t('queues.limit')} value={queue.maxConcurrent} />
        <Fact
          label={t('queues.schedule.label')}
          value={
            scheduled && queue.schedule
              ? scheduleSummary(queue.schedule, t, i18n.language)
              : t('queues.schedule.off')
          }
        />
        {scheduled && queue.nextStart !== null && (
          <Fact
            label={t('queues.schedule.nextStart')}
            value={formatBoundary(queue.nextStart, i18n.language)}
          />
        )}
        {scheduled && queue.nextStop !== null && (
          <Fact
            label={t('queues.schedule.nextStop')}
            value={formatBoundary(queue.nextStop, i18n.language)}
          />
        )}
      </dl>
      {queue.engineError && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {t('queues.engineError')}
        </p>
      )}

      {queue.items.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('queues.empty')}
        </p>
      ) : (
        <ol className="mt-2 max-h-72 divide-y overflow-y-auto border-t">
          {queue.items.map((item, index) => {
            const task = tasksById.get(item.taskId)
            const taskName = task?.name ?? item.taskId
            const others = queues.filter((other) => other.id !== queue.id)
            return (
              <li
                key={item.taskId}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move'
                  event.dataTransfer.setData('text/plain', item.taskId)
                  setDragged(item.taskId)
                }}
                onDragEnd={() => setDragged(null)}
                onDragOver={(event) => {
                  if (dragged) event.preventDefault()
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  if (dragged && dragged !== item.taskId) move(dragged, index)
                  setDragged(null)
                }}
                className={cn(
                  'flex items-center gap-2 py-1 text-xs',
                  dragged === item.taskId && 'opacity-50'
                )}
              >
                <span className="w-6 shrink-0 text-end tabular-nums text-muted-foreground">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 truncate" title={taskName}>
                  {taskName}
                </span>
                {task && (
                  <span className="shrink-0 text-muted-foreground">
                    {Math.round(task.progress * 100)}%
                  </span>
                )}
                <span className="shrink-0 text-muted-foreground">
                  {t(`queues.itemState.${itemState(item.held, task)}`)}
                </span>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  disabled={index === 0}
                  aria-label={t('queues.moveUp', { name: taskName })}
                  onClick={() => move(item.taskId, index - 1)}
                >
                  <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  disabled={index === queue.items.length - 1}
                  aria-label={t('queues.moveDown', { name: taskName })}
                  onClick={() => move(item.taskId, index + 1)}
                >
                  <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                </Button>
                {others.length > 0 && (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          aria-label={t('queues.moveNamed', {
                            name: taskName,
                          })}
                        />
                      }
                    >
                      {t('queues.moveTo')}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {others.map((other) => (
                        <DropdownMenuItem
                          key={other.id}
                          onClick={() =>
                            void runQueueCommand(
                              {
                                action: 'assign',
                                id: other.id,
                                taskIds: [item.taskId],
                              },
                              t
                            )
                          }
                        >
                          {queueDisplayName(other, t)}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs"
                  aria-label={t('queues.removeNamed', { name: taskName })}
                  onClick={() =>
                    void runQueueCommand(
                      { action: 'unassign', taskIds: [item.taskId] },
                      t
                    )
                  }
                >
                  {t('queues.remove')}
                </Button>
              </li>
            )
          })}
        </ol>
      )}
    </li>
  )
}

type ItemState =
  'active' | 'held' | 'waiting' | 'completed' | 'failed' | 'other'

function itemState(held: boolean, task: DownloadTask | undefined): ItemState {
  switch (task?.status) {
    case TaskStatus.Downloading:
    case TaskStatus.FetchingMetadata:
      return 'active'
    case TaskStatus.Queued:
      return 'waiting'
    case TaskStatus.Paused:
      return held ? 'held' : 'waiting'
    case TaskStatus.Completed:
    case TaskStatus.Seeding:
      return 'completed'
    case TaskStatus.Error:
      return 'failed'
    default:
      return 'other'
  }
}

function Fact({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex gap-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  )
}
