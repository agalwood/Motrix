import { makeMediaProgress } from '@test-utils/media-progress'
import '@testing-library/jest-dom/vitest'

import { vi } from 'vitest'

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
import { DownloadErrorCode } from '@shared/errors'
import { Queries } from '@shared/protocol/queries'
import type { DownloadTask } from '@shared/types/task'
import {
  makeDefaultBtExtension,
  TaskKind,
  TaskStatus,
  TaskType,
} from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { act, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { formatTaskTimestamp } from './format-task-timestamp'
import { TaskRow } from './task-row'

function fake(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return makeDownloadTask({
    id: 't',
    engineTaskId: 'g',
    name: 'ubuntu.iso',
    progress: 0.42,
    totalBytes: 4_700_000_000,
    downloadedBytes: 2_000_000_000,
    downloadSpeed: 4_100_000,
    etaSeconds: 680,
    saveDir: '/Downloads',
    uris: ['https://example.com/ubuntu.iso'],
    fileCount: 1,
    connections: 32,
    filename: 'ubuntu.iso',
    sizeWhenDone: 4_700_000_000,
    diskPath: '/Downloads/ubuntu.iso.motrix',
    finalPath: '/Downloads/ubuntu.iso',
    finalName: 'ubuntu.iso',
    ...overrides,
  })
}

const rowProps = {
  selected: false,
  focused: false,
  onClick: () => {},
  onCheckboxChange: () => {},
}

function getEtaCell(container: HTMLElement): Element {
  const row = container.firstElementChild
  const etaCell = row?.children.item(row.children.length - 4)
  if (!etaCell) throw new Error('TaskRow ETA cell not found')
  return etaCell
}

describe('TaskRow', () => {
  it('updates the completed row as its output disappears and returns', async () => {
    vi.useFakeTimers()
    try {
      const invoke = vi.mocked(transport.invoke)
      invoke.mockResolvedValueOnce({ exists: true })
      const task = fake({ status: TaskStatus.Completed, progress: 1 })
      await act(async () => {
        render(<TaskRow task={task} rowProps={rowProps} />)
      })
      expect(invoke).toHaveBeenCalledWith(Queries.CheckTaskFileExists, {
        taskId: task.id,
      })
      const status = screen.getByTestId('task-status-pill')
      expect(status).toHaveTextContent('Completed')

      invoke.mockResolvedValueOnce({ exists: false })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(status).toHaveTextContent('File missing')
      expect(screen.getByRole('row', { name: task.name })).toHaveAttribute(
        'aria-description',
        'File missing'
      )

      invoke.mockResolvedValueOnce({ exists: true })
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      expect(status).toHaveTextContent('Completed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the missing label visible when the status column is hidden', async () => {
    vi.mocked(transport.invoke).mockResolvedValueOnce({ exists: false })
    render(
      <TaskRow
        task={fake({ status: TaskStatus.Completed })}
        rowProps={rowProps}
        columns={[{ id: 'name', width: 240, visible: true }]}
      />
    )

    expect(await screen.findByText('File missing')).toBeInTheDocument()
  })

  it('does not mark a completed task missing when its output cannot be checked', async () => {
    vi.mocked(transport.invoke).mockResolvedValueOnce({
      exists: false,
      unavailable: true,
    })
    await act(async () => {
      render(
        <TaskRow
          task={fake({ status: TaskStatus.Completed })}
          rowProps={rowProps}
        />
      )
    })
    expect(screen.getByTestId('task-status-pill')).toHaveTextContent(
      'Completed'
    )
  })

  it('advances the bar within the same rounded display percentage', () => {
    const task = fake({ progress: 0.350625 })
    const { rerender } = render(<TaskRow task={task} rowProps={rowProps} />)
    expect(screen.getByText('35.1%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '35.0625'
    )
    rerender(
      <TaskRow task={{ ...task, progress: 0.3514 }} rowProps={rowProps} />
    )
    expect(screen.getByText('35.1%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '35.14'
    )
  })

  it('shows the transfer size until the merged file is measured and leaves unknown sizes blank', () => {
    const download = {
      progress: 0.761,
      completedParts: 1,
      totalParts: 2,
      totalBytes: 283_730_311,
    }
    const media = makeMediaProgress({ download })
    const task = fake({
      kind: TaskKind.Mux,
      mediaProgress: media,
      sizeWhenDone: 0,
    })
    const row = (overrides: Partial<DownloadTask> = {}) => (
      <TaskRow task={{ ...task, ...overrides }} rowProps={rowProps} />
    )
    const { rerender } = render(row())
    expect(screen.getByText('283.73 MB')).toBeInTheDocument()
    expect(screen.getByText('76.1%')).toBeInTheDocument()
    expect(screen.getAllByText('Downloading', { exact: true })).toHaveLength(1)
    rerender(row({ status: TaskStatus.Paused }))
    expect(screen.getByText('283.73 MB')).toBeInTheDocument()
    rerender(
      row({
        mediaProgress: makeMediaProgress({
          phase: 'muxing',
          download,
          muxProgress: 0.42,
        }),
      })
    )
    expect(screen.getByText('283.73 MB')).toBeInTheDocument()
    expect(screen.getByText('42.0%')).toBeInTheDocument()
    expect(screen.getByText('Merging', { exact: true })).toBeInTheDocument()
    rerender(
      row({
        mediaProgress: makeMediaProgress({
          download: { ...download, totalBytes: null },
        }),
      })
    )
    expect(screen.getAllByRole('gridcell')[2]).toHaveTextContent('—')
    rerender(row({ status: TaskStatus.Completed }))
    expect(screen.getAllByRole('gridcell')[2]).toHaveTextContent('—')
    rerender(
      row({
        status: TaskStatus.Completed,
        mediaProgress: { ...media, outputBytes: 280_000_000 },
      })
    )
    expect(screen.getByText('280.00 MB')).toBeInTheDocument()
  })

  it('shows media stages even with the status column hidden and exposes indeterminate progress', () => {
    const task = fake({
      kind: TaskKind.Hls,
      progress: 1,
      mediaProgress: makeMediaProgress(),
    })
    const { rerender } = render(
      <TaskRow
        task={task}
        rowProps={rowProps}
        columns={[
          { id: 'name', width: 240, visible: true },
          { id: 'progress', width: 160, visible: true },
        ]}
      />
    )
    expect(screen.getByText('Downloading 0.1%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '0.1'
    )
    rerender(
      <TaskRow
        task={{
          ...task,
          mediaProgress: makeMediaProgress({ phase: 'assembling' }),
        }}
        rowProps={rowProps}
        columns={[{ id: 'progress', width: 160, visible: true }]}
      />
    )
    expect(screen.getByText('Assembling —')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
    rerender(
      <TaskRow
        task={{
          ...task,
          mediaProgress: makeMediaProgress({
            phase: 'muxing',
            muxProgress: 0.42,
          }),
        }}
        rowProps={rowProps}
        columns={[{ id: 'progress', width: 160, visible: true }]}
      />
    )
    expect(screen.getByText('Merging 42.0%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '42'
    )
  })

  it('keeps a slow unfinished tail below 100% until bytes finish', () => {
    const task = fake({ progress: 0.995, downloadSpeed: 102400 })
    const { rerender } = render(<TaskRow task={task} rowProps={rowProps} />)
    expect(screen.getByText('99.5%')).toBeInTheDocument()
    expect(screen.queryByText('100.0%')).not.toBeInTheDocument()
    rerender(
      <TaskRow
        task={{ ...task, progress: 1, status: TaskStatus.Finalizing }}
        rowProps={rowProps}
      />
    )
    expect(screen.getByText('100.0%')).toBeInTheDocument()
    expect(screen.getByText('Finalizing')).toBeInTheDocument()
    expect(screen.queryByText('100 KB/s')).not.toBeInTheDocument()
  })

  it('renders task name and formatted size', () => {
    render(<TaskRow task={fake()} rowProps={rowProps} />)
    expect(screen.getByTitle('ubuntu.iso')).toBeInTheDocument()
    expect(screen.getByText(/4\.70 GB/)).toBeInTheDocument()
  })

  it.each([
    TaskStatus.Paused,
    TaskStatus.Completed,
    TaskStatus.Finalizing,
    TaskStatus.Queued,
    TaskStatus.MetadataReady,
    TaskStatus.Error,
    TaskStatus.Removed,
  ])('leaves inactive metrics blank for %s despite stale values', (status) => {
    render(
      <TaskRow
        task={fake({ status, downloadSpeed: 100, uploadSpeed: 100 })}
        rowProps={rowProps}
        columns={[
          { id: 'down', width: 100, visible: true },
          { id: 'up', width: 100, visible: true },
          { id: 'eta', width: 100, visible: true },
          { id: 'connections', width: 100, visible: true },
        ]}
      />
    )
    expect(
      screen
        .getAllByRole('gridcell')
        .slice(1)
        .map((cell) => cell.textContent)
    ).toEqual(['', '', '', ''])
  })

  it.each([0, 7])(
    'shows %i actual HTTP connections while downloading',
    (connections) => {
      render(
        <TaskRow
          task={fake({ connections })}
          rowProps={rowProps}
          columns={[{ id: 'connections', width: 100, visible: true }]}
        />
      )
      expect(screen.getAllByRole('gridcell')[1]).toHaveTextContent(
        String(connections)
      )
    }
  )

  it.each([TaskType.Bt, TaskType.Magnet])(
    'shows live %s peers including zero and clears them when paused or completed',
    (type) => {
      const task = fake({ type, bt: makeDefaultBtExtension({ peers: 7 }) })
      const { rerender } = render(
        <TaskRow
          task={task}
          rowProps={rowProps}
          columns={[{ id: 'connections', width: 100, visible: true }]}
        />
      )
      const cell = screen.getAllByRole('gridcell')[1]
      expect(cell).toHaveTextContent('7')

      for (const [status, expected] of [
        [TaskStatus.Downloading, '0'],
        [TaskStatus.FetchingMetadata, '0'],
        [TaskStatus.Seeding, '0'],
        [TaskStatus.Paused, ''],
        [TaskStatus.Completed, ''],
      ] as const) {
        rerender(
          <TaskRow
            task={{ ...task, status, bt: makeDefaultBtExtension() }}
            rowProps={rowProps}
            columns={[{ id: 'connections', width: 100, visible: true }]}
          />
        )
        expect(cell.textContent).toBe(expected)
      }
    }
  )

  it('distinguishes zero speed, inapplicable upload and unknown ETA', () => {
    render(
      <TaskRow
        task={fake({ downloadSpeed: 0, etaSeconds: 0 })}
        rowProps={rowProps}
        columns={[
          { id: 'down', width: 100, visible: true },
          { id: 'up', width: 100, visible: true },
          { id: 'eta', width: 100, visible: true },
        ]}
      />
    )
    expect(
      screen
        .getAllByRole('gridcell')
        .slice(1)
        .map((cell) => cell.textContent)
    ).toEqual(['0 B/s', '', '–'])
    expect(screen.getByText('–')).toHaveClass('text-muted-foreground')
  })

  it('retains upload speed while seeding and clears download metrics', () => {
    render(
      <TaskRow
        task={fake({
          type: TaskType.Bt,
          status: TaskStatus.Seeding,
          uploadSpeed: 1000,
        })}
        rowProps={rowProps}
        columns={[
          { id: 'down', width: 100, visible: true },
          { id: 'up', width: 100, visible: true },
          { id: 'eta', width: 100, visible: true },
        ]}
      />
    )
    expect(
      screen
        .getAllByRole('gridcell')
        .slice(1)
        .map((cell) => cell.textContent)
    ).toEqual(['', '1.0 KB/s', ''])
  })

  it('clears transfer metrics while media is being merged', () => {
    render(
      <TaskRow
        task={fake({
          kind: TaskKind.Hls,
          mediaProgress: makeMediaProgress({ phase: 'muxing' }),
        })}
        rowProps={rowProps}
        columns={[
          { id: 'down', width: 100, visible: true },
          { id: 'up', width: 100, visible: true },
          { id: 'eta', width: 100, visible: true },
        ]}
      />
    )
    expect(
      screen
        .getAllByRole('gridcell')
        .slice(1)
        .map((cell) => cell.textContent)
    ).toEqual(['', '', ''])
  })

  it.each([TaskStatus.Paused, TaskStatus.Completed, TaskStatus.Finalizing])(
    'clears stale ETA when a memoized task becomes %s',
    (status) => {
      const downloading = fake({
        status: TaskStatus.Downloading,
        etaSeconds: 2,
      })
      const { container, rerender } = render(
        <TaskRow task={downloading} rowProps={rowProps} />
      )

      expect(getEtaCell(container)).toHaveTextContent('00:02')

      rerender(
        <TaskRow task={{ ...downloading, status }} rowProps={rowProps} />
      )

      expect(getEtaCell(container)).toHaveTextContent(/^$/)
    }
  )

  it('applies selection background when selected', () => {
    const { container } = render(
      <TaskRow task={fake()} rowProps={{ ...rowProps, selected: true }} />
    )
    expect(container.firstChild).toHaveAttribute('aria-selected', 'true')
  })

  it('renders localized creation and completion timestamps and refreshes on completion', () => {
    const createdAt = Date.parse('2020-09-13T01:02:08Z')
    const finishedAt = Date.parse('2020-09-13T03:04:19Z')
    const task = fake({ createdAt })
    const { container, rerender } = render(
      <TaskRow task={task} rowProps={rowProps} />
    )
    const row = container.firstElementChild!
    expect(row.children.item(row.children.length - 2)).toHaveTextContent(
      formatTaskTimestamp(createdAt, 'en-US', Date.now())!.compact
    )
    expect(
      row.children.item(row.children.length - 2)?.querySelector('time')
    ).toHaveAttribute('datetime', '2020-09-13T01:02:08.000Z')
    expect(row.lastElementChild).toHaveTextContent('—')
    rerender(
      <TaskRow
        task={{ ...task, status: TaskStatus.Completed, finishedAt }}
        rowProps={rowProps}
      />
    )
    expect(row.lastElementChild).toHaveTextContent(
      formatTaskTimestamp(finishedAt, 'en-US', Date.now())!.compact
    )
    expect(row.lastElementChild?.querySelector('time')).toHaveAttribute(
      'datetime',
      '2020-09-13T03:04:19.000Z'
    )
  })

  it('does not present failure timestamps as completion or render invalid dates', () => {
    const { container, rerender } = render(
      <TaskRow
        task={fake({
          status: TaskStatus.Error,
          createdAt: 0,
          finishedAt: Date.now(),
        })}
        rowProps={rowProps}
      />
    )
    const row = container.firstElementChild!
    expect(row.children.item(row.children.length - 2)).toHaveTextContent('—')
    expect(row.lastElementChild).toHaveTextContent('—')
    rerender(
      <TaskRow
        task={fake({
          status: TaskStatus.Completed,
          createdAt: Number.NaN,
          finishedAt: 1e20,
        })}
        rowProps={rowProps}
      />
    )
    expect(row.children.item(row.children.length - 2)).toHaveTextContent('—')
    expect(row.lastElementChild).toHaveTextContent('—')
  })

  it('renders gracefully for magnet metadata pending (Plan B)', () => {
    // The DB-backed magnet metadata flow surfaces tasks with
    // status=FetchingMetadata, totalBytes=0, progress=0 immediately
    // on submit. The row must render without crashing and show the
    // "Fetching" status pill so the user knows the task is alive.
    render(
      <TaskRow
        task={fake({
          status: TaskStatus.FetchingMetadata,
          totalBytes: 0,
          downloadedBytes: 0,
          sizeWhenDone: 0,
          progress: 0,
          downloadSpeed: 0,
          uploadSpeed: 0,
        })}
        rowProps={rowProps}
      />
    )
    expect(screen.getByText('Fetching')).toBeInTheDocument()
    expect(screen.getByText('0.0%')).toBeInTheDocument()
  })

  describe('Error status', () => {
    it('shows the localized failure reason and carries the technical detail as the row title', () => {
      const { container } = render(
        <TaskRow
          task={fake({
            status: TaskStatus.Error,
            errorCode: DownloadErrorCode.DiskFull,
            errorMessage: 'ENOSPC: no space left on device',
          })}
          rowProps={rowProps}
        />
      )
      expect(container.firstChild).toHaveAttribute(
        'aria-description',
        'Disk is full'
      )
      expect(container.firstChild).toHaveAttribute(
        'title',
        'ENOSPC: no space left on device'
      )
    })

    it('hides the retry button for a Mux-kind error task (not rebuildable)', () => {
      render(
        <TaskRow
          task={fake({
            status: TaskStatus.Error,
            kind: TaskKind.Mux,
            errorCode: DownloadErrorCode.NetworkError,
          })}
          rowProps={rowProps}
        />
      )
      expect(
        screen.queryByRole('button', { name: 'Retry' })
      ).not.toBeInTheDocument()
    })

    it('hides the retry button for an HTTP error task even with uris (replay inputs are not persisted)', () => {
      render(
        <TaskRow
          task={fake({
            id: 'http-error',
            status: TaskStatus.Error,
            type: TaskType.Http,
            uris: ['https://example.com/ubuntu.iso'],
            errorCode: DownloadErrorCode.NetworkError,
          })}
          rowProps={rowProps}
        />
      )
      expect(
        screen.queryByRole('button', { name: 'Retry' })
      ).not.toBeInTheDocument()
    })

    it('does not add a retry button to a BT error row with a sidecar', () => {
      render(
        <TaskRow
          task={fake({
            id: 'bt-error',
            status: TaskStatus.Error,
            type: TaskType.Bt,
            torrentMetaPath: '/sidecar/x.torrent',
            errorCode: DownloadErrorCode.NetworkError,
          })}
          rowProps={rowProps}
        />
      )
      expect(
        screen.queryByRole('button', { name: 'Retry' })
      ).not.toBeInTheDocument()
    })

    it('keeps retry out of a memoized magnet row after a sidecar appears', () => {
      const errored = fake({
        id: 'magnet-error',
        status: TaskStatus.Error,
        type: TaskType.Magnet,
        torrentMetaPath: null,
        errorCode: DownloadErrorCode.BtMetadataFailed,
      })
      const { rerender } = render(
        <TaskRow task={errored} rowProps={rowProps} />
      )
      // Not yet rebuildable: no persisted .torrent sidecar to re-add from.
      expect(
        screen.queryByRole('button', { name: 'Retry' })
      ).not.toBeInTheDocument()

      rerender(
        <TaskRow
          task={{ ...errored, torrentMetaPath: '/sidecar/magnet.torrent' }}
          rowProps={rowProps}
        />
      )
      expect(
        screen.queryByRole('button', { name: 'Retry' })
      ).not.toBeInTheDocument()
    })
  })
})
