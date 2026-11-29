import { getStatusTone } from '@renderer/lib/task-status-ui'
import { cn } from '@renderer/lib/utils'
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
  compact = false,
  task,
  outputMissing = false,
  className,
}: {
  status: TaskStatus
  task?: DownloadTask
  compact?: boolean
  outputMissing?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  const tone = getStatusTone(
    outputMissing
      ? TaskStatus.Paused
      : task && isMediaProcessing(task)
        ? TaskStatus.Finalizing
        : status
  )
  const label = outputMissing
    ? 'panel.downloads.status.outputMissing'
    : (task && getMediaPhaseLabel(task)) || LABEL_KEY[status]
  return (
    <span
      data-testid="task-status-pill"
      title={t(label)}
      className={cn(
        compact
          ? 'inline-flex w-fit max-w-full items-center rounded px-1.5 py-0.5 text-[11px] leading-4'
          : 'inline-flex w-fit max-w-full shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
        tone.bg,
        tone.text,
        className
      )}
    >
      <span className="truncate">{t(label)}</span>
    </span>
  )
}
