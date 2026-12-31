import { Checkbox } from '@renderer/components/ui/checkbox'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import { resolveFailureReason } from '@renderer/lib/failure-reason'
import { formatDurationHMS } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { mediaSelectionPhase } from '@shared/types/media-selection-task'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus } from '@shared/types/task'
import { memo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  defaultTaskColumns,
  TASK_COLUMNS,
  type TaskColumn,
  taskGridStyle,
} from './columns'
import type { TaskSortColumn } from './sort'
import { StatusPill } from './status-pill'
import {
  getTaskConnections,
  getTaskEta,
  getTaskSize,
  getTaskSpeed,
  getTaskTimestamp,
  isTaskEtaApplicable,
  isTaskSpeedApplicable,
} from './task-column-values'
import { TaskProgress } from './task-progress'
import { TaskTimestamp } from './task-timestamp'

export interface TaskRowProps {
  task: DownloadTask
  outputMissing?: boolean
  columns?: TaskColumn[]
  /** Name of the download queue that holds this task. */
  queueName?: string
  index?: number
  id?: string
  rowProps: {
    selected: boolean
    focused: boolean
    onClick: (e: React.MouseEvent) => void
    onCheckboxChange: () => void
  }
}

function TaskRowBase({
  task,
  outputMissing = false,
  rowProps,
  columns = defaultTaskColumns(),
  queueName,
  index = 0,
  id,
}: TaskRowProps) {
  const { formatBytes, formatSpeed } = useByteFormat()
  const { t, i18n } = useTranslation()
  const size = getTaskSize(task)
  const missingLabel = outputMissing
    ? t('panel.downloads.status.outputMissing')
    : undefined
  const downloadSpeed = getTaskSpeed(task, 'downloadSpeed')
  const uploadSpeed = getTaskSpeed(task, 'uploadSpeed')
  const eta = getTaskEta(task)
  const failure =
    task.status === TaskStatus.Error
      ? resolveFailureReason(
          {
            errorCode: task.errorCode,
            errorMessage: task.errorMessage,
            errorDetailKey: task.errorDetailKey,
            errorDetailParams: task.errorDetailParams,
          },
          { t, exists: (key) => i18n.exists(key) }
        )
      : null
  const extensionIndex = task.name.lastIndexOf('.')
  const extension =
    extensionIndex > 0 && task.name.length - extensionIndex <= 16
      ? task.name.slice(extensionIndex)
      : ''
  const unknownMetric = <span className="text-muted-foreground">–</span>
  const cells: Record<TaskSortColumn, ReactNode> = {
    name: (
      <span
        dir="ltr"
        className="flex min-w-0 items-center font-medium rtl:justify-end"
        title={
          failure
            ? `${task.name}\n${failure.reason}\n${failure.technicalDetail ?? ''}`
            : missingLabel
              ? `${task.name}\n${missingLabel}`
              : task.name
        }
      >
        <span className="truncate">
          {extension ? task.name.slice(0, -extension.length) : task.name}
        </span>
        {extension && <span className="shrink-0">{extension}</span>}
        {queueName && (
          <span
            dir="auto"
            className="ms-2 max-w-28 shrink-0 truncate rounded border px-1 text-[10px] font-normal text-muted-foreground"
            title={t('queues.rowBadge', { name: queueName })}
          >
            {queueName}
          </span>
        )}
        {outputMissing && !columns.some((column) => column.id === 'status') && (
          <StatusPill
            status={task.status}
            outputMissing
            compact
            className="ms-2 shrink-0"
          />
        )}
      </span>
    ),
    size: size === null ? '—' : formatBytes(size),
    progress: mediaSelectionPhase(task) ? (
      unknownMetric
    ) : (
      <TaskProgress
        task={task}
        showPhase={!columns.some((column) => column.id === 'status')}
      />
    ),
    status: (
      <StatusPill
        status={task.status}
        task={task}
        outputMissing={outputMissing}
        actionable
        compact
      />
    ),
    down: !isTaskSpeedApplicable(task, 'downloadSpeed')
      ? null
      : downloadSpeed === null
        ? unknownMetric
        : formatSpeed(downloadSpeed),
    up: !isTaskSpeedApplicable(task, 'uploadSpeed')
      ? null
      : uploadSpeed === null
        ? unknownMetric
        : formatSpeed(uploadSpeed),
    eta: !isTaskEtaApplicable(task)
      ? null
      : eta === null
        ? unknownMetric
        : formatDurationHMS(eta),
    connections:
      getTaskConnections(task) ??
      (task.status === TaskStatus.Downloading ? unknownMetric : null),
    createdAt: (
      <TaskTimestamp timestamp={getTaskTimestamp(task, 'createdAt')} />
    ),
    finishedAt: (
      <TaskTimestamp
        timestamp={getTaskTimestamp(task, 'finishedAt')}
        pending={task.status !== TaskStatus.Completed}
      />
    ),
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: This row is positioned by the virtual ARIA grid.
    <div
      role="row"
      id={id}
      data-task-id={task.id}
      data-focused={rowProps.focused || undefined}
      data-alternate={index % 2 === 1 || undefined}
      aria-label={task.name}
      aria-rowindex={index + 2}
      aria-selected={rowProps.selected}
      aria-description={failure?.reason ?? missingLabel}
      tabIndex={-1}
      onClick={rowProps.onClick}
      onKeyDown={() => {}}
      title={failure?.technicalDetail ?? undefined}
      className="downloads-task-row grid h-9 cursor-default select-none items-center px-1 text-xs"
      style={taskGridStyle(columns)}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: Selection belongs to the virtual ARIA grid. */}
      <div
        role="gridcell"
        tabIndex={-1}
        aria-colindex={1}
        className="flex justify-center"
      >
        <Checkbox
          render={<button type="button" />}
          nativeButton
          aria-label={task.name}
          checked={rowProps.selected}
          onCheckedChange={rowProps.onCheckboxChange}
          onClick={(event) => event.stopPropagation()}
          className="relative before:absolute before:-inset-2.5"
        />
      </div>
      {columns.map((column, columnIndex) => (
        // biome-ignore lint/a11y/useSemanticElements: Grid cells belong to virtual rows rather than a native table.
        <div
          key={column.id}
          tabIndex={-1}
          role="gridcell"
          aria-colindex={columnIndex + 2}
          className={cn(
            'min-w-0 overflow-hidden px-2 tabular-nums',
            TASK_COLUMNS[column.id].numeric && 'text-end'
          )}
        >
          {TASK_COLUMNS[column.id].numeric ? (
            <bdi>{cells[column.id]}</bdi>
          ) : (
            cells[column.id]
          )}
        </div>
      ))}
    </div>
  )
}
export const TaskRow = memo(TaskRowBase)
