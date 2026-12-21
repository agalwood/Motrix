import '@renderer/lib/i18n'
import '@testing-library/jest-dom/vitest'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import { Queries } from '@shared/protocol/queries'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EffectiveTrackerPanel } from './effective-tracker-panel'

vi.mock('@renderer/lib/transport', () => ({
  transport: { invoke: vi.fn(), on: vi.fn(), off: vi.fn() },
}))

const SETTINGS_RESPONSE = {
  tracker: {
    sourcesEnabled: true,
    sources: [
      {
        id: 'a',
        label: 'A',
        url: 'http://a',
        builtin: true,
        enabled: true,
        cdn: false,
      },
    ],
    blacklistEnabled: true,
    blacklistSources: [],
  },
}

const TRACKER_LIST_RESPONSE = {
  effective: [],
  blacklist: [],
  healthMap: {},
  sourceMap: {},
  lastSyncAt: null,
  lastProbeAt: null,
}

describe('<EffectiveTrackerPanel>', () => {
  beforeEach(() => {
    vi.mocked(transport.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === Commands.UpdateSettings) return { saved: true }
      if (cmd === Queries.GetSettings) return SETTINGS_RESPONSE
      if (cmd === Queries.GetTrackerList) return TRACKER_LIST_RESPONSE
      return undefined
    })
  })
  afterEach(() => vi.clearAllMocks())

  it('renders switch hydrated from settings.tracker.sourcesEnabled', async () => {
    render(<EffectiveTrackerPanel />)
    const sw = await screen.findByRole('switch')
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))
  })

  it('clicking the switch calls UpdateSettings with the new value', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    render(<EffectiveTrackerPanel />)
    const sw = await screen.findByRole('switch')
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))
    await user.click(sw)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.UpdateSettings, {
      tracker: { sourcesEnabled: false },
    })
  })

  it('renders effective list rows with URL and health columns', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === Commands.UpdateSettings) return { saved: true }
      if (cmd === Queries.GetSettings) return SETTINGS_RESPONSE
      if (cmd === Queries.GetTrackerList)
        return {
          effective: [
            'udp://x:80',
            'udp://y:80',
            'udp://slow:80',
            'udp://failed:80',
          ],
          blacklist: [],
          healthMap: {
            'udp://x:80': { status: 'healthy', lastProbeMs: 12 },
            'udp://slow:80': { status: 'slow', lastProbeMs: 3100 },
            'udp://failed:80': { status: 'unreachable', lastProbeMs: null },
          },
          sourceMap: { 'udp://x:80': ['a'] },
          lastSyncAt: 0,
          lastProbeAt: 0,
        }
      return undefined
    })
    render(<EffectiveTrackerPanel />)
    await screen.findByText('udp://x:80')
    expect(screen.getByText('udp://y:80')).toBeInTheDocument()
    expect(screen.getByText('Reachable')).toBeInTheDocument()
    expect(screen.getByText('Unconfirmed')).toBeInTheDocument()
    expect(screen.getByText('Slow')).toBeVisible()
    expect(screen.getByText('Failed')).toBeVisible()
    expect(screen.getByText('3100 ms')).toBeVisible()
    expect(screen.getByText('12 ms')).toBeVisible()
  })

  it('shows disabled hint when sourcesEnabled is false', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === Commands.UpdateSettings) return { saved: true }
      if (cmd === Queries.GetSettings)
        return {
          tracker: { ...SETTINGS_RESPONSE.tracker, sourcesEnabled: false },
        }
      if (cmd === Queries.GetTrackerList) return TRACKER_LIST_RESPONSE
      return undefined
    })
    render(<EffectiveTrackerPanel />)
    expect(await screen.findByText(/turn on/i)).toBeInTheDocument()
  })

  it('only commits pins and exclusions after a valid non-conflicting edit', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    render(<EffectiveTrackerPanel />)
    await user.click(screen.getByRole('button', { name: 'Custom trackers' }))
    const pin = await screen.findByRole('textbox', { name: 'Pinned' })
    const excluded = screen.getByRole('textbox', { name: 'Excluded' })
    const gateway = 'http://127.0.0.1:9000/announce'
    fireEvent.change(pin, { target: { value: gateway } })
    fireEvent.change(excluded, { target: { value: gateway } })
    const apply = screen.getByRole('button', { name: 'Apply' })
    expect(apply).toBeDisabled()
    fireEvent.change(excluded, { target: { value: 'udp://old.test:80' } })
    await user.click(apply)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.UpdateSettings, {
      tracker: { pinned: [gateway], excluded: ['udp://old.test:80'] },
    })
  })

  it('filters list by page-level search prop', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (cmd: string) => {
      if (cmd === Commands.UpdateSettings) return { saved: true }
      if (cmd === Queries.GetSettings) return SETTINGS_RESPONSE
      if (cmd === Queries.GetTrackerList)
        return {
          effective: ['udp://alpha', 'udp://beta'],
          blacklist: [],
          healthMap: {},
          sourceMap: {},
          lastSyncAt: 0,
          lastProbeAt: 0,
        }
      return undefined
    })
    render(<EffectiveTrackerPanel filter="alpha" />)
    await screen.findByText('udp://alpha')
    expect(screen.queryByText('udp://beta')).not.toBeInTheDocument()
  })
})
