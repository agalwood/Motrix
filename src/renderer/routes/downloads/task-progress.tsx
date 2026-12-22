import { Progress } from '@renderer/components/ui/progress'
import { formatProgressPercent } from '@renderer/lib/format'
import { getProgressBarTone } from '@renderer/lib/task-status-ui'
import { cn } from '@renderer/lib/utils'
import type { DownloadTask } from '@shared/types/task'
import {
  finiteProgress,
  getMediaPhaseLabel,
  getStageProgress,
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
  const phase =
    task.scheduling?.pool === 'check' && !task.scheduling.waiting
      ? 'panel.downloads.status.checking'
      : getMediaPhaseLabel(task)
  const label = phase ? `${t(phase)} ${percent}` : percent
  return (
    <div className="flex items-center gap-2" title={label}>
      <Progress
        value={progress === null ? undefined : finiteProgress(progress) * 100}
        indicatorClassName={cn(
          getProgressBarTone(task.status),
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
