import { Progress } from '@renderer/components/ui/progress'
import { formatProgressPercent } from '@renderer/lib/format'
import { getProgressBarTone } from '@renderer/lib/task-status-ui'
import { cn } from '@renderer/lib/utils'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import {
  finiteProgress,
  getMediaPhaseLabel,
  getStageProgress,
  isMediaProcessing,
} from '@shared/utils/media-progress'
import { useTranslation } from 'react-i18next'

export function TaskProgress({
  task,
  showPhase,
}: {
  task: DownloadTask
  showPhase: boolean
}) {
  const { t } = useTranslation()
  const progress = getStageProgress(task)
  const percent =
    progress === null
      ? '—'
      : `${formatProgressPercent(progress, 1).toFixed(1)}%`
  const phase = getMediaPhaseLabel(task)
  // While downloading, show only the percentage. Assembling and merging keep their word.
  const phaseText = task.mediaProgress?.phase === 'downloading' ? null : phase
  const label = phaseText ? `${t(phaseText)} ${percent}` : percent
  // Purple only while merging (same rule as the status pill). A normal
  // download in its last seconds stays blue.
  const tone = getProgressBarTone(
    isMediaProcessing(task)
      ? TaskStatus.Finalizing
      : task.status === TaskStatus.Finalizing
        ? TaskStatus.Downloading
        : task.status
  )
  return (
    <div className="flex items-center gap-2" title={label}>
      <Progress
        value={progress === null ? undefined : finiteProgress(progress) * 100}
        indicatorClassName={cn(
          tone,
          progress === null && !phase && 'w-0 animate-none'
        )}
        aria-label={`${task.name}: ${label}`}
        className="h-1 min-w-4 flex-1"
      />
      <span className="min-w-0 shrink truncate text-end">
        {showPhase ? label : percent}
      </span>
    </div>
  )
}
