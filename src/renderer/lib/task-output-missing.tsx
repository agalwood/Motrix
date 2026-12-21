import { toast } from '@renderer/components/ui/toast'
import { transport } from '@renderer/lib/transport'
import { Queries } from '@shared/protocol/queries'
import { checkTaskFileExistsResultSchema } from '@shared/schemas/check-task-file'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import type { TFunction } from 'i18next'
import { create } from 'zustand'

export const FILE_CHECK_TOAST_ID = 'downloads-file-check'
export const PROGRESS_TOAST_DELAY_MS = 150
export const PROGRESS_UPDATE_INTERVAL_MS = 150
const RESULT_TOAST_TIMEOUT_MS = 5000
const CHECK_CONCURRENCY = 4

export type CheckableTask = Pick<
  DownloadTask,
  'id' | 'status' | 'finalPath' | 'diskPath' | 'saveDir' | 'storageOperation'
>

export type FileCheckScope = 'single' | 'selected' | 'all'

export interface FileCheckSummary {
  checked: number
  total: number
  missing: number
  unavailable: number
  canceled: boolean
}

type MissingBatchUpdate = {
  taskId: string
  outputPath: string | null
  expectedRevision?: number
}

interface TaskOutputMissingState {
  missingOutputs: ReadonlyMap<string, string>
  checking: boolean
}

let activeController: AbortController | null = null
const taskRevisions = new Map<string, number>()

function getTaskRevision(taskId: string): number {
  return taskRevisions.get(taskId) ?? 0
}

function bumpTaskRevision(taskId: string): void {
  taskRevisions.set(taskId, getTaskRevision(taskId) + 1)
}

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) return Promise.resolve({ aborted: true })
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true })
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(signal.aborted ? { aborted: true } : { aborted: false, value })
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) resolve({ aborted: true })
        else reject(error)
      }
    )
  })
}

/** Session-scoped in-memory map of completed tasks whose output is confirmed missing. */
export const useTaskOutputMissingStore = create<TaskOutputMissingState>(() => ({
  missingOutputs: new Map<string, string>(),
  checking: false,
}))

export function taskOutputPath(task: CheckableTask): string | null {
  const outputPath = task.finalPath || task.diskPath
  return task.status === TaskStatus.Completed &&
    !task.storageOperation &&
    outputPath &&
    outputPath !== task.saveDir
    ? outputPath
    : null
}

function applyMissingBatch(updates: readonly MissingBatchUpdate[]): void {
  if (updates.length === 0) return
  const current = useTaskOutputMissingStore.getState().missingOutputs
  let next: Map<string, string> | null = null
  for (const { taskId, outputPath, expectedRevision } of updates) {
    if (
      expectedRevision !== undefined &&
      getTaskRevision(taskId) !== expectedRevision
    ) {
      continue
    }
    const existing = (next ?? current).get(taskId)
    if (outputPath === null) {
      if (existing !== undefined) {
        if (!next) next = new Map(current)
        next.delete(taskId)
      }
    } else if (existing !== outputPath) {
      if (!next) next = new Map(current)
      next.set(taskId, outputPath)
    }
  }
  if (next) {
    useTaskOutputMissingStore.setState({ missingOutputs: next })
  }
}

export function markTaskOutputMissing(task: CheckableTask): void {
  const outputPath = taskOutputPath(task)
  if (!outputPath) return
  bumpTaskRevision(task.id)
  applyMissingBatch([{ taskId: task.id, outputPath }])
}

export function markTaskOutputExists(taskId: string): void {
  bumpTaskRevision(taskId)
  applyMissingBatch([{ taskId, outputPath: null }])
}

export function pruneMissingTaskOutputs(tasks: readonly CheckableTask[]): void {
  const current = useTaskOutputMissingStore.getState().missingOutputs
  if (current.size === 0) return
  const tasksById = new Map(tasks.map((task) => [task.id, task]))
  let next: Map<string, string> | null = null
  for (const [taskId, storedPath] of current.entries()) {
    const task = tasksById.get(taskId)
    if (!task || taskOutputPath(task) !== storedPath) {
      bumpTaskRevision(taskId)
      if (!next) next = new Map(current)
      next.delete(taskId)
    }
  }
  if (next) {
    useTaskOutputMissingStore.setState({ missingOutputs: next })
  }
}

export function cancelTaskOutputCheck(): void {
  activeController?.abort()
}

export function resetTaskOutputMissingState(): void {
  activeController?.abort()
  activeController = null
  taskRevisions.clear()
  useTaskOutputMissingStore.setState({
    missingOutputs: new Map<string, string>(),
    checking: false,
  })
}

function FileCheckProgress({
  checked,
  total,
  label,
}: {
  checked: number
  total: number
  label: string
}) {
  const percent =
    total > 0 ? Math.min(100, Math.round((checked / total) * 100)) : 0
  return (
    <span className="mt-1 flex flex-col gap-1.5">
      <span className="tabular-nums">{label}</span>
      <span
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={checked}
        className="block h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <span
          className="block h-full rounded-full bg-primary transition-[width] duration-150 motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </span>
    </span>
  )
}

export async function probeTaskOutput(
  taskId: string
): Promise<'exists' | 'missing' | 'unavailable'> {
  try {
    const parsed = checkTaskFileExistsResultSchema.safeParse(
      await transport.invoke(Queries.CheckTaskFileExists, { taskId })
    )
    if (!parsed.success || parsed.data.unavailable) return 'unavailable'
    return parsed.data.exists ? 'exists' : 'missing'
  } catch {
    return 'unavailable'
  }
}

export async function checkTaskOutputs(
  tasks: readonly CheckableTask[],
  { t }: { scope: FileCheckScope; t: TFunction }
): Promise<FileCheckSummary | null> {
  const entries: Array<{ task: CheckableTask; outputPath: string }> = []
  for (const task of tasks) {
    const outputPath = taskOutputPath(task)
    if (outputPath) entries.push({ task, outputPath })
  }
  if (entries.length === 0) {
    return {
      checked: 0,
      total: 0,
      missing: 0,
      unavailable: 0,
      canceled: false,
    }
  }
  if (activeController) return null

  const controller = new AbortController()
  activeController = controller
  useTaskOutputMissingStore.setState({ checking: true })

  try {
    const total = entries.length
    if (total === 1) {
      const target = entries[0]
      const startRevision = getTaskRevision(target.task.id)
      const raced = await raceAbort(
        probeTaskOutput(target.task.id),
        controller.signal
      )
      if (raced.aborted) {
        toast.add({
          id: FILE_CHECK_TOAST_ID,
          type: 'info',
          title: t('panel.downloads.fileCheck.canceledTitle'),
          description: undefined,
          timeout: RESULT_TOAST_TIMEOUT_MS,
          actionProps: undefined,
          onClose: undefined,
        })
        return {
          checked: 0,
          total: 1,
          missing: 0,
          unavailable: 0,
          canceled: true,
        }
      }
      const outcome = raced.value
      if (outcome === 'exists') {
        applyMissingBatch([
          {
            taskId: target.task.id,
            outputPath: null,
            expectedRevision: startRevision,
          },
        ])
        toast.add({
          id: FILE_CHECK_TOAST_ID,
          type: 'success',
          title: t('panel.downloads.fileCheck.singleExists'),
          description: undefined,
          timeout: RESULT_TOAST_TIMEOUT_MS,
          actionProps: undefined,
          onClose: undefined,
        })
      } else if (outcome === 'missing') {
        applyMissingBatch([
          {
            taskId: target.task.id,
            outputPath: target.outputPath,
            expectedRevision: startRevision,
          },
        ])
        toast.add({
          id: FILE_CHECK_TOAST_ID,
          type: 'warning',
          title: t('panel.downloads.fileCheck.singleMissingTitle'),
          description: t('panel.downloads.fileCheck.missingDescription'),
          timeout: RESULT_TOAST_TIMEOUT_MS,
          actionProps: undefined,
          onClose: undefined,
        })
      } else {
        toast.add({
          id: FILE_CHECK_TOAST_ID,
          type: 'info',
          title: t('panel.downloads.fileCheck.singleUnavailable'),
          description: undefined,
          timeout: RESULT_TOAST_TIMEOUT_MS,
          actionProps: undefined,
          onClose: undefined,
        })
      }
      return {
        checked: 1,
        total: 1,
        missing: outcome === 'missing' ? 1 : 0,
        unavailable: outcome === 'unavailable' ? 1 : 0,
        canceled: false,
      }
    }

    let checked = 0
    let missing = 0
    let unavailable = 0
    let cursor = 0
    let toastShown = false
    let toastDismissed = false
    let lastUpdateAt = 0
    const pendingUpdates: MissingBatchUpdate[] = []

    const progressLabel = () =>
      missing > 0
        ? t('panel.downloads.fileCheck.progressWithMissing', {
            checked,
            total,
            missing,
          })
        : t('panel.downloads.fileCheck.progressCount', {
            checked,
            total,
          })

    const renderProgress = () => (
      <FileCheckProgress
        checked={checked}
        total={total}
        label={progressLabel()}
      />
    )

    const flushPending = () => {
      if (pendingUpdates.length === 0) return
      applyMissingBatch(pendingUpdates.splice(0, pendingUpdates.length))
    }

    const delayTimer = setTimeout(() => {
      if (controller.signal.aborted || checked >= total) return
      toastShown = true
      lastUpdateAt = Date.now()
      toast.add({
        id: FILE_CHECK_TOAST_ID,
        type: 'info',
        timeout: 0,
        title: t('panel.downloads.fileCheck.progressTitle'),
        description: renderProgress(),
        actionProps: {
          children: t('common.cancel'),
          onClick: () => controller.abort(),
        },
        onClose: () => {
          toastDismissed = true
        },
      })
    }, PROGRESS_TOAST_DELAY_MS)

    const worker = async () => {
      while (!controller.signal.aborted) {
        const index = cursor++
        if (index >= total) return
        const entry = entries[index]
        const startRevision = getTaskRevision(entry.task.id)
        const raced = await raceAbort(
          probeTaskOutput(entry.task.id),
          controller.signal
        )
        if (raced.aborted) return
        const outcome = raced.value
        checked++
        if (outcome === 'missing') {
          missing++
          pendingUpdates.push({
            taskId: entry.task.id,
            outputPath: entry.outputPath,
            expectedRevision: startRevision,
          })
        } else if (outcome === 'exists') {
          pendingUpdates.push({
            taskId: entry.task.id,
            outputPath: null,
            expectedRevision: startRevision,
          })
        } else {
          unavailable++
        }

        const now = Date.now()
        if (now - lastUpdateAt >= PROGRESS_UPDATE_INTERVAL_MS) {
          lastUpdateAt = now
          flushPending()
          if (toastShown && !toastDismissed && !controller.signal.aborted) {
            toast.update?.(FILE_CHECK_TOAST_ID, {
              description: renderProgress(),
            })
          }
        }
      }
    }

    try {
      const workerCount = Math.min(CHECK_CONCURRENCY, total)
      await Promise.all(Array.from({ length: workerCount }, worker))
    } finally {
      clearTimeout(delayTimer)
      flushPending()
    }

    const canceled = controller.signal.aborted
    if (canceled) {
      toast.add({
        id: FILE_CHECK_TOAST_ID,
        type: 'info',
        title: t('panel.downloads.fileCheck.canceledTitle'),
        description:
          missing > 0
            ? t('panel.downloads.fileCheck.canceledWithMissing', {
                checked,
                total,
                missing,
              })
            : t('panel.downloads.fileCheck.canceledSummary', {
                checked,
                total,
              }),
        timeout: RESULT_TOAST_TIMEOUT_MS,
        actionProps: undefined,
        onClose: undefined,
      })
    } else if (missing > 0) {
      toast.add({
        id: FILE_CHECK_TOAST_ID,
        type: 'warning',
        title: t('panel.downloads.fileCheck.doneTitle'),
        description: t('panel.downloads.fileCheck.doneWithMissing', {
          total,
          missing,
        }),
        timeout: RESULT_TOAST_TIMEOUT_MS,
        actionProps: undefined,
        onClose: undefined,
      })
    } else if (unavailable > 0) {
      toast.add({
        id: FILE_CHECK_TOAST_ID,
        type: 'info',
        title: t('panel.downloads.fileCheck.doneTitle'),
        description: t('panel.downloads.fileCheck.doneWithUnavailable', {
          total,
          unavailable,
        }),
        timeout: RESULT_TOAST_TIMEOUT_MS,
        actionProps: undefined,
        onClose: undefined,
      })
    } else {
      toast.add({
        id: FILE_CHECK_TOAST_ID,
        type: 'success',
        title: t('panel.downloads.fileCheck.doneTitle'),
        description: t('panel.downloads.fileCheck.doneAllPresent', {
          total,
        }),
        timeout: RESULT_TOAST_TIMEOUT_MS,
        actionProps: undefined,
        onClose: undefined,
      })
    }

    return { checked, total, missing, unavailable, canceled }
  } finally {
    if (activeController === controller) {
      activeController = null
      useTaskOutputMissingStore.setState({ checking: false })
    }
  }
}
