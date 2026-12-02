import { makeMediaProgress } from '@test-utils/media-progress'
import '@testing-library/jest-dom/vitest'

import { vi } from 'vitest'

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn(),
    off: vi.fn(),
  },
}))
vi.mock('@renderer/lib/open-add-task-dialog', () => ({
  openAddTaskDialog: vi.fn().mockResolvedValue(undefined),
}))

import '@renderer/lib/i18n'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { transport } from '@renderer/lib/transport'
import { DownloadErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import type { DownloadTask } from '@shared/types/task'
import {
  makeDefaultBtExtension,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { OverviewTab } from './overview-tab'
import { useRetryParametersStore } from './retry-parameters-store'

function renderOverviewTab(task: DownloadTask) {
  return render(
    <TooltipProvider>
      <OverviewTab task={task} />
    </TooltipProvider>
  )
}

const task: DownloadTask = {
  id: 't',
  engineTaskId: 'g',
  name: 'x',
  kind: TaskKind.Bt,
  instances: [],
  type: TaskType.Bt,
  status: TaskStatus.Downloading,
  progress: 0.78,
  totalBytes: 1_200_000_000,
  downloadedBytes: 936_000_000,
  downloadSpeed: 12_400_000,
  uploadSpeed: 1_200_000,
  etaSeconds: 32,
  saveDir: '/d',
  createdAt: 0,
  updatedAt: 0,
  finishedAt: null,
  errorMessage: null,
  uris: [''],
  uploadedBytes: 0,
  uploadedBytesBaseline: 0,
  fileCount: 42,
  connections: 0,
  pieceLength: 1_048_576,
  infoHash: 'abc',
  errorCode: null,
  errorDetailKey: null,
  errorDetailParams: null,
  diagnosisRevision: 0,
  metadataProgress: 1,
  priority: 0,
  category: null,
  dlLimit: 0,
  ulLimit: 0,
  filename: 'x',
  sizeWhenDone: 1_200_000_000,
  diskPath: '/d/x.motrix/',
  finalPath: '/d/x/',
  finalName: 'x',
  transitionPhase: TransitionPhase.Idle,
  torrentMetaPath: null,
  source: 'user',
  sourceMeta: null,
  bt: {
    peers: 18,
    seeds: 3,
    seedsKnown: true,
    ratio: 0.24,
    trackers: [],
    selectedFiles: [],
    peersInSwarm: 41,
    seedsInSwarm: 8,
    announceList: [],
    comment: null,
    isPrivate: false,
    magnetUri: null,
    sequentialDownload: false,
  },
}

function magnetMetadataInstance(taskId: string): DownloadTask['instances'][0] {
  return {
    instanceId: `meta:${taskId}`,
    motrixId: taskId,
    gid: 'metadata-gid',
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
  }
}

describe('OverviewTab', () => {
  it('explains a historical magnet handoff failure without presenting metadata as payload progress', () => {
    renderOverviewTab({
      ...task,
      type: TaskType.Magnet,
      status: TaskStatus.Error,
      errorDetailKey: 'task.recovery.startup.torrentMetaMissing',
      totalBytes: 728,
      sizeWhenDone: 728,
      downloadedBytes: 728,
      progress: 1,
      finalName: '',
      diskPath: '',
    })
    expect(
      screen.getByText(
        'The download could not be restored from the magnet metadata stage.'
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(/add the original magnet link or torrent file/)
    ).toBeInTheDocument()
    expect(screen.queryByText(/728|100\.0%/)).not.toBeInTheDocument()
  })

  it('distinguishes a stalled connected peer set from no connected peers', () => {
    const stalled = { ...task, downloadSpeed: 0 }
    const view = renderOverviewTab(stalled)
    expect(
      screen.getByText(
        /Peers are connected and the current download speed is zero/
      )
    ).toBeInTheDocument()
    view.unmount()
    renderOverviewTab({ ...stalled, bt: makeDefaultBtExtension() })
    expect(
      screen.getByText(/No connected peers are currently reported/)
    ).toBeInTheDocument()
    expect(screen.getByText('DHT node count')).toBeInTheDocument()
  })

  it('shows ongoing metadata resolution separately from zero-speed payload transfer', () => {
    renderOverviewTab({
      ...task,
      type: TaskType.Magnet,
      status: TaskStatus.FetchingMetadata,
      downloadSpeed: 0,
    })
    expect(screen.getByText(/Fetching torrent metadata/)).toBeInTheDocument()
    expect(
      screen.queryByText(/No connected peers are currently reported/)
    ).not.toBeInTheDocument()
  })

  it('distinguishes a reported zero from an unavailable seeder count', () => {
    const bt = makeDefaultBtExtension()
    const view = renderOverviewTab({ ...task, bt: { ...bt, seedsKnown: true } })
    expect(screen.getByText('Seeds').parentElement).toHaveTextContent('Seeds0')
    view.unmount()
    renderOverviewTab({ ...task, bt: { ...bt, seedsKnown: false } })
    expect(screen.getByText('Seeds').parentElement).toHaveTextContent(
      'SeedsNot available'
    )
  })

  beforeEach(() => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(),
      },
    })
  })

  it('renders all four cards with content', () => {
    renderOverviewTab(task)
    expect(screen.getByText(/transfer/i)).toBeInTheDocument()
    expect(screen.getByText(/network/i)).toBeInTheDocument()
    expect(screen.getByText('0.24')).toBeInTheDocument()
    expect(screen.getByText('18')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.queryByText('18/41')).not.toBeInTheDocument()
    expect(screen.queryByText('3/8')).not.toBeInTheDocument()
  })

  it('copies the raw info hash', async () => {
    renderOverviewTab(task)
    await userEvent.click(screen.getByRole('button'))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('abc')
  })

  describe('Error status', () => {
    it('renders the reason and hint for a DiskFull error', () => {
      renderOverviewTab({
        ...task,
        status: TaskStatus.Error,
        errorCode: DownloadErrorCode.DiskFull,
      })
      expect(screen.getByText('Disk is full')).toBeInTheDocument()
      expect(
        screen.getByText(
          'Free up disk space or change the save folder, then retry'
        )
      ).toBeInTheDocument()
    })

    it('hides the hint for a ServerError (no hint key in the catalog)', () => {
      const { container } = renderOverviewTab({
        ...task,
        status: TaskStatus.Error,
        errorCode: DownloadErrorCode.ServerError,
      })
      expect(screen.getByText('Server returned an error')).toBeInTheDocument()
      expect(
        container.querySelector('[data-slot="alert-description"]')
      ).not.toBeInTheDocument()
    })

    it('shows the raw error message as inline technical detail', () => {
      renderOverviewTab({
        ...task,
        status: TaskStatus.Error,
        errorCode: DownloadErrorCode.NetworkError,
        errorMessage: 'ECONNREFUSED 127.0.0.1:9999',
      })
      const technicalDetail = screen.getByText('ECONNREFUSED 127.0.0.1:9999')
      const alertDescription = technicalDetail.closest(
        '[data-slot="alert-description"]'
      )

      expect(technicalDetail).toBeInTheDocument()
      expect(alertDescription).toHaveClass('min-w-0')
      expect(alertDescription).toContainElement(
        screen.getByText('Check your network connection, then retry')
      )
      expect(alertDescription?.parentElement).toContainElement(
        screen.getByText('Network connection failed')
      )
    })

    it('hides retry for a Mux-kind error task (not rebuildable)', () => {
      renderOverviewTab({
        ...task,
        status: TaskStatus.Error,
        kind: TaskKind.Mux,
        type: TaskType.Http,
        uris: ['https://example.com/x'],
        errorCode: DownloadErrorCode.NetworkError,
      })
      expect(
        screen.queryByRole('button', { name: 'Retry' })
      ).not.toBeInTheDocument()
    })

    it('offers a request form for an HTTP error without replay credentials', async () => {
      useRetryParametersStore.getState().close()
      renderOverviewTab({
        ...task,
        id: 'http-error',
        status: TaskStatus.Error,
        kind: TaskKind.Direct,
        type: TaskType.Http,
        uris: ['https://example.com/x'],
        errorCode: DownloadErrorCode.NetworkError,
      })
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(useRetryParametersStore.getState().targets[0]?.id).toBe(
        'http-error'
      )
      expect(transport.invoke).not.toHaveBeenCalledWith(Commands.RetryTasks, [
        'http-error',
      ])
      useRetryParametersStore.getState().close()
    })

    it('shows retry for a BT error task with its sidecar and dispatches RetryTasks', () => {
      renderOverviewTab({
        ...task,
        id: 'bt-error',
        status: TaskStatus.Error,
        kind: TaskKind.Bt,
        type: TaskType.Bt,
        torrentMetaPath: '/sidecar/x.torrent',
        errorCode: DownloadErrorCode.NetworkError,
      })
      const retryButton = screen.getByRole('button', { name: 'Retry' })
      fireEvent.click(retryButton)
      expect(transport.invoke).toHaveBeenCalledWith(Commands.RetryTasks, [
        'bt-error',
      ])
    })

    it('submits the publisher digest only with the quarantined task retry', async () => {
      renderOverviewTab({
        ...task,
        id: 'quarantined',
        status: TaskStatus.Error,
        type: TaskType.Http,
        kind: TaskKind.Direct,
        transitionPhase: TransitionPhase.Renaming,
        errorDetailKey: 'task.error.detail.sourceHash',
      })
      const input = screen.getByRole('textbox')
      const retry = screen.getByRole('button', { name: 'Retry' })
      expect(retry).toBeDisabled()
      fireEvent.change(input, { target: { value: 'abc' } })
      expect(retry).toBeDisabled()
      const digest = 'ac'.repeat(32)
      fireEvent.change(input, { target: { value: digest } })
      await userEvent.click(retry)
      expect(transport.invoke).toHaveBeenCalledWith(Commands.ReAddTask, {
        taskId: 'quarantined',
        sha256: digest,
      })
    })

    it('adds Retry to the timeout Alert for unresolved magnet metadata', () => {
      renderOverviewTab({
        ...task,
        id: 'magnet-timeout',
        status: TaskStatus.Error,
        kind: TaskKind.Bt,
        type: TaskType.Magnet,
        torrentMetaPath: null,
        errorCode: DownloadErrorCode.Timeout,
        instances: [magnetMetadataInstance('magnet-timeout')],
      })

      expect(screen.getByText('Download timed out')).toBeInTheDocument()
      expect(
        screen.getByText(
          'Check your connection speed and stability, then retry'
        )
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(transport.invoke).toHaveBeenCalledWith(Commands.RetryTasks, [
        'magnet-timeout',
      ])
    })
  })
})

it('separates completed segment downloads from active mux progress and unknown output size', () => {
  renderOverviewTab({
    ...task,
    kind: TaskKind.Hls,
    type: TaskType.Http,
    progress: 1,
    mediaProgress: makeMediaProgress({
      phase: 'muxing',
      download: {
        progress: 1,
        completedParts: 1000,
        totalParts: 1000,
        totalBytes: null,
      },
      muxProgress: 0.42,
    }),
  })
  expect(screen.getByText('100.0%')).toBeInTheDocument()
  expect(screen.getByText('42.0%')).toBeInTheDocument()
  expect(screen.getByText('1000 / 1000 segments')).toBeInTheDocument()
  expect(screen.getByText('Merging')).toBeInTheDocument()
  expect(screen.getByText('Output size').parentElement).toHaveTextContent('—')
  expect(screen.getByText('Download ETA').parentElement).toHaveTextContent('—')
})
