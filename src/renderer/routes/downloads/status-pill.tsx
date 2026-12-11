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
  const tone = getStatusTone(
    isOutputMissing
      ? TaskStatus.Paused
      : task && isMediaProcessing(task)
        ? TaskStatus.Finalizing
        : status
  )
  const phase = task && mediaSelectionPhase(task)
  const label = isOutputMissing
    ? 'panel.downloads.status.outputMissing'
    : (task && (mediaSelectionLabel(task) || getMediaPhaseLabel(task))) ||
      LABEL_KEY[status]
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
      title={t(label)}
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
      <span className="truncate">{t(label)}</span>
    </Tag>
  )
}
