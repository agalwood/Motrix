import '@renderer/lib/i18n'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import type {
  DownloadQueuesSnapshot,
  DownloadQueueView,
} from '@shared/schemas/download-queue'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueuesPage } from './queues-page'

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    platform: 'linux',
  },
}))
vi.mock('@renderer/hooks/use-task-list', () => ({
  useTaskList: () => ({ tasks: [] }),
}))

const queue = (over: Partial<DownloadQueueView> = {}): DownloadQueueView => ({
  id: 'default',
  name: '',
  enabled: true,
  paused: false,
  pausedByAll: false,
  forcedAt: null,
  maxConcurrent: 3,
  schedule: null,
  items: [],
  status: 'idle',
  activeCount: 0,
  nextStart: null,
  nextStop: null,
  engineError: false,
  ...over,
})

let snapshot: DownloadQueuesSnapshot
const commands = () =>
  vi
    .mocked(transport.invoke)
    .mock.calls.filter(([channel]) => channel === Commands.DownloadQueue)
    .map(([, command]) => command)

beforeEach(() => {
  snapshot = {
    globalLimit: 5,
    queues: [
      queue(),
      queue({
        id: 'night',
        name: 'Night',
        status: 'scheduled',
        items: [
          { taskId: 'a', held: false, manual: false, owned: false },
          { taskId: 'b', held: true, manual: false, owned: false },
        ],
      }),
    ],
  }
  vi.mocked(transport.invoke).mockImplementation(async (channel: string) =>
    channel === Commands.DownloadQueue ? { ok: true, id: 'new' } : snapshot
  )
})
afterEach(() => {
  cleanup()
  vi.mocked(transport.invoke).mockReset()
})

const card = async (name: string) =>
  within(await screen.findByRole('listitem', { name }))

describe('QueuesPage', () => {
  it('starts a waiting queue, pauses an open one and protects the default', async () => {
    render(<QueuesPage />)
    const night = await card('Night')
    fireEvent.click(night.getByRole('button', { name: 'Start Night' }))
    const main = await card('Main queue')
    fireEvent.click(main.getByRole('button', { name: 'Pause Main queue' }))
    expect(main.queryByRole('button', { name: /^Delete/ })).toBeNull()
    await waitFor(() =>
      expect(commands()).toEqual([
        { action: 'start', id: 'night' },
        { action: 'pause', id: 'default' },
      ])
    )
  })

  it('reorders with labelled buttons', async () => {
    render(<QueuesPage />)
    const night = await card('Night')
    expect(night.getByRole('button', { name: 'Move a up' })).toHaveProperty(
      'disabled',
      true
    )
    fireEvent.click(night.getByRole('button', { name: 'Move b up' }))
    await waitFor(() =>
      expect(commands()).toEqual([
        { action: 'move', id: 'night', taskId: 'b', toIndex: 0 },
      ])
    )
  })

  it('creates a queue with a custom limit and an overnight schedule', async () => {
    render(<QueuesPage />)
    await card('Night')
    fireEvent.click(screen.getByRole('button', { name: 'New queue' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(dialog.getByRole('alert').textContent).toBe('Enter a queue name.')
    fireEvent.change(dialog.getByLabelText('Name'), {
      target: { value: 'Weekend' },
    })
    fireEvent.click(dialog.getByRole('button', { name: '2' }))
    fireEvent.click(dialog.getByRole('switch', { name: 'Run on a schedule' }))
    fireEvent.change(dialog.getByLabelText('Start time'), {
      target: { value: '23:30' },
    })
    fireEvent.change(dialog.getByLabelText('Stop time'), {
      target: { value: '06:00' },
    })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(commands()).toHaveLength(2))
    expect(commands()).toEqual([
      { action: 'create', name: 'Weekend', maxConcurrent: 2 },
      {
        action: 'update',
        id: 'new',
        name: 'Weekend',
        maxConcurrent: 2,
        schedule: expect.objectContaining({
          enabled: true,
          kind: 'weekly',
          days: [0, 1, 2, 3, 4, 5, 6],
          startTime: '23:30',
          stopTime: '06:00',
        }),
      },
    ])
  })
})
