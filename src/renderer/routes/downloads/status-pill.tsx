import { toast } from '@renderer/components/ui/toast'
import { openTaskSelection } from '@renderer/lib/open-task-selection'
import {
  taskOutputPath,
  useTaskOutputMissingStore,
} from '@renderer/lib/task-output-missing'
import { getStatusTone } from '@renderer/lib/task-status-ui'
import { cn } from '@renderer/lib/utils'
import {
  mediaSelectionLabel,
  mediaSelectionPhase,
} from '@shared/types/media-selection-task'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import { isStoppedTaskStatus } from '@shared/types/task-actions'
import {
  getMediaPhaseLabel,
  isMediaProcessing,
} from '@shared/utils/media-progress'
import { useTranslation } from 'react-i18next'

const LABEL_KEY: Record<TaskStatus, string> = {
  [TaskStatus.Queued]: 'panel.downloads.status.queued',
  [TaskStatus.FetchingMetadata]: 'panel.downloads.status.fetchingMetadata',
  [TaskStatus.MetadataReady]: 'panel.downloads.status.metadataReady',
  [TaskStatus.Downloading]: 'panel.downloads.status.downloading',
  [TaskStatus.Finalizing]: 'panel.downloads.status.finalizing',
  [TaskStatus.Seeding]: 'panel.downloads.status.seeding',
  [TaskStatus.Paused]: 'panel.downloads.status.paused',
  [TaskStatus.Completed]: 'panel.downloads.status.completed',
  [TaskStatus.Error]: 'panel.downloads.status.error',
  [TaskStatus.Removed]: 'panel.downloads.status.error',
}

function scheduledStatus(task: DownloadTask, status: TaskStatus) {
  const scheduling = task.scheduling
  if (
    !scheduling ||
    isStoppedTaskStatus(status) ||
    status === TaskStatus.Finalizing
  )
    return undefined
  if (scheduling.pool === 'check')
    return scheduling.waiting
      ? 'panel.downloads.status.waitingCheck'
      : 'panel.downloads.status.checking'
  if (status === TaskStatus.Paused) return undefined
  if (scheduling.pool === 'seed' && scheduling.waiting)
    return 'panel.downloads.status.waitingSeed'
  if (scheduling.pool === 'synthesis')
    return scheduling.waiting
      ? 'panel.downloads.status.waitingSynthesis'
      : 'panel.downloads.media.muxing'
  if (scheduling.waiting) return 'panel.downloads.status.queued'
  return undefined
}

export function StatusPill({
  status,
  actionable = false,
  compact = false,
  task,
  outputMissing,
  className,
}: {
  status: TaskStatus
  task?: DownloadTask
  actionable?: boolean
  compact?: boolean
  outputMissing?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  const resolvedPath = task ? taskOutputPath(task) : null
  const storeMissing = useTaskOutputMissingStore((state) =>
    outputMissing === undefined && task && resolvedPath !== null
      ? state.missingOutputs.get(task.id) === resolvedPath
      : false
  )
  const isOutputMissing = outputMissing ?? storeMissing
  const schedule = task && scheduledStatus(task, status)
  const tone = getStatusTone(
    isOutputMissing
      ? TaskStatus.Paused
      : task &&
          (isMediaProcessing(task) ||
            schedule === 'panel.downloads.media.muxing')
        ? TaskStatus.Finalizing
        : status
  )
  const phase = task && mediaSelectionPhase(task)
  const label = isOutputMissing
    ? 'panel.downloads.status.outputMissing'
    : (task &&
        (mediaSelectionLabel(task) || schedule || getMediaPhaseLabel(task))) ||
      LABEL_KEY[status]
  let text = t(label)
  const checked = task?.scheduling?.checkedPieces
  const total = task?.scheduling?.totalPieces
  if (label === 'panel.downloads.status.checking' && total && checked != null)
    text += ` ${Math.min(100, Math.floor((checked * 100) / total))}%`
  if (schedule && label === schedule && status === TaskStatus.Paused)
    text += ` · ${t('panel.downloads.status.paused')}`
  const clickable =
    !isOutputMissing &&
    actionable &&
    task &&
    (phase === 'ready' || phase === 'failed')
  const Tag = clickable ? 'button' : 'span'
  return (
    <Tag
      {...(clickable
        ? {
            type: 'button' as const,
            onClick: () => {
              void openTaskSelection(task).catch(() =>
                toast.add({ type: 'error', title: t('mediaPicker.failed') })
              )
            },
          }
        : {})}
      data-testid="task-status-pill"
      title={text}
      className={cn(
        compact
          ? 'inline-flex w-fit max-w-full items-center rounded px-1.5 py-0.5 text-[11px] leading-4'
          : 'inline-flex w-fit max-w-full shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
        clickable &&
          'cursor-pointer hover:underline focus-visible:outline-ring',
        tone.bg,
        tone.text,
        className
      )}
    >
      <span className="truncate">{text}</span>
    </Tag>
  )
}
