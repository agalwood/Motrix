import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import {
  queueDisplayName,
  queuesByTaskId,
  runQueueCommand,
  useDownloadQueues,
} from '@renderer/lib/download-queues'
import { type DownloadTask, TaskKind, TaskStatus } from '@shared/types/task'
import { useTranslation } from 'react-i18next'

/** Mirrors the core's eligibility rule, which remains authoritative. */
function queueable(task: DownloadTask): boolean {
  return (
    (task.kind === TaskKind.Direct || task.kind === TaskKind.Bt) &&
    task.status !== TaskStatus.Completed &&
    task.status !== TaskStatus.Seeding &&
    task.status !== TaskStatus.Removed &&
    task.status !== TaskStatus.MetadataReady
  )
}

/**
 * Queue actions for the selection, or null when none apply so the menu can
 * omit the whole group (and its separator).
 */
export function useQueueMenuItems(selected: readonly DownloadTask[]) {
  const { t } = useTranslation()
  const data = useDownloadQueues()
  if (!data) return null
  const owners = queuesByTaskId(data)
  const eligible = selected.filter(queueable)
  const members = selected.filter((task) => owners.has(task.id))
  const involved = [
    ...new Set(members.map((task) => owners.get(task.id))),
  ].filter((queue) => queue !== undefined)
  const single = involved.length === 1 ? involved[0] : null
  const paused =
    single &&
    single.status !== 'running' &&
    single.status !== 'idle' &&
    single.status !== 'disabled'
  const running =
    single && (single.status === 'running' || single.status === 'idle')

  if (
    eligible.length === 0 &&
    members.length === 0 &&
    !(single && (paused || running))
  )
    return null

  return (
    <>
      {eligible.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            {t(members.length ? 'queues.menu.move' : 'queues.menu.add')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent
            data-menu-density="compact"
            className="w-max min-w-44 max-w-[min(18rem,var(--available-width))]"
          >
            {data.queues.map((queue) => (
              <DropdownMenuItem
                key={queue.id}
                disabled={single?.id === queue.id}
                onClick={() =>
                  void runQueueCommand(
                    {
                      action: 'assign',
                      id: queue.id,
                      taskIds: eligible.map((task) => task.id),
                    },
                    t
                  )
                }
              >
                {queueDisplayName(queue, t)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {members.length > 0 && (
        <DropdownMenuItem
          onClick={() =>
            void runQueueCommand(
              { action: 'unassign', taskIds: members.map((task) => task.id) },
              t
            )
          }
        >
          {t('queues.menu.remove')}
        </DropdownMenuItem>
      )}
      {single && (paused || running) && (
        <DropdownMenuItem
          onClick={() =>
            void runQueueCommand(
              { action: paused ? 'start' : 'pause', id: single.id },
              t
            )
          }
        >
          {t(paused ? 'queues.menu.start' : 'queues.menu.pause', {
            name: queueDisplayName(single, t),
          })}
        </DropdownMenuItem>
      )}
    </>
  )
}
