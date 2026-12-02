import { TASK_SORT_COLUMNS, type TaskSortColumn } from './sort'

export const TASK_ROW_HEIGHT = 36
export const TASK_HEADER_HEIGHT = 36
const TASK_SELECTION_WIDTH = 36

export const TASK_COLUMNS: Record<
  TaskSortColumn,
  { width: number; min: number; max: number; numeric?: boolean }
> = {
  name: { width: 156, min: 144, max: 900 },
  size: { width: 76, min: 72, max: 240, numeric: true },
  progress: { width: 96, min: 94, max: 300, numeric: true },
  status: { width: 88, min: 80, max: 240 },
  down: { width: 84, min: 80, max: 240, numeric: true },
  up: { width: 84, min: 80, max: 240, numeric: true },
  eta: { width: 76, min: 72, max: 240, numeric: true },
  connections: { width: 112, min: 72, max: 240, numeric: true },
  createdAt: { width: 196, min: 140, max: 300 },
  finishedAt: { width: 196, min: 140, max: 300 },
}

export function clampColumnWidth(column: TaskSortColumn, width: number) {
  const definition = TASK_COLUMNS[column]
  return Number.isFinite(width)
    ? Math.round(Math.max(definition.min, Math.min(definition.max, width)))
    : definition.width
}

export function defaultTaskColumns() {
  return TASK_SORT_COLUMNS.map((id) => ({
    id,
    width: TASK_COLUMNS[id].width,
    visible: id !== 'connections' && id !== 'createdAt' && id !== 'finishedAt',
  }))
}

export type TaskColumn = ReturnType<typeof defaultTaskColumns>[number]

export function taskGridStyle(columns: readonly TaskColumn[]) {
  return {
    gridTemplateColumns: `${TASK_SELECTION_WIDTH}px ${columns
      .map((column) =>
        column.id === 'name'
          ? `minmax(${column.width}px, 1fr)`
          : `${column.width}px`
      )
      .join(' ')}`,
    minWidth:
      columns.reduce((sum, column) => sum + column.width, 0) +
      TASK_SELECTION_WIDTH +
      8,
  }
}
