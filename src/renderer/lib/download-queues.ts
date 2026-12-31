import { toast } from '@renderer/components/ui/toast'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import {
  DEFAULT_QUEUE_ID,
  type DownloadQueueCommand,
  type DownloadQueueCommandResult,
  type DownloadQueuesSnapshot,
  type DownloadQueueView,
} from '@shared/schemas/download-queue'
import type { TFunction } from 'i18next'
import { useSyncExternalStore } from 'react'

// One subscription for every consumer. The manager pushes a full snapshot on
// each change, so the query is only needed on first use and after reconnects.
const listeners = new Set<() => void>()
let snapshot: DownloadQueuesSnapshot | null = null
let detach: (() => void) | null = null
let generation = 0

function publish(next: DownloadQueuesSnapshot | null): void {
  generation += 1
  snapshot = next
  for (const listener of listeners) listener()
}

export async function refreshDownloadQueues(): Promise<void> {
  const issued = generation
  try {
    const next = (await transport.invoke(Queries.GetDownloadQueues)) as
      | DownloadQueuesSnapshot
      | undefined
    // A pushed snapshot that arrived meanwhile is newer than this response.
    if (issued === generation && Array.isArray(next?.queues)) publish(next)
  } catch (error) {
    console.error('download queues could not be loaded', error)
  }
}

function attach(): () => void {
  const onChanged = (...args: unknown[]) => {
    const next = args[0] as DownloadQueuesSnapshot | undefined
    if (Array.isArray(next?.queues)) publish(next)
    else void refreshDownloadQueues()
  }
  const onFocus = () => void refreshDownloadQueues()
  transport.on(Events.DownloadQueuesChanged, onChanged)
  const stopConnection = transport.onConnectionChange?.((event) => {
    if (event.state === 'connected') void refreshDownloadQueues()
  })
  window.addEventListener('focus', onFocus)
  void refreshDownloadQueues()
  return () => {
    transport.off(Events.DownloadQueuesChanged, onChanged)
    stopConnection?.()
    window.removeEventListener('focus', onFocus)
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  detach ??= attach()
  return () => {
    listeners.delete(listener)
    if (listeners.size > 0) return
    detach?.()
    detach = null
    snapshot = null
  }
}

/** Null until the first snapshot arrives. */
export function useDownloadQueues(): DownloadQueuesSnapshot | null {
  return useSyncExternalStore(subscribe, () => snapshot)
}

export function queueDisplayName(
  queue: Pick<DownloadQueueView, 'id' | 'name'>,
  t: TFunction
): string {
  if (queue.name) return queue.name
  return queue.id === DEFAULT_QUEUE_ID ? t('queues.defaultName') : queue.id
}

/** Task id to owning queue. Each task belongs to at most one queue. */
export function queuesByTaskId(
  data: DownloadQueuesSnapshot | null
): ReadonlyMap<string, DownloadQueueView> {
  const map = new Map<string, DownloadQueueView>()
  for (const queue of data?.queues ?? [])
    for (const item of queue.items) map.set(item.taskId, queue)
  return map
}

/** Run a queue command and report any failure to the user. */
export async function runQueueCommand(
  command: DownloadQueueCommand,
  t: TFunction
): Promise<DownloadQueueCommandResult> {
  let result: DownloadQueueCommandResult
  try {
    result = (await transport.invoke(
      Commands.DownloadQueue,
      command
    )) as DownloadQueueCommandResult
  } catch (error) {
    console.error(error)
    toast.add({
      title: t('queues.errors.requestFailed'),
      description: error instanceof Error ? error.message : String(error),
      type: 'error',
    })
    return { ok: false, error: 'saveFailed' }
  }
  if (!result.ok)
    toast.add({ title: t(`queues.errors.${result.error}`), type: 'error' })
  return result
}
