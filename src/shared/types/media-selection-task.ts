import type { DownloadTask, TaskInstance } from './task'

/** No page URL, signed stream or request options travel on this marker. */
export function hasMediaReplay(task: Pick<DownloadTask, 'instances'>): boolean {
  return (
    task.instances?.some(
      (instance) => instance.payload?.mediaReplay === true
    ) ?? false
  )
}

export type PendingMediaPhase = 'inspecting' | 'ready' | 'starting' | 'failed'

export function mediaSelectionPhase(
  task: Pick<DownloadTask, 'instances'>
): PendingMediaPhase | null {
  return selectionInstancePhase(task.instances?.[0])
}

export function selectionInstancePhase(
  instance: Pick<TaskInstance, 'payload'> | undefined
): PendingMediaPhase | null {
  const phase = instance?.payload.mediaSelectionPhase
  return phase === 'inspecting' ||
    phase === 'ready' ||
    phase === 'starting' ||
    phase === 'failed'
    ? phase
    : null
}

export function mediaSelectionLabel(task: Pick<DownloadTask, 'instances'>) {
  const phase = mediaSelectionPhase(task)
  if (phase === 'ready') return 'mediaPicker.waiting'
  if (phase === 'failed') return 'common.retry'
  return phase ? 'common.loading' : null
}
