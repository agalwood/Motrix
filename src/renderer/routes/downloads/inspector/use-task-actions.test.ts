import type { DownloadTask } from '@shared/types/task'
import {
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    platform: 'web',
    invoke: vi.fn().mockResolvedValue({ ok: true }),
  },
}))
vi.mock('@renderer/features/application-menu/task-context', () => ({
  taskWritesAvailable: vi.fn().mockReturnValue(true),
}))
vi.mock('@renderer/lib/open-add-task-dialog', () => ({
  openAddTaskDialog: vi.fn().mockResolvedValue(undefined),
}))
const { toastAddMock } = vi.hoisted(() => ({ toastAddMock: vi.fn() }))
vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: toastAddMock, close: vi.fn() },
}))

import '@renderer/lib/i18n'
import { taskWritesAvailable } from '@renderer/features/application-menu/task-context'
import { openAddTaskDialog } from '@renderer/lib/open-add-task-dialog'
import {
  operatorLogin,
  operatorLogout,
  useOperatorSession,
} from '@renderer/lib/operator-auth'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import { Queries } from '@shared/protocol/queries'
import { useRedownloadOverwriteStore } from './redownload-overwrite-store'
import { useRetryParametersStore } from './retry-parameters-store'
import { useTaskActions } from './use-task-actions'

// Kept overrides: id:'t1' (≠ 'task-1'), name:'sample' (≠ 'task'),
// saveDir:'/tmp' (≠ ''), uris:['http://example.com/x'] (≠ []),
// fileCount:1 (≠ 0), filename:'sample' (≠ ''),
// diskPath:'/tmp/sample' (≠ ''), finalPath:'/tmp/sample' (≠ ''),
// finalName:'sample' (≠ '').
// Dropped: engineTaskId:'gid-1' (= default), kind:Direct (= default),
// type:Http (= default), status:Downloading (= default), all-zero/null/empty.
/** A BT error with a persisted sidecar can be retried automatically. */
function makeRetryableErrorTask(
  overrides: Partial<DownloadTask> = {}
): DownloadTask {
  return makeTask({
    status: TaskStatus.Error,
    type: TaskType.Bt,
    torrentMetaPath: '/sidecar/x.torrent',
    ...overrides,
  })
}

function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return makeDownloadTask({
    id: 't1',
    name: 'sample',
    saveDir: '/tmp',
    uris: ['http://example.com/x'],
    fileCount: 1,
    filename: 'sample',
    diskPath: '/tmp/sample',
    finalPath: '/tmp/sample',
    finalName: 'sample',
    ...overrides,
  })
}

function makeRetryableMagnetMetadataTask(id: string): DownloadTask {
  return makeTask({
    id,
    status: TaskStatus.Error,
    kind: TaskKind.Bt,
    type: TaskType.Magnet,
    torrentMetaPath: null,
    instances: [
      {
        instanceId: `meta:${id}`,
        motrixId: id,
        gid: `gid-${id}`,
        phase: TaskInstancePhase.MagnetMetadataResolution,
        status: TaskStatus.Error,
        progress: 0,
        totalBytes: 0,
        downloadedBytes: 0,
        uploadedBytes: 0,
        diskPath: '/tmp/metadata',
        transitionPhase: TransitionPhase.Idle,
        uris: ['magnet:?xt=urn:btih:timeout'],
        uriHash: null,
        payload: {},
        createdAt: 1,
        updatedAt: 2,
      },
    ],
  })
}

describe('useTaskActions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useRetryParametersStore.getState().close()
    vi.mocked(taskWritesAvailable).mockReturnValue(true)
    useOperatorSession.setState({
      state: 'authenticated',
      status: { authed: true, mode: 'cookie', canLogout: true },
      epoch: useOperatorSession.getState().epoch + 1,
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('counts pause-eligible tasks correctly', () => {
    const tasks = [
      makeTask({ id: 'a', status: TaskStatus.Downloading }),
      makeTask({ id: 'b', status: TaskStatus.Paused }),
      makeTask({ id: 'c', status: TaskStatus.Seeding, type: TaskType.Bt }),
    ]
    const { result } = renderHook(() => useTaskActions(tasks))
    expect(result.current.pauseCount).toBe(2) // a + c
    expect(result.current.resumeCount).toBe(1) // b
    expect(result.current.removeCount).toBe(3)
    expect(result.current.total).toBe(3)
  })

  it('onPause filters to canPause subset', async () => {
    const tasks = [
      makeTask({ id: 'a', status: TaskStatus.Downloading }),
      makeTask({ id: 'b', status: TaskStatus.Paused }),
    ]
    const { result } = renderHook(() => useTaskActions(tasks))
    await result.current.onPause()
    expect(transport.invoke).toHaveBeenCalledTimes(1)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.PauseTasks, ['a'])
  })

  it('shares pending pauses between mounted controls and clears them after failure', async () => {
    const tasks = [makeTask({ id: 'pending-bt', type: TaskType.Bt })]
    let reject!: (error: Error) => void
    vi.mocked(transport.invoke).mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail
      })
    )
    const first = renderHook(() => useTaskActions(tasks))
    const second = renderHook(() => useTaskActions(tasks))
    let pending!: Promise<void>
    await act(async () => {
      pending = first.result.current.onPause()
      await second.result.current.onPause()
    })
    expect(transport.invoke).toHaveBeenCalledTimes(1)
    expect(first.result.current.pausing).toBe(true)
    expect(second.result.current.pausing).toBe(true)
    expect(first.result.current.pauseCount).toBe(1)
    await act(async () => {
      reject(new Error('connection lost'))
      await pending
    })
    expect(first.result.current.pausing).toBe(false)
    expect(second.result.current.pausing).toBe(false)
    await act(async () => {
      await second.result.current.onPause()
    })
    expect(transport.invoke).toHaveBeenCalledTimes(2)
  })

  it('reports per-task failures from the plural command result', async () => {
    const tasks = [
      makeTask({ id: 'a', status: TaskStatus.Downloading }),
      makeTask({ id: 'b', name: 'broken', status: TaskStatus.Downloading }),
    ]
    ;(transport.invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      succeeded: ['a'],
      failed: [{ taskId: 'b', reason: 'engine rejected' }],
    })
    const { result } = renderHook(() => useTaskActions(tasks))
    await result.current.onPause()
    expect(toastAddMock).toHaveBeenCalledTimes(1)
    expect(toastAddMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' })
    )
  })

  it('treats a whole-command rejection as every target failing', async () => {
    const tasks = [
      makeTask({ id: 'a', status: TaskStatus.Downloading }),
      makeTask({ id: 'b', status: TaskStatus.Downloading }),
    ]
    ;(transport.invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('transport down')
    )
    const { result } = renderHook(() => useTaskActions(tasks))
    await result.current.onPause()
    expect(toastAddMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning' })
    )
  })

  it('onRetry({ alt: true }) on single fetches options + opens dialog', async () => {
    const tasks = [makeRetryableErrorTask({ id: 'e' })]
    ;(transport.invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      dir: '/x',
      header: ['User-Agent: F'],
    })
    const { result } = renderHook(() => useTaskActions(tasks))
    await result.current.onRetry({ alt: true })
    expect(transport.invoke).toHaveBeenCalledWith(
      Queries.GetEngineTaskOptions,
      'gid-1'
    )
    expect(openAddTaskDialog).toHaveBeenCalled()
  })

  it.each([false, true])(
    'retries finalization directly with alt=%s',
    async (alt) => {
      const task = makeTask({
        id: 'finalize-failed',
        status: TaskStatus.Error,
        transitionPhase: TransitionPhase.Renaming,
      })
      const { result } = renderHook(() => useTaskActions([task]))
      expect(result.current.retryCount).toBe(1)
      await result.current.onRetry({ alt })
      expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
        Commands.RetryTasks,
        [task.id]
      )
      expect(openAddTaskDialog).not.toHaveBeenCalled()
    }
  )

  it('onRetry({ alt: true }) on multi falls back to generic RetryTasks', async () => {
    const tasks = [
      makeRetryableErrorTask({ id: 'a' }),
      makeRetryableErrorTask({ id: 'b' }),
    ]
    const { result } = renderHook(() => useTaskActions(tasks))
    await result.current.onRetry({ alt: true })
    expect(openAddTaskDialog).not.toHaveBeenCalled()
    expect(transport.invoke).toHaveBeenCalledWith(Commands.RetryTasks, [
      'a',
      'b',
    ])
  })

  it('routes magnet metadata Retry directly even when Alt is pressed', async () => {
    const tasks = [makeRetryableMagnetMetadataTask('magnet-timeout')]
    const { result } = renderHook(() => useTaskActions(tasks))

    await result.current.onRetry({ alt: true })

    expect(openAddTaskDialog).not.toHaveBeenCalled()
    expect(transport.invoke).toHaveBeenCalledWith(Commands.RetryTasks, [
      'magnet-timeout',
    ])
  })

  it('counts automatic retries and HTTP parameter forms', () => {
    const tasks = [
      // Never rebuildable: no single re-addable engine handle.
      makeTask({ id: 'm', status: TaskStatus.Error, kind: TaskKind.Mux }),
      // A separate download form can collect the missing request parameters.
      makeTask({ id: 'h', status: TaskStatus.Error }),
      makeRetryableErrorTask({ id: 'e' }),
      makeRetryableMagnetMetadataTask('magnet'),
    ]
    const { result } = renderHook(() => useTaskActions(tasks))
    expect(result.current.retryCount).toBe(3)
  })

  it('opens a parameter form for a non-replayable HTTP error without mutating the old task', async () => {
    const task = makeTask({ status: TaskStatus.Error })
    const before = structuredClone(task)
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRetry()
    expect(useRetryParametersStore.getState().targets).toEqual([task])
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
      Queries.GetTaskHttpRetryAvailability,
      [task.id]
    )
    expect(task).toEqual(before)
  })

  it.each([false, true])(
    'keeps automatic HTTP retry unless Alt requests parameters: alt=%s',
    async (alt) => {
      const task = makeTask({
        status: TaskStatus.Error,
        instances: [
          {
            ...makeRetryableMagnetMetadataTask('http').instances[0],
            phase: TaskInstancePhase.HttpDownload,
            uris: ['https://example.com/archive.zip'],
            payload: {
              directReplay: {
                version: 1,
                requestModifiers: [],
                replayability: 'uri-only',
              },
            },
          },
        ],
      })
      const { result } = renderHook(() => useTaskActions([task]))
      await result.current.onRetry({ alt })
      if (alt) {
        expect(useRetryParametersStore.getState().targets).toEqual([task])
        expect(transport.invoke).not.toHaveBeenCalled()
      } else {
        expect(useRetryParametersStore.getState().targets).toEqual([])
        expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
          Commands.RetryTasks,
          [task.id]
        )
      }
    }
  )

  it('queues HTTP forms while retrying the other eligible tasks in a mixed selection', async () => {
    const first = makeTask({ id: 'http-1', status: TaskStatus.Error })
    const second = makeTask({ id: 'http-2', status: TaskStatus.Error })
    const bt = makeRetryableErrorTask({ id: 'bt' })
    const { result } = renderHook(() => useTaskActions([first, bt, second]))
    await result.current.onRetry()
    expect(useRetryParametersStore.getState().targets).toEqual([first, second])
    expect(transport.invoke).toHaveBeenCalledWith(Commands.RetryTasks, ['bt'])
  })

  it('explains a blocked proxy change without exposing technical details', async () => {
    const task = makeTask({
      id: 'retry',
      status: TaskStatus.Error,
      instances: [
        {
          ...makeRetryableMagnetMetadataTask('http').instances[0],
          phase: TaskInstancePhase.HttpDownload,
          uris: ['https://example.com/archive.zip'],
          payload: {
            directReplay: {
              version: 1,
              engineContextVersion: 1,
              requestModifiers: [],
              replayability: 'uri-only',
            },
          },
        },
      ],
    })
    vi.mocked(transport.invoke).mockResolvedValueOnce({
      succeeded: [],
      failed: [
        {
          taskId: 'retry',
          reason: 'panel.downloads.action.retryProxyUnavailable',
        },
      ],
    })
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRetry()
    expect(toastAddMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining(
          'Check the proxy settings or update the download engine'
        ),
      })
    )
  })

  it('offers parameters for a retained header task when native continuation is unsafe', async () => {
    const task = makeTask({
      status: TaskStatus.Error,
      instances: [
        {
          ...makeRetryableMagnetMetadataTask('http').instances[0],
          phase: TaskInstancePhase.HttpDownload,
          uris: ['https://example.com/archive.zip'],
          payload: {
            directReplay: {
              version: 1,
              engineContextVersion: 1,
              requestModifiers: ['headers'],
              replayability: 'requires-credentials',
            },
          },
        },
      ],
    })
    vi.mocked(transport.invoke).mockResolvedValueOnce([])
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRetry()
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
      Queries.GetTaskHttpRetryAvailability,
      [task.id]
    )
    expect(useRetryParametersStore.getState().targets).toEqual([task])
  })

  it('uses native continuation when the engine retains the original authenticated request', async () => {
    const task = makeTask({ id: 'retained', status: TaskStatus.Error })
    vi.mocked(transport.invoke).mockResolvedValueOnce([task.id])
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRetry()
    expect(transport.invoke).toHaveBeenCalledWith(Commands.RetryTasks, [
      task.id,
    ])
    expect(useRetryParametersStore.getState().targets).toEqual([])
  })

  it('does not turn a failed capability query into a new download or an automatic retry', async () => {
    const task = makeTask({ status: TaskStatus.Error })
    vi.mocked(transport.invoke).mockRejectedValueOnce(
      new Error('engine reconnecting')
    )
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRetry()
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
      Queries.GetTaskHttpRetryAvailability,
      [task.id]
    )
    expect(useRetryParametersStore.getState().targets).toEqual([])
    expect(toastAddMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' })
    )
  })

  it.each([
    { available: [], loginBeforeResponse: false },
    { available: ['t1'], loginBeforeResponse: false },
    { available: [], loginBeforeResponse: true },
    { available: ['t1'], loginBeforeResponse: true },
  ])(
    'discards a retry response across logout: %j',
    async ({ available, loginBeforeResponse }) => {
      const task = makeTask({ status: TaskStatus.Error })
      let resolve!: (ids: string[]) => void
      vi.mocked(transport.invoke).mockImplementationOnce(
        () =>
          new Promise<string[]>((done) => {
            resolve = done
          })
      )
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(
          async () =>
            new Response(
              JSON.stringify({
                authed: true,
                mode: 'cookie',
                canLogout: true,
              })
            )
        )
      )
      const { result, unmount } = renderHook(() => useTaskActions([task]))
      const retry = result.current.onRetry()
      await operatorLogout()
      unmount()
      vi.mocked(taskWritesAvailable).mockReturnValue(false)
      expect(useOperatorSession.getState().state).toBe('locked')
      if (loginBeforeResponse) {
        expect(await operatorLogin('test-token')).toBe(true)
        vi.mocked(taskWritesAvailable).mockReturnValue(true)
      }
      resolve(available)
      await retry
      expect(useRetryParametersStore.getState().targets).toEqual([])
      expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
        Queries.GetTaskHttpRetryAvailability,
        [task.id]
      )
      expect(openAddTaskDialog).not.toHaveBeenCalled()
      expect(toastAddMock).not.toHaveBeenCalled()
      if (!loginBeforeResponse)
        expect(await operatorLogin('test-token')).toBe(true)
      expect(useRetryParametersStore.getState().targets).toEqual([])
    }
  )

  it('rechecks write readiness before opening a form after the capability query', async () => {
    const task = makeTask({ status: TaskStatus.Error })
    let resolve!: (ids: string[]) => void
    vi.mocked(transport.invoke).mockImplementationOnce(
      () =>
        new Promise<string[]>((done) => {
          resolve = done
        })
    )
    const { result } = renderHook(() => useTaskActions([task]))
    const retry = result.current.onRetry()
    vi.mocked(taskWritesAvailable).mockReturnValue(false)
    resolve([])
    await retry
    expect(useRetryParametersStore.getState().targets).toEqual([])
    expect(transport.invoke).toHaveBeenCalledTimes(1)
  })

  it('onRetry() dispatches nothing for a Mux-kind Error task', async () => {
    const tasks = [
      makeTask({ id: 'm', status: TaskStatus.Error, kind: TaskKind.Mux }),
    ]
    const { result } = renderHook(() => useTaskActions(tasks))
    await result.current.onRetry()
    expect(transport.invoke).not.toHaveBeenCalled()
  })

  it('onRemove does not dispatch directly', () => {
    const tasks = [makeTask({ id: 'a', status: TaskStatus.Downloading })]
    const { result } = renderHook(() => useTaskActions(tasks))
    result.current.onRemove({ shift: false })
    expect(transport.invoke).not.toHaveBeenCalled()
  })

  it('correctly counts redownload-eligible completed tasks', () => {
    const tasks = [
      makeTask({ id: 'a', status: TaskStatus.Completed }),
      makeTask({ id: 'b', status: TaskStatus.Downloading }),
      makeTask({ id: 'c', status: TaskStatus.Error }),
      makeTask({ id: 'd', status: TaskStatus.Completed, kind: TaskKind.Mux }),
    ]
    const { result } = renderHook(() => useTaskActions(tasks))
    expect(result.current.redownloadCount).toBe(1) // Only task a is eligible.
  })

  it('onRedownload({ alt: true }) opens dialog with prefilled parameters', async () => {
    const task = makeTask({ id: 'comp', status: TaskStatus.Completed })
    ;(transport.invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      dir: '/downloads',
      header: ['Cookie: session=123'],
    })
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRedownload({ alt: true })

    expect(transport.invoke).toHaveBeenCalledWith(
      Queries.GetEngineTaskOptions,
      'gid-1'
    )
    expect(openAddTaskDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        tab: 'links',
        cookie: 'session=123',
        saveDir: '/downloads',
      })
    )
  })

  it('onRedownload opens overwrite confirm dialog when output file exists', async () => {
    const task = makeTask({ id: 'comp', status: TaskStatus.Completed })
    ;(transport.invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (channel) => {
        if (channel === Queries.CheckTaskFileExists) {
          return { exists: true }
        }
        return { ok: true }
      }
    )
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRedownload({ alt: false })

    expect(transport.invoke).toHaveBeenCalledWith(Queries.CheckTaskFileExists, {
      taskId: 'comp',
    })
    expect(useRedownloadOverwriteStore.getState().open).toBe(true)
    expect(useRedownloadOverwriteStore.getState().target?.id).toBe('comp')
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.CreateTask,
      expect.anything()
    )

    // The user confirms re-downloading in the dialog.
    await result.current.confirmRedownloadOverwrite()
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.CreateTask,
      expect.objectContaining({
        uris: ['http://example.com/x'],
      })
    )
    expect(useRedownloadOverwriteStore.getState().open).toBe(false)
  })

  it.each(['direct', 'confirm', 'edit'])(
    'uses the saved directory when engine options are unavailable: %s',
    async (mode) => {
      const task = makeTask({ status: TaskStatus.Completed })
      vi.mocked(transport.invoke).mockImplementation(async (channel) => {
        if (channel === Queries.CheckTaskFileExists) {
          return { exists: mode === 'confirm' }
        }
        if (channel === Queries.GetEngineTaskOptions) return null
        return { ok: true }
      })
      const { result } = renderHook(() => useTaskActions([task]))

      await result.current.onRedownload({ alt: mode === 'edit' })
      if (mode === 'confirm') {
        await result.current.confirmRedownloadOverwrite()
      }

      const expected = expect.objectContaining({
        saveDir: '/tmp',
        filename: 'sample',
      })
      if (mode === 'edit') {
        expect(openAddTaskDialog).toHaveBeenCalledWith(expected)
      } else {
        expect(transport.invoke).toHaveBeenCalledWith(
          Commands.CreateTask,
          expected
        )
      }
    }
  )

  it('onRedownload directly creates task when output file does not exist', async () => {
    const task = makeTask({ id: 'comp', status: TaskStatus.Completed })
    ;(transport.invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (channel) => {
        if (channel === Queries.CheckTaskFileExists) {
          return { exists: false }
        }
        return { ok: true }
      }
    )
    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRedownload({ alt: false })

    expect(transport.invoke).toHaveBeenCalledWith(Queries.CheckTaskFileExists, {
      taskId: 'comp',
    })
    expect(useRedownloadOverwriteStore.getState().open).toBe(false)
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.CreateTask,
      expect.objectContaining({
        uris: ['http://example.com/x'],
      })
    )
  })

  it('onRedownload warns and falls back to dialog if original credentials expired', async () => {
    // This task requires credentials and cannot be replayed from its URI alone.
    const task = makeTask({
      id: 'comp-cred',
      status: TaskStatus.Completed,
      instances: [
        {
          instanceId: 'inst-1',
          motrixId: 'comp-cred',
          gid: 'gid-cred',
          phase: TaskInstancePhase.HttpDownload,
          status: TaskStatus.Completed,
          progress: 100,
          totalBytes: 1000,
          downloadedBytes: 1000,
          uploadedBytes: 0,
          diskPath: '/tmp/sample',
          transitionPhase: TransitionPhase.Idle,
          uris: ['http://example.com/file'],
          uriHash: null,
          payload: {
            directReplay: {
              version: 1,
              requestModifiers: ['cookies'],
              replayability: 'requires-credentials',
            },
          },
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    })

    ;(transport.invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (channel) => {
        if (channel === Queries.CheckTaskFileExists) {
          return { exists: false }
        }
        if (channel === Queries.GetEngineTaskOptions) {
          return null // Simulate an engine restart or expired credentials.
        }
        return { ok: true }
      }
    )

    const { result } = renderHook(() => useTaskActions([task]))
    await result.current.onRedownload({ alt: false })

    expect(toastAddMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
      })
    )
    expect(openAddTaskDialog).toHaveBeenCalled()
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.CreateTask,
      expect.anything()
    )
  })
})
