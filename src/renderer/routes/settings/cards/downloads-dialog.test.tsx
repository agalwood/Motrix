import {
  downloadsSettingsResult,
  TEST_DOWNLOADS_REVISION,
} from '@test-utils/downloads-settings'
import '@test-utils/dom-animations'
import { setByteUnitSystem } from '@renderer/hooks/use-byte-format'
import '@testing-library/jest-dom/vitest'
import { i18n } from '@renderer/lib/i18n'
import { transport } from '@renderer/lib/transport'
import { ENGINE_PERFORMANCE_PROFILES } from '@shared/constants/engine-performance-profiles'
import { EXTERNAL_URLS } from '@shared/external-urls'
import { Commands } from '@shared/protocol/commands'
import { Queries } from '@shared/protocol/queries'
import { MAX_CONNECTIONS_PER_SERVER } from '@shared/schemas/engine-settings'
import { DEFAULT_SPEED_LIMIT_SETTINGS } from '@shared/schemas/speed-limit'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DownloadsDialog } from './downloads-dialog'

const { toastAddMock, runtime } = vi.hoisted(() => ({
  toastAddMock: vi.fn(),
  runtime: { platform: 'darwin' },
}))

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    get platform() {
      return runtime.platform
    },
  },
}))

vi.mock('@renderer/platform/services', () => ({
  usePlatformServices: () => ({
    kind: 'electron',
    pickSaveDir: vi.fn(async () => null),
  }),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: toastAddMock, close: vi.fn() },
}))

// Base UI Switch needs ResizeObserver in jsdom.
// The turtle="auto" sub-section renders Switches, so polyfill it here.
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver =
    MockResizeObserver as unknown as typeof ResizeObserver
}

const FIXTURE = {
  engine: {
    performanceProfile: 'auto',
    maxConcurrentDownloads: 5,
    maxConnectionPerServer: MAX_CONNECTIONS_PER_SERVER,
    split: 16,
    minSplitSize: 4 * 1024 * 1024,
    userAgent: 'Motrix/2.0',
    connectTimeout: 30,
    socketTimeout: 30,
    maxTries: 5,
    retryWait: 10,
    lowestSpeedLimit: 0,
    fileAllocation: 'none',
    remoteTime: false,
    diskCache: 32 * 1024 * 1024,
    sessionSaveInterval: 15,
    magnetResolveTimeout: 120,
    listenPort: 6881,
    dhtListenPort: 6881,
    dhtEnabled: true,
    btMaxPeers: 128,
    btEnableLpd: true,
    seedRatio: 1,
    seedTime: 60,
    rpcPort: 16800,
    rpcSecret: 'x',
    sqlite3Persistence: true,
    sqlite3DbPath: '',
    sqlite3HistoryLimit: -1,
  },
  speedLimit: DEFAULT_SPEED_LIMIT_SETTINGS,
}

afterEach(() => {
  cleanup()
  setByteUnitSystem('decimal')
})

describe('<DownloadsDialog>', () => {
  beforeEach(async () => {
    runtime.platform = 'darwin'
    await i18n.changeLanguage('en-US')
    vi.mocked(transport.invoke).mockReset()
    toastAddMock.mockReset()
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetDownloadsSettingsDraft)
        return downloadsSettingsResult(FIXTURE)
      return downloadsSettingsResult(FIXTURE)
    })
  })

  it.each(['darwin', 'web'])(
    'loads the saved HLS limit and saves only its changed value on %s',
    async (platform) => {
      runtime.platform = platform
      vi.mocked(transport.invoke).mockResolvedValue(
        downloadsSettingsResult({
          ...FIXTURE,
          media: { hlsMaxConcurrentSegments: 7 },
        })
      )
      const onClose = vi.fn()
      render(
        <DownloadsDialog
          open
          onClose={onClose}
          labelKey="settings.cards.downloads.title"
          descKey="settings.cards.downloads.desc"
        />
      )
      const input = await screen.findByRole('spinbutton', {
        name: 'Max concurrent HLS segments',
      })
      await waitFor(() => expect(input).toHaveValue(7))
      fireEvent.change(input, { target: { value: '4' } })
      expect(transport.invoke).not.toHaveBeenCalledWith(
        Commands.SaveDownloadsSettings,
        expect.anything()
      )
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(transport.invoke).toHaveBeenCalledWith(
          Commands.SaveDownloadsSettings,
          {
            expectedRevision: TEST_DOWNLOADS_REVISION,
            settings: { media: { hlsMaxConcurrentSegments: 4 } },
            directories: {
              addFavorites: [],
              removeFavorites: [],
              removeRecent: [],
            },
          }
        )
      )
      await waitFor(() => expect(onClose).toHaveBeenCalled())
    }
  )

  it('syncs HLS presets with manual input and saves the upper bound of 128', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const input = await screen.findByRole('spinbutton', {
      name: 'Max concurrent HLS segments',
    })
    await waitFor(() => expect(input).toBeEnabled())
    const row = within(input.closest('[data-slot="form-item"]') as HTMLElement)
    expect(row.getByRole('button', { name: '16' })).toHaveAttribute(
      'data-variant',
      'default'
    )
    for (const preset of [1, 4, 8, 16, 32, 64]) {
      fireEvent.click(row.getByRole('button', { name: String(preset) }))
      expect(input).toHaveValue(preset)
      expect(row.getByRole('button', { name: String(preset) })).toHaveAttribute(
        'data-variant',
        'default'
      )
    }
    fireEvent.change(input, { target: { value: '128' } })
    expect(
      row
        .getAllByRole('button')
        .every((button) => button.getAttribute('data-variant') === 'outline')
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(
        Commands.SaveDownloadsSettings,
        expect.objectContaining({
          settings: { media: { hlsMaxConcurrentSegments: 128 } },
        })
      )
    )
  })

  it.each(['0', '129', '1.5', ''])(
    'blocks an invalid HLS segment limit without saving: %s',
    async (value) => {
      render(
        <DownloadsDialog
          open
          onClose={vi.fn()}
          labelKey="settings.cards.downloads.title"
          descKey="settings.cards.downloads.desc"
        />
      )
      const input = await screen.findByRole('spinbutton', {
        name: 'Max concurrent HLS segments',
      })
      await waitFor(() => expect(input).toBeEnabled())
      fireEvent.change(input, { target: { value } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
      expect(transport.invoke).not.toHaveBeenCalledWith(
        Commands.SaveDownloadsSettings,
        expect.anything()
      )
    }
  )

  it('defaults desktop deletion to trash and saves only the chosen mode with a warning', async () => {
    // A previous host omits openingView. Other saves must still send only dirty fields.
    const snapshot = downloadsSettingsResult(FIXTURE)
    const { downloadsOpeningView: _legacyMissing, ...legacyApp } =
      snapshot.value.settings.app
    vi.mocked(transport.invoke).mockResolvedValue({
      ...snapshot,
      value: {
        ...snapshot.value,
        settings: { ...snapshot.value.settings, app: legacyApp },
      },
    })

    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const deletion = await screen.findByRole('combobox', {
      name: 'When deleting task files',
    })
    await waitFor(() =>
      expect(screen.getByLabelText(/default download folder/i)).toHaveValue(
        '/downloads'
      )
    )
    expect(deletion).toHaveTextContent('Move to trash')
    const user = userEvent.setup()
    await user.click(deletion)
    await user.click(
      await screen.findByRole('option', { name: 'Delete permanently' })
    )
    expect(
      screen.getByText('Deleted files cannot be restored from the trash.')
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          app: { fileDeletionMode: 'permanent' },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
  })

  it('hydrates a saved deletion mode and can switch back to trash', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetDownloadsSettingsDraft)
        return downloadsSettingsResult({
          ...FIXTURE,
          app: { fileDeletionMode: 'permanent' },
        })
      return downloadsSettingsResult(FIXTURE)
    })
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const deletion = await screen.findByRole('combobox', {
      name: 'When deleting task files',
    })
    await waitFor(() =>
      expect(deletion).toHaveTextContent('Delete permanently')
    )
    const user = userEvent.setup()
    await user.click(deletion)
    await user.click(
      await screen.findByRole('option', { name: 'Move to trash' })
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          app: { fileDeletionMode: 'trash' },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
  })

  it('hides the desktop deletion preference in the web client', async () => {
    runtime.platform = 'web'
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() =>
      expect(screen.getByLabelText(/default download folder/i)).toHaveValue(
        '/downloads'
      )
    )
    expect(
      screen.queryByRole('combobox', { name: 'When deleting task files' })
    ).not.toBeInTheDocument()
  })

  it('hydrates and submits dirty fields without restart confirm for non-RESTART change', async () => {
    const onClose = vi.fn()
    render(
      <DownloadsDialog
        open
        onClose={onClose}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    // Multiple inputs hydrate to "5" (maxConcurrentDownloads + maxTries),
    // so disambiguate by the unique min/max bounds of maxConcurrentDownloads.
    await waitFor(() => {
      const inputs = screen
        .getAllByDisplayValue('5')
        .filter((el) => el.getAttribute('min') === '1')
      expect(inputs.length).toBe(1)
    })
    const concurrent = screen
      .getAllByDisplayValue('5')
      .find((el) => el.getAttribute('min') === '1') as HTMLInputElement
    fireEvent.change(concurrent, { target: { value: '200' } })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          engine: { maxConcurrentDownloads: 200 },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
    expect(onClose).toHaveBeenCalled()
  })

  it.each([
    ['max connections per file', '129', 'Enter a whole number from 1 to 128.'],
    [
      'max connections per file',
      '1e100',
      'Enter a whole number from 1 to 128.',
    ],
    ['max connections per file', '1.5', 'Enter a whole number from 1 to 128.'],
    ['max connections per file', '', 'Enter a valid number.'],
    ['max connections per server', '65', 'Enter a whole number from 1 to 64.'],
    ['min segment size', '1025', 'Enter a number from 1 to 1024.'],
    ['min segment size', '0.5', 'Enter a number from 1 to 1024.'],
    ['disk cache', '129', 'Enter a number from 0 to 128.'],
    ['simultaneous downloads', '201', 'Enter a whole number from 1 to 200.'],
    ['connection timeout', '601', 'Enter a whole number from 1 to 600.'],
    ['maximum attempts', '-1', 'Enter a whole number from 0 to 100.'],
  ])(
    'blocks saving %s = %s with an inline error',
    async (label, value, message) => {
      const onClose = vi.fn()
      render(
        <DownloadsDialog
          open
          onClose={onClose}
          labelKey="settings.cards.downloads.title"
          descKey="settings.cards.downloads.desc"
        />
      )
      const user = userEvent.setup()
      await user.click(
        await screen.findByRole('combobox', { name: /download performance/i })
      )
      await user.click(await screen.findByRole('option', { name: /^custom$/i }))
      const input = screen.getByLabelText(new RegExp(label, 'i'))
      fireEvent.change(input, { target: { value } })
      await user.click(screen.getByRole('button', { name: /save/i }))

      expect(await screen.findByText(message)).toBeVisible()
      expect(input).toHaveAttribute('aria-invalid', 'true')
      await waitFor(() => expect(input).toHaveFocus())
      expect(transport.invoke).not.toHaveBeenCalledWith(
        Commands.SaveDownloadsSettings,
        expect.objectContaining({ settings: expect.anything() })
      )
      expect(onClose).not.toHaveBeenCalled()
    }
  )

  it('clears a validation error when a preset is selected and saves the correction', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const user = userEvent.setup()
    const input = await screen.findByLabelText(/simultaneous downloads/i)
    fireEvent.change(input, { target: { value: '1000' } })
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(
      await screen.findByText('Enter a whole number from 1 to 200.')
    ).toBeVisible()

    const row = input.closest('[data-slot="form-item"]') as HTMLElement
    expect(within(row).getByRole('button', { name: '20' })).toBeVisible()
    await user.click(within(row).getByRole('button', { name: '30' }))
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'false'))
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          engine: { maxConcurrentDownloads: 30 },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
  })

  it('rejects a negative speed limit instead of silently making it unlimited', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const input = await screen.findByLabelText(/download — standard limits/i)
    fireEvent.change(input, { target: { value: '-1' } })
    await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
    expect(await screen.findByText('Enter 0 or more.')).toBeVisible()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      expect.objectContaining({ settings: expect.anything() })
    )
  })

  it('exposes the Motrix aria2 connection limit in the performance settings', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )

    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('combobox', { name: /download performance/i })
    )
    await user.click(await screen.findByRole('option', { name: /^custom$/i }))

    const input = screen.getByLabelText(/max connections per server/i)
    expect(input).toHaveValue(MAX_CONNECTIONS_PER_SERVER)
    expect(input).toHaveAttribute('max', String(MAX_CONNECTIONS_PER_SERVER))
    expect(
      screen.getAllByRole('button', {
        name: String(MAX_CONNECTIONS_PER_SERVER),
      }).length
    ).toBeGreaterThan(0)
  })

  it('links the high-speed profile to all performance parameters', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )

    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('combobox', { name: /download performance/i })
    )
    await user.click(
      await screen.findByRole('option', { name: /^high speed$/i })
    )
    for (const label of ['Max connections', 'Per-server cap']) {
      expect(
        within(screen.getByText(label).parentElement as HTMLElement).getByText(
          '32'
        )
      ).toBeInTheDocument()
    }
    expect(screen.getByText('Per-server cap')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Learn more' })).toHaveAttribute(
      'href',
      EXTERNAL_URLS.motrix.manual.downloadPerformance.en
    )

    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          engine: {
            performanceProfile: 'high',
            maxConnectionPerServer:
              ENGINE_PERFORMANCE_PROFILES.high.maxConnectionPerServer,
            split: ENGINE_PERFORMANCE_PROFILES.high.split,
            diskCache: ENGINE_PERFORMANCE_PROFILES.high.diskCache,
          },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
  })

  it('places custom performance parameters before concurrent downloads', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )

    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('combobox', { name: /download performance/i })
    )
    await user.click(await screen.findByRole('option', { name: /^custom$/i }))

    const customParameters = screen.getByText(/custom performance parameters/i)
    const concurrentDownloads = screen.getByText(/simultaneous downloads/i)
    expect(
      customParameters.compareDocumentPosition(concurrentDownloads) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('saves split, file allocation, and disk cache as explicit user values', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('combobox', { name: /download performance/i })
    )
    await user.click(await screen.findByRole('option', { name: /^custom$/i }))

    expect(screen.getByLabelText(/max connections per file/i)).toHaveValue(16)

    fireEvent.change(screen.getByLabelText(/max connections per file/i), {
      target: { value: '32' },
    })
    fireEvent.change(screen.getByLabelText(/disk cache/i), {
      target: { value: '64' },
    })
    await user.click(
      screen.getByRole('combobox', { name: /reserve disk space/i })
    )
    await user.click(
      await screen.findByRole('option', { name: /^preallocate$/i })
    )
    await user.click(screen.getByRole('button', { name: /save/i }))

    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          engine: {
            performanceProfile: 'custom',
            split: 32,
            fileAllocation: 'prealloc',
            diskCache: 64 * 1024 * 1024,
          },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
    expect(screen.queryByText(/restart to apply changes/i)).toBeNull()
  })

  it('selects the file modification time source and submits the aria2 setting', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )

    const user = userEvent.setup()
    const modifiedTime = await screen.findByRole('combobox', {
      name: /file modification time/i,
    })
    expect(modifiedTime).toHaveTextContent(/^download time$/i)
    expect(modifiedTime).toHaveClass('min-w-30', 'max-w-64')
    expect(modifiedTime).not.toHaveClass('w-30')

    await user.click(modifiedTime)
    await user.click(
      await screen.findByRole('option', { name: /^time from server$/i })
    )
    await user.click(screen.getByRole('button', { name: /save/i }))

    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          engine: { remoteTime: true },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
  })

  it('allows the localized file modification value to size intrinsically', async () => {
    await i18n.changeLanguage('zh-CN')
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )

    const modifiedTime = await screen.findByRole('combobox', {
      name: '文件修改时间',
    })
    expect(modifiedTime).toHaveTextContent('下载时间')
    expect(screen.getByRole('link', { name: '了解更多' })).toHaveAttribute(
      'href',
      EXTERNAL_URLS.motrix.manual.downloadPerformance.zh
    )
    expect(modifiedTime).toHaveClass('min-w-30', 'max-w-64')
    expect(modifiedTime).not.toHaveClass('w-30')
  })

  it('renders the speed modes with user-facing names', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() => {
      const inputs = screen
        .getAllByDisplayValue('5')
        .filter((el) => el.getAttribute('min') === '1')
      expect(inputs.length).toBe(1)
    })
    expect(
      screen.getByRole('button', { name: /^standard$/i })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /^low speed$/i })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /^automatic$/i })
    ).toBeInTheDocument()
  })

  it('places compact speed limits between performance and reliability', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )

    const standard = await screen.findByRole('button', { name: /^standard$/i })
    const performance = screen.getByRole('heading', { name: 'Performance' })
    const speedLimits = screen.getByRole('heading', { name: 'Speed limits' })
    const reliability = screen.getByRole('heading', {
      name: 'Connections and retries',
    })
    const follows = (first: Element, second: Element) =>
      Boolean(
        first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING
      )

    expect(follows(performance, speedLimits)).toBe(true)
    expect(follows(speedLimits, reliability)).toBe(true)

    const modeGroup = screen.getByRole('group', { name: 'Speed mode' })
    expect(modeGroup).toHaveClass(
      'gap-0',
      'rounded-lg',
      'bg-tab-background',
      'p-[3px]'
    )
    expect(standard).toHaveAttribute('data-slot', 'toggle-group-item')
    expect(standard).toHaveAttribute('aria-pressed', 'true')
    expect(standard).toHaveClass('h-7', 'text-xs', 'shadow-none')
  })

  it('changing the base download limit submits a base patch', async () => {
    const onClose = vi.fn()
    render(
      <DownloadsDialog
        open
        onClose={onClose}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() => {
      const inputs = screen
        .getAllByDisplayValue('5')
        .filter((el) => el.getAttribute('min') === '1')
      expect(inputs.length).toBe(1)
    })
    const user = userEvent.setup()
    const baseDown = screen.getByLabelText(
      /download — standard limits/i
    ) as HTMLInputElement
    // Decimal KB/s → bytes/sec: 1024 * 1000 = 1_024_000.
    fireEvent.change(baseDown, { target: { value: '1024' } })
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          speedLimit: { base: { download: 1024 * 1000 } },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('converts an existing limit on unit changes without marking it dirty', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetDownloadsSettingsDraft)
        return downloadsSettingsResult({
          ...FIXTURE,
          speedLimit: {
            ...DEFAULT_SPEED_LIMIT_SETTINGS,
            base: { download: 1_048_576, upload: 0 },
          },
        })
      return downloadsSettingsResult(FIXTURE)
    })
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const input = screen.getByLabelText(/download — standard limits/i)
    await waitFor(() => expect(input).toHaveValue(1048.576))
    act(() => setByteUnitSystem('binary'))
    expect(input).toHaveValue(1024)
    expect(input).toHaveAttribute('aria-valuetext', '1024 KiB/s')
    await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      expect.objectContaining({ settings: {} })
    )
  })

  it('converts binary limit input into exact bytes per second', async () => {
    setByteUnitSystem('binary')
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() =>
      expect(screen.getByLabelText(/download — standard limits/i)).toBeEnabled()
    )
    fireEvent.change(screen.getByLabelText(/download — standard limits/i), {
      target: { value: '1024' },
    })
    await userEvent.setup().click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          speedLimit: { base: { download: 1_048_576 } },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
  })

  it('keeps each limit unit independent and saves no limit patch for unit-only edits', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    const user = userEvent.setup()
    const units = screen.getAllByRole('combobox', { name: /^unit for/i })
    await waitFor(() => expect(units[0]).toBeEnabled())
    expect(units).toHaveLength(4)
    await user.click(units[0])
    await user.click(await screen.findByRole('option', { name: 'MB/s' }))
    expect(units[0]).toHaveTextContent('MB/s')
    for (const unit of units.slice(1)) expect(unit).toHaveTextContent('KB/s')
    for (const unit of units.slice(1)) {
      await user.click(unit)
      await user.click(await screen.findByRole('option', { name: 'MB/s' }))
    }
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      expect.objectContaining({
        settings: {
          app: {
            speedLimitUnits: {
              baseUpload: 'mega',
              baseDownload: 'mega',
              altUpload: 'mega',
              altDownload: 'mega',
            },
          },
        },
      })
    )
  })

  it.each(['decimal', 'binary'] as const)(
    'saves fractional mega-unit input as exact bytes in the %s system',
    async (system) => {
      setByteUnitSystem(system)
      const onClose = vi.fn()
      render(
        <DownloadsDialog
          open
          onClose={onClose}
          labelKey="settings.cards.downloads.title"
          descKey="settings.cards.downloads.desc"
        />
      )
      const input = screen.getByLabelText(/download — standard limits/i)
      await waitFor(() => expect(input).toBeEnabled())
      const user = userEvent.setup()
      await user.click(
        screen.getByRole('combobox', {
          name: 'Unit for Download (Standard limits)',
        })
      )
      await user.click(
        await screen.findByRole('option', {
          name: system === 'binary' ? 'MiB/s' : 'MB/s',
        })
      )
      expect(input).toHaveValue(null)
      await user.type(input, '1.1')
      await user.click(screen.getByRole('button', { name: /save/i }))
      expect(transport.invoke).toHaveBeenCalledWith(
        Commands.SaveDownloadsSettings,
        expect.objectContaining({
          settings: {
            app: { speedLimitUnits: { baseDownload: 'mega' } },
            speedLimit: {
              base: { download: system === 'binary' ? 1_153_434 : 1_100_000 },
            },
          },
        })
      )
      expect(onClose).toHaveBeenCalled()
    }
  )

  it.each(['decimal', 'binary'] as const)(
    'accepts fractional %s limits typed one character at a time',
    async (unitSystem) => {
      setByteUnitSystem(unitSystem)
      render(
        <DownloadsDialog
          open
          onClose={vi.fn()}
          labelKey="settings.cards.downloads.title"
          descKey="settings.cards.downloads.desc"
        />
      )
      const input = screen.getByLabelText(/download — standard limits/i)
      await waitFor(() => expect(input).toBeEnabled())
      const user = userEvent.setup()
      await user.clear(input)
      await user.type(input, '1.1')
      expect(input).toHaveValue(1.1)
      await user.click(screen.getByRole('button', { name: /save/i }))
      expect(transport.invoke).toHaveBeenCalledWith(
        Commands.SaveDownloadsSettings,
        {
          expectedRevision: TEST_DOWNLOADS_REVISION,
          settings: {
            speedLimit: {
              base: { download: unitSystem === 'binary' ? 1126 : 1100 },
            },
          },
          directories: {
            addFavorites: [],
            removeFavorites: [],
            removeRecent: [],
          },
        }
      )
    }
  )

  it('groups compact reset actions with their speed limit inputs', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetDownloadsSettingsDraft) {
        return downloadsSettingsResult({
          ...FIXTURE,
          speedLimit: {
            ...DEFAULT_SPEED_LIMIT_SETTINGS,
            base: {
              ...DEFAULT_SPEED_LIMIT_SETTINGS.base,
              download: 1024 * 1024,
            },
          },
        })
      }
      return downloadsSettingsResult(FIXTURE)
    })

    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )

    const user = userEvent.setup()
    const baseDown = (await screen.findByLabelText(
      /download — standard limits/i
    )) as HTMLInputElement
    const altDown = screen.getByLabelText(
      /download — low speed limits/i
    ) as HTMLInputElement
    const setUnlimited = screen.getByRole('button', {
      name: /set unlimited/i,
    })
    const useStandard = screen
      .getAllByRole('button', { name: /use standard limit/i })
      .find((button) =>
        button.closest('[data-slot="button-group"]')?.contains(altDown)
      )

    const standardGroup = setUnlimited.closest('[data-slot="button-group"]')
    expect(standardGroup).toContainElement(baseDown)
    expect(standardGroup).toHaveClass('w-42')
    expect(useStandard).toBeDefined()

    await user.click(setUnlimited)
    await user.click(useStandard as HTMLElement)

    expect(baseDown).toHaveValue(null)
    expect(baseDown).toHaveAttribute('placeholder', 'Unlimited')
    expect(altDown).toHaveValue(null)
    expect(altDown).toHaveAttribute('placeholder', 'Use standard')

    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          speedLimit: {
            base: { download: 0 },
            alt: { download: 0 },
          },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
  })

  it('switching the turtle state to auto submits a turtle patch', async () => {
    const onClose = vi.fn()
    render(
      <DownloadsDialog
        open
        onClose={onClose}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() => {
      const inputs = screen
        .getAllByDisplayValue('5')
        .filter((el) => el.getAttribute('min') === '1')
      expect(inputs.length).toBe(1)
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^automatic$/i }))
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          speedLimit: { turtle: 'auto' },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('localizes weekdays and validates 24-hour schedule input', async () => {
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^automatic$/i })
      ).toBeInTheDocument()
    })

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^automatic$/i }))

    await user.click(
      screen.getByRole('switch', {
        name: /schedule low speed/i,
      })
    )
    expect(screen.getByRole('button', { name: 'Sunday' })).toHaveTextContent(
      'Sun'
    )
    await user.click(screen.getByRole('button', { name: 'Sunday' }))
    expect(screen.getByRole('button', { name: 'Sunday' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    expect(screen.getByRole('button', { name: 'Monday' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )

    const startTime = screen.getByLabelText(/^start$/i)
    const endTime = screen.getByLabelText(/^end$/i)
    expect(startTime).toHaveAttribute('type', 'text')
    expect(startTime).toHaveAttribute('inputmode', 'numeric')
    expect(startTime).toHaveAttribute('placeholder', 'HH:mm')
    expect(startTime).toHaveValue('23:00')
    expect(endTime).toHaveValue('07:00')

    fireEvent.change(startTime, { target: { value: '99:99' } })
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(
      await screen.findByText('Use a 24-hour time, such as 23:00.')
    ).toBeVisible()
    expect(startTime).toHaveValue('99:99')
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      expect.objectContaining({ settings: expect.anything() })
    )
    fireEvent.change(startTime, { target: { value: '2130' } })
    expect(startTime).toHaveValue('21:30')
  })

  it('shows reserved bandwidth while storing Motrix usage percent', async () => {
    const onClose = vi.fn()
    render(
      <DownloadsDialog
        open
        onClose={onClose}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^automatic$/i })
      ).toBeInTheDocument()
    })

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^automatic$/i }))
    await user.click(
      screen.getByRole('switch', {
        name: /reserve bandwidth for other apps/i,
      })
    )
    expect(
      screen.getByText(/enter both connection speeds to apply this limit/i)
    ).toBeInTheDocument()

    const reserved = screen.getByLabelText(
      /reserve for other apps/i
    ) as HTMLInputElement
    expect(reserved).toHaveValue(20)
    for (const value of ['100', '1.5', '']) {
      fireEvent.change(reserved, { target: { value } })
      await user.click(screen.getByRole('button', { name: /save/i }))
      expect(
        await screen.findByText(
          value === ''
            ? 'Enter a valid number.'
            : 'Enter a whole number from 0 to 99.'
        )
      ).toBeVisible()
      expect(transport.invoke).not.toHaveBeenCalledWith(
        Commands.SaveDownloadsSettings,
        expect.objectContaining({ settings: expect.anything() })
      )
      expect(onClose).not.toHaveBeenCalled()
    }
    fireEvent.change(reserved, { target: { value: '30' } })

    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(transport.invoke).toHaveBeenCalledWith(
      Commands.SaveDownloadsSettings,
      {
        expectedRevision: TEST_DOWNLOADS_REVISION,
        settings: {
          speedLimit: {
            turtle: 'auto',
            auto: {
              adaptive: {
                enabled: true,
                headroomPercent: 70,
              },
            },
          },
        },
        directories: {
          addFavorites: [],
          removeFavorites: [],
          removeRecent: [],
        },
      }
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('reports when recent speed estimation has no data', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetDownloadsSettingsDraft)
        return downloadsSettingsResult(FIXTURE)
      if (channel === Queries.GetSpeedHistory) return []
      return downloadsSettingsResult(FIXTURE)
    })
    render(
      <DownloadsDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.downloads.title"
        descKey="settings.cards.downloads.desc"
      />
    )
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^automatic$/i })
      ).toBeInTheDocument()
    })

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^automatic$/i }))
    await user.click(
      screen.getByRole('switch', {
        name: /reserve bandwidth for other apps/i,
      })
    )
    await user.click(
      screen.getByRole('button', { name: /estimate connection speed/i })
    )

    await waitFor(() => {
      expect(toastAddMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringMatching(/no speed history is available/i),
          type: 'info',
        })
      )
    })
  })
})
