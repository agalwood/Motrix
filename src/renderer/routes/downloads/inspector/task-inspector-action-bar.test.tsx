import { RemoveTasksDialogHost } from '@renderer/routes/downloads/inspector/remove-tasks-dialog-host'
import { useRemoveTasksStore } from '@renderer/routes/downloads/inspector/remove-tasks-store'
import type { DownloadTask } from '@shared/types/task'
import { TaskKind, TaskStatus, TaskType } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import {
  fireEvent,
  render as renderBase,
  screen,
  waitFor,
} from '@testing-library/react'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function render(element: ReactElement) {
  return renderBase(
    <>
      <RemoveTasksDialogHost />
      {element}
    </>
  )
}
beforeEach(() =>
  useRemoveTasksStore.setState({ open: false, targets: [], busy: false })
)

vi.mock('@renderer/lib/transport', () => ({
  transport: { invoke: vi.fn().mockResolvedValue({ ok: true }) },
}))
vi.mock('@renderer/lib/open-add-task-dialog', () => ({
  openAddTaskDialog: vi.fn().mockResolvedValue(undefined),
}))
const { toastAddMock } = vi.hoisted(() => ({ toastAddMock: vi.fn() }))
vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: toastAddMock, close: vi.fn() },
}))

import '@renderer/lib/i18n'
import { transport } from '@renderer/lib/transport'
import { ErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import { TransportError } from '@shared/protocol/errors'
import { Queries } from '@shared/protocol/queries'
import { TaskInspectorActionBar } from './task-inspector-action-bar'

// Kept overrides: id:'t1' (≠ 'task-1'), name:'sample' (≠ 'task'),
// saveDir:'/tmp' (≠ ''), uris:['http://example.com/x'] (≠ []),
// fileCount:1 (≠ 0), filename:'sample' (≠ ''),
// diskPath:'/tmp/sample' (≠ ''), finalPath:'/tmp/sample' (≠ ''),
// finalName:'sample' (≠ '').
// Dropped: engineTaskId:'gid-1' (= default), kind:Direct (= default),
// type:Http (= default), status:Downloading (= default), all-zero/null/empty.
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

describe('TaskInspectorActionBar', () => {
  it('counts only the paused subset while keeping unrelated mixed-state actions available', async () => {
    vi.mocked(transport.invoke).mockClear()
    let finish!: (result: unknown) => void
    vi.mocked(transport.invoke).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    const selected = [
      makeTask({ id: 'active-a', type: TaskType.Bt }),
      makeTask({ id: 'active-b', type: TaskType.Bt }),
      makeTask({ id: 'already-paused', status: TaskStatus.Paused }),
      makeTask({ id: 'completed', status: TaskStatus.Completed }),
      makeTask({ id: 'failed', status: TaskStatus.Error }),
    ]
    const view = render(
      <TaskInspectorActionBar selected={selected} onClose={vi.fn()} />
    )
    fireEvent.click(screen.getByRole('button', { name: /^Pause\s*\(2\)$/ }))
    expect(
      screen.getByRole('button', { name: /^Pausing…\s*\(2\)$/ })
    ).toHaveProperty('disabled', true)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.PauseTasks, [
      'active-a',
      'active-b',
    ])
    // An early snapshot for one member must not unlock its Resume button.
    const updated = selected.map((task) =>
      task.id === 'active-a' ? { ...task, status: TaskStatus.Paused } : task
    )
    view.rerender(
      <TaskInspectorActionBar selected={updated} onClose={vi.fn()} />
    )
    const resume = screen.getByRole('button', { name: /^Resume\s*\(1\)$/ })
    expect(resume).toHaveProperty('disabled', false)
    fireEvent.click(resume)
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(Commands.ResumeTasks, [
        'already-paused',
      ])
    )
    finish({
      succeeded: ['active-a'],
      failed: [{ taskId: 'active-b', reason: 'test pause failed' }],
    })
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /^Pause\s*\(1\)$/ })
      ).toHaveProperty('disabled', false)
    )
    expect(
      screen.getByRole('button', { name: /^Resume\s*\(2\)$/ })
    ).toHaveProperty('disabled', false)
  })

  it('disables pause immediately and permits a retry after a failed request', async () => {
    vi.mocked(transport.invoke).mockClear()
    let reject!: (error: Error) => void
    vi.mocked(transport.invoke).mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail
      })
    )
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ type: TaskType.Bt })]}
        onClose={vi.fn()}
      />
    )
    const button = screen.getByRole('button', { name: 'Pause' })
    fireEvent.click(button)
    expect(button).toHaveProperty('disabled', true)
    expect(button.textContent).toContain('Pausing…')
    fireEvent.click(button)
    expect(transport.invoke).toHaveBeenCalledTimes(1)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.PauseTasks, ['t1'])
    reject(new Error('connection lost'))
    await waitFor(() => expect(button).toHaveProperty('disabled', false))
    expect(button.textContent).toContain('Pause')
    fireEvent.click(button)
    await waitFor(() => expect(transport.invoke).toHaveBeenCalledTimes(2))
  })

  it('asks the desktop for a live preview by task ID only', async () => {
    const task = makeTask({
      kind: TaskKind.Hls,
      engineTaskId: '',
      mediaProgress: {
        version: 1,
        phase: 'downloading',
        canPreview: true,
        download: {
          progress: 0.5,
          completedParts: 1,
          totalParts: 2,
          totalBytes: null,
        },
        muxProgress: null,
        outputBytes: null,
      },
    })
    render(<TaskInspectorActionBar selected={[task]} onClose={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Preview' })
    fireEvent.click(button)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.OpenTaskFile, {
      taskId: task.id,
      preview: true,
    })
    await waitFor(() => expect(button).toHaveProperty('disabled', false))
  })

  it('opens a completed file from the inspector and allows retry after failure', async () => {
    vi.mocked(transport.invoke).mockClear()
    let reject!: (error: Error) => void
    vi.mocked(transport.invoke).mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail
      })
    )
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ status: TaskStatus.Completed })]}
        onClose={vi.fn()}
      />
    )
    const button = screen.getByRole('button', { name: 'Open file' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(transport.invoke).toHaveBeenCalledTimes(1)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.OpenTaskFile, {
      taskId: 't1',
    })
    expect(button).toHaveProperty('disabled', true)
    reject(
      new TransportError(ErrorCode.TaskOpenAppFailed, 'Application removed')
    )
    await waitFor(() =>
      expect(toastAddMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Could not open file',
          description:
            'The system could not open this file. Check that its default app is still installed, or use Open folder to choose another app.',
          type: 'error',
        })
      )
    )
    await waitFor(() => expect(button).toHaveProperty('disabled', false))
    fireEvent.click(button)
    await waitFor(() => expect(transport.invoke).toHaveBeenCalledTimes(2))
  })

  it.each(
    [
      [makeTask({ status: TaskStatus.Downloading })],
      [makeTask({ status: TaskStatus.Finalizing })],
      [makeTask({ status: TaskStatus.Error })],
      [makeTask({ status: TaskStatus.Completed, fileCount: 2 })],
      [makeTask({ status: TaskStatus.Completed, finalPath: '', diskPath: '' })],
      [
        makeTask({ id: 'a', status: TaskStatus.Completed }),
        makeTask({ id: 'b', status: TaskStatus.Completed }),
      ],
    ].map((selected) => ({ selected }))
  )('hides Open file for ineligible selections: $selected', ({ selected }) => {
    render(<TaskInspectorActionBar selected={selected} onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Open file' })).toBeNull()
  })

  it('Downloading single: shows Pause + Copy URL + Remove', () => {
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ status: TaskStatus.Downloading })]}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('Pause')).toBeDefined()
    expect(screen.queryByText('Resume')).toBeNull()
    expect(screen.queryByText('Stop seeding')).toBeNull()
    expect(screen.getByText('Open folder')).toBeDefined()
    expect(screen.getByText('Copy URL')).toBeDefined()
    expect(screen.getByText('Remove')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined()
  })

  it('Seeding single (BT): shows Pause + Stop seeding + Remove', () => {
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ status: TaskStatus.Seeding, type: TaskType.Bt })]}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('Pause')).toBeDefined()
    expect(screen.getByText('Stop seeding')).toBeDefined()
  })

  it('Completed BT with torrentMetaPath: shows Re-seed', () => {
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({
            status: TaskStatus.Completed,
            type: TaskType.Bt,
            torrentMetaPath: '/sidecar/x.torrent',
          }),
        ]}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('Re-seed')).toBeDefined()
  })

  it('Completed HTTP: hides Re-seed', () => {
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({ status: TaskStatus.Completed, type: TaskType.Http }),
        ]}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByText('Re-seed')).toBeNull()
  })

  it('Error single (BT with sidecar): shows Retry', () => {
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({
            status: TaskStatus.Error,
            type: TaskType.Bt,
            torrentMetaPath: '/sidecar/x.torrent',
          }),
        ]}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('Retry')).toBeDefined()
  })

  it('Error single (HTTP): offers Retry to collect the missing parameters', () => {
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ status: TaskStatus.Error })]}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDefined()
  })

  it('Finalizing single: renders Pause and Remove disabled', () => {
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ status: TaskStatus.Finalizing })]}
        onClose={vi.fn()}
      />
    )
    const pauseBtn = screen.getByRole('button', { name: /Pause/ })
    expect(pauseBtn).toHaveProperty('disabled', true)
    const removeBtn = screen.getByRole('button', { name: /Remove/ })
    expect(removeBtn).toHaveProperty('disabled', true)
  })

  it('Mixed multi-selection: shows union with counts', () => {
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({ id: 'a', status: TaskStatus.Downloading }),
          makeTask({ id: 'b', status: TaskStatus.Paused }),
          makeTask({
            id: 'c',
            status: TaskStatus.Error,
            type: TaskType.Bt,
            torrentMetaPath: '/sidecar/x.torrent',
          }),
        ]}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText(/Pause/)).toBeDefined()
    expect(screen.getByText(/Resume/)).toBeDefined()
    expect(screen.getByText(/Retry/)).toBeDefined()
    expect(screen.getByText(/Remove/)).toBeDefined()
    // counts visible
    // Pause (1), Resume (1), Retry (1) — three buttons each show "(1)"
    expect(screen.getAllByText('(1)', { selector: 'span' })).toHaveLength(3)
    expect(screen.getByText('(3)', { selector: 'span' })).toBeDefined()
  })

  it('hides single-only buttons in multi-selection', () => {
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({ id: 'a', status: TaskStatus.Downloading }),
          makeTask({ id: 'b', status: TaskStatus.Downloading }),
        ]}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByText('Copy URL')).toBeNull()
    expect(screen.queryByText('Open folder')).toBeNull()
  })

  it('FetchingMetadata single: hides Open folder', () => {
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({
            type: TaskType.Magnet,
            status: TaskStatus.FetchingMetadata,
            diskPath: '/',
          }),
        ]}
        onClose={vi.fn()}
      />
    )

    expect(screen.queryByText('Open folder')).toBeNull()
    expect(screen.getByText('Copy URL')).toBeDefined()
  })

  it('MetadataReady magnet single: shows Select files and reopens the dialog on click', () => {
    vi.mocked(transport.invoke).mockClear()
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({
            type: TaskType.Magnet,
            status: TaskStatus.MetadataReady,
            diskPath: '/tmp/meta',
          }),
        ]}
        onClose={vi.fn()}
      />
    )
    const btn = screen.getByRole('button', { name: /Select files/ })
    expect(btn).toBeDefined()
    fireEvent.click(btn)
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.ReopenMagnetFileSelection,
      't1'
    )
  })

  it('shows failure feedback and allows retry from the inspector header', async () => {
    vi.mocked(transport.invoke).mockRejectedValueOnce(
      new Error('Metadata unavailable')
    )
    render(
      <TaskInspectorActionBar
        selected={[
          makeTask({ type: TaskType.Magnet, status: TaskStatus.MetadataReady }),
        ]}
        onClose={vi.fn()}
      />
    )
    const button = screen.getByRole('button', { name: 'Select files' })
    fireEvent.click(button)
    await waitFor(() =>
      expect(toastAddMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error' })
      )
    )
    expect(button.hasAttribute('disabled')).toBe(false)
  })

  it('non-MetadataReady single: hides Select files', () => {
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ status: TaskStatus.Downloading })]}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByText('Select files')).toBeNull()
  })

  it('counts hidden in single selection', () => {
    render(
      <TaskInspectorActionBar
        selected={[makeTask({ status: TaskStatus.Downloading })]}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByText('(1)')).toBeNull()
  })

  it.each([false, true])(
    'clicking Remove preserves Shift=%s in the confirmation dialog',
    (shift) => {
      render(
        <TaskInspectorActionBar
          selected={[makeTask({ status: TaskStatus.Downloading })]}
          onClose={vi.fn()}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: /Remove/ }), {
        shiftKey: shift,
      })
      expect(screen.getByText(/Remove “sample”\?/)).toBeDefined()
      expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe(
        String(shift)
      )
    }
  )

  describe('Copy URL', () => {
    beforeEach(() => {
      Object.assign(navigator, {
        clipboard: { writeText: vi.fn() },
      })
      // Per-case GetTaskDetail implementations must not leak forward.
      vi.mocked(transport.invoke).mockReset()
      vi.mocked(transport.invoke).mockResolvedValue({ ok: true })
    })

    it('HTTP task copies the source URL', async () => {
      render(
        <TaskInspectorActionBar
          selected={[
            makeTask({
              type: TaskType.Http,
              uris: ['https://example.com/file.zip'],
            }),
          ]}
          onClose={vi.fn()}
        />
      )
      const copyButton = screen.getByRole('button', { name: /Copy URL/ })
      expect(copyButton.querySelector('[data-icon="copy"]')).not.toBeNull()

      fireEvent.click(copyButton)
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
          'https://example.com/file.zip'
        )
      )
      expect(copyButton.querySelector('[data-icon="check"]')).not.toBeNull()
    })

    it('BT task with infoHash copies a magnet URI carrying name + trackers', async () => {
      // announceList is projected out of the broadcast; the click-time
      // fetch reads it through the full per-task detail.
      vi.mocked(transport.invoke).mockImplementation(async (channel) =>
        channel === Queries.GetTaskDetail
          ? {
              id: 't1',
              bt: {
                announceList: [['udp://t1/announce'], ['udp://t2/announce']],
                magnetUri: null,
              },
            }
          : { ok: true }
      )
      render(
        <TaskInspectorActionBar
          selected={[
            makeTask({
              name: 'demo',
              type: TaskType.Bt,
              infoHash: 'abc123',
              uris: [],
            }),
          ]}
          onClose={vi.fn()}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: /Copy URL/ }))
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
          'magnet:?xt=urn:btih:abc123&dn=demo' +
            '&tr=udp%3A%2F%2Ft1%2Fannounce' +
            '&tr=udp%3A%2F%2Ft2%2Fannounce'
        )
      )
    })

    it('BT task without bt data falls back to bare magnet from infoHash', async () => {
      render(
        <TaskInspectorActionBar
          selected={[
            makeTask({
              name: 'sample',
              type: TaskType.Bt,
              infoHash: 'abc123',
              uris: [],
            }),
          ]}
          onClose={vi.fn()}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: /Copy URL/ }))
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
          'magnet:?xt=urn:btih:abc123&dn=sample'
        )
      )
    })

    it('BT task with bt.magnetUri prefers it over infoHash', async () => {
      vi.mocked(transport.invoke).mockImplementation(async (channel) =>
        channel === Queries.GetTaskDetail
          ? {
              id: 't1',
              bt: {
                announceList: [],
                magnetUri: 'magnet:?xt=urn:btih:abc123&tr=udp://t/announce',
              },
            }
          : { ok: true }
      )
      render(
        <TaskInspectorActionBar
          selected={[
            makeTask({
              type: TaskType.Bt,
              infoHash: 'abc123',
              uris: [],
            }),
          ]}
          onClose={vi.fn()}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: /Copy URL/ }))
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
          'magnet:?xt=urn:btih:abc123&tr=udp://t/announce'
        )
      )
    })

    it('keeps the idle icon and reports an error when task details cannot load', async () => {
      vi.mocked(transport.invoke).mockRejectedValueOnce(
        new Error('detail unavailable')
      )
      render(
        <TaskInspectorActionBar
          selected={[
            makeTask({
              type: TaskType.Bt,
              infoHash: 'abc123',
              uris: [],
            }),
          ]}
          onClose={vi.fn()}
        />
      )

      const copyButton = screen.getByRole('button', { name: /Copy URL/ })
      fireEvent.click(copyButton)

      await waitFor(() => expect(toastAddMock).toHaveBeenCalledTimes(1))
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
      expect(copyButton.querySelector('[data-icon="copy"]')).not.toBeNull()
      expect(copyButton.querySelector('[data-icon="check"]')).toBeNull()
    })

    it('renders Re-download button for completed task and triggers re-download on click', async () => {
      const task = makeTask({
        id: 'completed-1',
        status: TaskStatus.Completed,
      })
      ;(transport.invoke as ReturnType<typeof vi.fn>).mockImplementation(
        async (channel) => {
          if (channel === Queries.CheckTaskFileExists) {
            return { exists: false }
          }
          return { ok: true }
        }
      )

      render(<TaskInspectorActionBar selected={[task]} onClose={vi.fn()} />)

      const redownloadButton = screen.getByRole('button', {
        name: /Re-download/,
      })
      expect(redownloadButton).toBeDefined()

      fireEvent.click(redownloadButton)

      await waitFor(() => {
        expect(transport.invoke).toHaveBeenCalledWith(
          Queries.CheckTaskFileExists,
          { taskId: 'completed-1' }
        )
      })
    })
  })
})
