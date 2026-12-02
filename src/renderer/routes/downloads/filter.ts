import { DOWNLOADS_TABS } from '@shared/schemas/app-settings'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus, TaskType } from '@shared/types/task'
import { taskMatchesView } from '../../lib/task-views'

export { DOWNLOADS_TABS }
export type DownloadsTab = (typeof DOWNLOADS_TABS)[number]

export const isValidTab = (x: unknown): x is DownloadsTab =>
  typeof x === 'string' && (DOWNLOADS_TABS as readonly string[]).includes(x)

export function taskMatchesTab(task: DownloadTask, tab: DownloadsTab): boolean {
  switch (tab) {
    case 'all':
      return task.status !== TaskStatus.Removed
    case 'active':
      return taskMatchesView(task, 'active')
    case 'downloading':
      return (
        task.status === TaskStatus.Downloading ||
        task.status === TaskStatus.FetchingMetadata ||
        task.status === TaskStatus.Finalizing
      )
    case 'queued':
      return (
        task.status === TaskStatus.Queued ||
        task.status === TaskStatus.MetadataReady
      )
    case 'paused':
      return task.status === TaskStatus.Paused
    case 'seeding':
      return task.status === TaskStatus.Seeding
    case 'completed':
      return task.status === TaskStatus.Completed
    case 'error':
      return task.status === TaskStatus.Error
  }
}

/** Search and protocol filters share the current status tab's scope. */
export function applyFilter(
  tasks: readonly DownloadTask[],
  tab: DownloadsTab,
  types: readonly TaskType[],
  query = ''
): readonly DownloadTask[] {
  return tasks.filter((t) => {
    if (!taskMatchesTab(t, tab)) return false
    if (!taskMatchesQuery(t, query)) return false
    if (types.length === 0) return true
    return types.includes(t.type)
  })
}

export function countTasksByTab(
  tasks: readonly DownloadTask[]
): Record<DownloadsTab, number> {
  const counts: Record<DownloadsTab, number> = {
    all: 0,
    active: 0,
    downloading: 0,
    queued: 0,
    paused: 0,
    seeding: 0,
    completed: 0,
    error: 0,
  }
  for (const t of tasks) {
    for (const tab of DOWNLOADS_TABS) {
      if (taskMatchesTab(t, tab)) counts[tab]++
    }
  }
  return counts
}

const ALL_TYPES: readonly TaskType[] = [
  TaskType.Http,
  TaskType.Ftp,
  TaskType.Bt,
  TaskType.Magnet,
  TaskType.Metalink,
]

export function countTasksByType(
  tasks: readonly DownloadTask[]
): Record<TaskType, number> {
  const counts = {
    [TaskType.Http]: 0,
    [TaskType.Ftp]: 0,
    [TaskType.Bt]: 0,
    [TaskType.Magnet]: 0,
    [TaskType.Metalink]: 0,
  } as Record<TaskType, number>
  for (const t of tasks) {
    if (t.status === TaskStatus.Removed) continue
    counts[t.type]++
  }
  return counts
}

const isTaskType = (x: string): x is TaskType =>
  (ALL_TYPES as readonly string[]).includes(x)

/** Parse `?type=http,bt` into a de-duped, validated TaskType[]. */
export function parseTypeParam(value: string | null): TaskType[] {
  if (!value) return []
  const out: TaskType[] = []
  for (const raw of value.split(',')) {
    const v = raw.trim()
    if (isTaskType(v) && !out.includes(v)) out.push(v)
  }
  return out
}

export function serializeTypeParam(types: readonly TaskType[]): string {
  return types.join(',')
}

function normalize(s: string): string {
  return s.normalize('NFC').toLowerCase()
}

/** Match task names, source URLs and categories without case sensitivity. */
export function taskMatchesQuery(task: DownloadTask, needle: string): boolean {
  const n = normalize(needle.trim())
  if (!n) return true
  const hay = [task.name, task.uris[0] ?? '', task.category ?? '']
    .map(normalize)
    .join(' ')
  return hay.includes(n)
}
