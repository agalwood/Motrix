import { toast } from '@renderer/components/ui/toast'
import { Queries } from '@shared/protocol/queries'
import { TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from './i18n'
import {
  cancelTaskOutputCheck,
  checkTaskOutputs,
  FILE_CHECK_TOAST_ID,
  markTaskOutputExists,
  markTaskOutputMissing,
  PROGRESS_TOAST_DELAY_MS,
  pruneMissingTaskOutputs,
  resetTaskOutputMissingState,
  useTaskOutputMissingStore,
} from './task-output-missing'
import { transport } from './transport'

vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: vi.fn(), update: vi.fn(), close: vi.fn() },
}))
vi.mock('./transport', () => ({
  transport: { invoke: vi.fn() },
}))

const t = i18n.getFixedT('en-US')

function completedTask(id: string) {
  return makeDownloadTask({
    id,
    name: `${id}.bin`,
    status: TaskStatus.Completed,
    finalPath: `/downloads/${id}.bin`,
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  resetTaskOutputMissingState()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('task-output-missing', () => {
  it('checks a single completed task and updates missing state and toast', async () => {
    const task = completedTask('one')
    vi.mocked(transport.invoke).mockResolvedValueOnce({ exists: false })
    await expect(
      checkTaskOutputs([task], { scope: 'single', t })
    ).resolves.toEqual({
      checked: 1,
      total: 1,
      missing: 1,
      unavailable: 0,
      canceled: false,
    })
    expect(useTaskOutputMissingStore.getState().missingOutputs.get('one')).toBe(
      '/downloads/one.bin'
    )
    expect(toast.add).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: FILE_CHECK_TOAST_ID,
        type: 'warning',
        title: 'File not found',
        description: 'The file was moved or deleted.',
      })
    )

    vi.mocked(transport.invoke).mockResolvedValueOnce({ exists: true })
    await checkTaskOutputs([task], { scope: 'single', t })
    expect(useTaskOutputMissingStore.getState().missingOutputs.has('one')).toBe(
      false
    )
    expect(toast.add).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: FILE_CHECK_TOAST_ID,
        type: 'success',
        title: 'File exists',
        description: undefined,
      })
    )
  })

  it('does not mark a task missing when the check is unavailable', async () => {
    const task = completedTask('unavail')
    vi.mocked(transport.invoke).mockResolvedValueOnce({
      exists: false,
      unavailable: true,
    })
    await checkTaskOutputs([task], { scope: 'single', t })
    expect(
      useTaskOutputMissingStore.getState().missingOutputs.has('unavail')
    ).toBe(false)
    expect(toast.add).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'info',
        title: 'Could not check file status',
        description: undefined,
      })
    )
  })

  it('skips the progress toast when a batch check completes quickly', async () => {
    const tasks = [completedTask('a'), completedTask('b')]
    vi.mocked(transport.invoke).mockImplementation(
      async (_channel, payload) => {
        const { taskId } = payload as { taskId: string }
        return { exists: taskId !== 'b' }
      }
    )

    const summary = await checkTaskOutputs(tasks, { scope: 'selected', t })
    expect(summary).toEqual({
      checked: 2,
      total: 2,
      missing: 1,
      unavailable: 0,
      canceled: false,
    })
    expect(toast.add).toHaveBeenCalledTimes(1)
    expect(toast.add).toHaveBeenCalledWith(
      expect.objectContaining({
        id: FILE_CHECK_TOAST_ID,
        type: 'warning',
        title: 'File check finished',
        description: 'Checked 2 files. 1 missing.',
        timeout: 5000,
      })
    )
    expect(toast.update).not.toHaveBeenCalled()
  })

  it('shows a progress toast with cancel button for slow checks and updates in place on completion', async () => {
    vi.useFakeTimers()
    const resolvers = new Map<string, (value: { exists: boolean }) => void>()
    vi.mocked(transport.invoke).mockImplementation(
      (channel, payload) =>
        new Promise((resolve) => {
          expect(channel).toBe(Queries.CheckTaskFileExists)
          resolvers.set((payload as { taskId: string }).taskId, resolve)
        })
    )

    const tasks = Array.from({ length: 8 }, (_, i) => completedTask(`t-${i}`))
    const promise = checkTaskOutputs(tasks, { scope: 'all', t })

    // Re-entrant calls are ignored while a check is running.
    await expect(
      checkTaskOutputs(tasks, { scope: 'all', t })
    ).resolves.toBeNull()
    expect(useTaskOutputMissingStore.getState().checking).toBe(true)

    await vi.advanceTimersByTimeAsync(PROGRESS_TOAST_DELAY_MS)
    expect(toast.add).toHaveBeenCalledTimes(1)
    const progressCall = vi.mocked(toast.add).mock.calls[0]?.[0]
    expect(progressCall).toMatchObject({
      id: FILE_CHECK_TOAST_ID,
      type: 'info',
      timeout: 0,
      title: 'Checking files…',
    })
    expect(progressCall?.actionProps?.children).toBe('Cancel')

    // Resolve two tasks after the update interval so throttled progress updates run.
    await vi.advanceTimersByTimeAsync(200)
    resolvers.get('t-0')?.({ exists: false })
    resolvers.get('t-1')?.({ exists: true })
    await Promise.resolve()
    await Promise.resolve()

    // Cancel remaining work immediately without waiting for stalled in-flight probes.
    cancelTaskOutputCheck()

    const summary = await promise
    expect(summary?.canceled).toBe(true)
    expect(summary?.checked).toBe(2)
    expect(useTaskOutputMissingStore.getState().checking).toBe(false)
    expect(useTaskOutputMissingStore.getState().missingOutputs.get('t-0')).toBe(
      '/downloads/t-0.bin'
    )
    // Stalled probes resolving after cancel must not mutate state.
    for (const resolve of resolvers.values()) resolve({ exists: false })
    await Promise.resolve()
    expect(useTaskOutputMissingStore.getState().missingOutputs.has('t-2')).toBe(
      false
    )
    expect(toast.add).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: FILE_CHECK_TOAST_ID,
        type: 'info',
        title: 'File check canceled',
        timeout: 5000,
        actionProps: undefined,
      })
    )
  })

  it('cancels a stalled single-task check immediately and discards late results', async () => {
    let resolveProbe: ((value: { exists: boolean }) => void) | undefined
    vi.mocked(transport.invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve as (value: { exists: boolean }) => void
        })
    )

    const task = completedTask('slow-one')
    const promise = checkTaskOutputs([task], { scope: 'single', t })
    cancelTaskOutputCheck()

    await expect(promise).resolves.toEqual({
      checked: 0,
      total: 1,
      missing: 0,
      unavailable: 0,
      canceled: true,
    })
    expect(useTaskOutputMissingStore.getState().checking).toBe(false)
    resolveProbe?.({ exists: false })
    await Promise.resolve()
    expect(
      useTaskOutputMissingStore.getState().missingOutputs.has('slow-one')
    ).toBe(false)
  })

  it('does not let a stale batch result overwrite a newer markTaskOutputExists update', async () => {
    const resolvers = new Map<string, (value: { exists: boolean }) => void>()
    vi.mocked(transport.invoke).mockImplementation(
      (_channel, payload) =>
        new Promise((resolve) => {
          resolvers.set((payload as { taskId: string }).taskId, resolve)
        })
    )

    const a = completedTask('race-a')
    const b = completedTask('race-b')
    markTaskOutputMissing(a)
    const promise = checkTaskOutputs([a, b], { scope: 'selected', t })

    // User restores and opens race-a while the batch probe is still in flight.
    markTaskOutputExists('race-a')
    resolvers.get('race-a')?.({ exists: false })
    resolvers.get('race-b')?.({ exists: false })

    await promise
    expect(
      useTaskOutputMissingStore.getState().missingOutputs.has('race-a')
    ).toBe(false)
    expect(
      useTaskOutputMissingStore.getState().missingOutputs.get('race-b')
    ).toBe('/downloads/race-b.bin')
  })

  it('uses singular feedback when scope is all/selected but only one task is checkable', async () => {
    vi.mocked(transport.invoke).mockResolvedValueOnce({ exists: true })
    await checkTaskOutputs([completedTask('only-one')], { scope: 'all', t })
    expect(toast.add).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'success',
        title: 'File exists',
        description: undefined,
      })
    )
  })

  it('prunes removed, redownloading, and relocated tasks from session missing state', () => {
    const keep = completedTask('keep')
    const removed = completedTask('remove')
    const redownloading = completedTask('redownload')
    const relocated = completedTask('relocated')
    markTaskOutputMissing(keep)
    markTaskOutputMissing(removed)
    markTaskOutputMissing(redownloading)
    markTaskOutputMissing(relocated)

    pruneMissingTaskOutputs([
      keep,
      { ...redownloading, status: TaskStatus.Downloading },
      { ...relocated, finalPath: '/downloads/new-location.bin' },
    ])

    const missing = useTaskOutputMissingStore.getState().missingOutputs
    expect(missing.has('keep')).toBe(true)
    expect(missing.has('remove')).toBe(false)
    expect(missing.has('redownload')).toBe(false)
    expect(missing.has('relocated')).toBe(false)
  })
})
