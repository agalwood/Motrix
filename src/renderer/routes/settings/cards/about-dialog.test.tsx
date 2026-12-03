import '@test-utils/dom-animations'
import '@renderer/lib/i18n'
import '@testing-library/jest-dom/vitest'
import { transport } from '@renderer/lib/transport'
import { EXTERNAL_URLS } from '@shared/external-urls'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import type { AppUpdateState } from '@shared/types/app-update'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import packageJson from '../../../../../package.json'
import { AboutDialog } from './about-dialog'

// These lifecycle tests cover the ordinary desktop host. Portable capability
// presentation is exercised with the real hook in e2e/portable-mode.spec.ts.
vi.mock('@renderer/hooks/use-portable-mode', () => ({
  usePortableMode: () => false,
}))

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    platform: 'darwin',
  },
}))

const idleState: AppUpdateState = {
  phase: 'idle',
  currentVersion: packageJson.version,
}

beforeEach(() => {
  Object.defineProperty(transport, 'platform', {
    configurable: true,
    value: 'darwin',
  })
  vi.mocked(transport.invoke).mockReset()
  vi.mocked(transport.on).mockReset()
  vi.mocked(transport.off).mockReset()
  vi.mocked(transport.invoke).mockImplementation(async (channel) => {
    if (channel === Commands.UpdateSettings) return { saved: true }
    if (channel === Queries.GetUpdateState) return idleState
    if (channel === Queries.GetSettings) {
      return {
        app: { checkForUpdatesOnLaunch: true, updateChannel: 'stable' },
      }
    }
    return { ok: true }
  })
})

function renderDialog(onClose = vi.fn()) {
  render(
    <AboutDialog
      open
      onClose={onClose}
      labelKey="settings.cards.about.title"
      descKey="settings.cards.about.desc"
    />
  )
  return onClose
}

describe('<AboutDialog>', () => {
  it('renders app identity, project metadata and resource links', () => {
    renderDialog()

    expect(
      screen.getByRole('img', { name: 'Motrix app icon' })
    ).toBeInTheDocument()
    expect(screen.getByText(packageJson.productName)).toBeInTheDocument()
    expect(
      screen.getByText(`Version ${packageJson.version}`)
    ).toBeInTheDocument()
    const { build } = __MOTRIX_APP_METADATA__
    expect(screen.getByText('Build time (UTC)')).toBeInTheDocument()
    expect(screen.getByText(build?.time ?? '')).toHaveAttribute(
      'datetime',
      build?.time
    )
    expect(screen.getByText('Git commit')).toBeInTheDocument()
    expect(screen.getByText(build?.commit ?? '')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: packageJson.author.name })
    ).toHaveAttribute('href', EXTERNAL_URLS.github.author)
    expect(screen.queryByText(packageJson.author.email)).not.toBeInTheDocument()
    expect(
      screen.getByText(`${packageJson.license} License`)
    ).toBeInTheDocument()

    expect(
      screen.getByRole('link', { name: /source repository/i })
    ).toHaveAttribute('href', EXTERNAL_URLS.github.repository)
    expect(screen.getByRole('link', { name: /manual/i })).toHaveAttribute(
      'href',
      EXTERNAL_URLS.motrix.manual.home
    )
    expect(screen.getByRole('link', { name: /plugins/i })).toHaveAttribute(
      'href',
      EXTERNAL_URLS.motrix.plugins
    )
    expect(screen.getByRole('link', { name: /changelog/i })).toHaveAttribute(
      'href',
      EXTERNAL_URLS.motrix.changelog
    )
    expect(
      screen.getByRole('link', { name: /official website/i })
    ).toHaveAttribute('href', EXTERNAL_URLS.motrix.home)
    expect(
      screen.getByRole('link', { name: /acknowledgments/i })
    ).toHaveAttribute('href', EXTERNAL_URLS.motrix.acknowledgments)
  })

  it('closes from the footer action', async () => {
    const onClose = renderDialog()

    await userEvent.click(screen.getByRole('button', { name: 'Close' }))

    expect(onClose).toHaveBeenCalledOnce()
  })

  it('hydrates the desktop update section and checks on demand', async () => {
    renderDialog()

    expect(
      await screen.findByText('Keep Motrix up to date')
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        `Version ${packageJson.version} is installed. Check now, or let Motrix check when it opens.`
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText('Keep Motrix up to date').parentElement
    ).toHaveClass('min-h-20', 'sm:min-h-16')
    const checkButton = screen.getByRole('button', {
      name: 'Check for updates',
    })
    expect(checkButton).toHaveTextContent('Check')
    expect(checkButton).not.toHaveTextContent('Check for updates')
    expect(checkButton.querySelector('svg')).toBeInTheDocument()
    expect(checkButton).not.toHaveClass('w-44')
    expect(checkButton.className).not.toContain('active:scale')
    const channel = screen.getByRole('combobox', { name: 'Update channel' })
    const actionGroup = checkButton.closest('[data-slot="button-group"]')
    expect(actionGroup).toHaveAttribute('aria-label', 'App updates')
    expect(actionGroup).toHaveClass(
      'gap-1',
      'rounded-md',
      'bg-primary',
      'py-1',
      'ps-1',
      'pe-1.5',
      'shadow-xs',
      '[&>[data-slot]:not(:has(~[data-slot]))]:rounded-r-sm!'
    )
    expect(actionGroup).not.toHaveClass('rounded-lg', 'rounded-xl')
    expect(actionGroup).not.toHaveClass('p-1')
    expect(actionGroup).not.toHaveClass('ring-1', 'ring-border')
    expect(actionGroup).toContainElement(channel)
    expect(actionGroup?.firstElementChild).toBe(checkButton)
    expect(checkButton).toHaveAttribute('data-variant', 'default')
    expect(checkButton).toHaveClass(
      'h-7!',
      'gap-1.5',
      'rounded-md!',
      'px-2',
      'text-xs',
      'shadow-none'
    )
    expect(channel).toHaveClass(
      'h-6!',
      'w-17',
      'self-center',
      'justify-center',
      'gap-1.5',
      'rounded-sm!',
      'border!',
      'bg-background!',
      'py-0',
      'text-xs',
      'data-disabled:opacity-100!'
    )
    expect(channel).not.toHaveClass('shadow-none')
    await userEvent.click(checkButton)

    expect(transport.invoke).toHaveBeenCalledWith(Queries.GetUpdateState)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.CheckForUpdates)
  })

  it('keeps update controls hidden until the initial state is known', async () => {
    let resolveSnapshot!: (state: AppUpdateState) => void
    vi.mocked(transport.invoke).mockImplementation((channel) => {
      if (channel === Queries.GetUpdateState) {
        return new Promise((resolve) => {
          resolveSnapshot = resolve
        })
      }
      return Promise.resolve({ ok: true })
    })
    renderDialog()

    expect(screen.getByText('Loading...')).toBeInTheDocument()
    expectNoUpdateControls()
    expect(transport.invoke).not.toHaveBeenCalledWith(Queries.GetSettings)
    expect(vi.mocked(transport.on).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(transport.invoke).mock.invocationCallOrder[0] ?? 0
    )

    await act(async () => {
      resolveSnapshot({
        phase: 'managed',
        currentVersion: packageJson.version,
        updateAuthority: 'system',
      })
    })
    expectNoUpdateControls()
  })

  it('keeps controls hidden when update capability cannot be loaded', async () => {
    vi.mocked(transport.invoke).mockRejectedValue(
      new Error('service unavailable')
    )
    renderDialog()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Update failed: service unavailable'
    )
    expectNoUpdateControls()
    expect(transport.invoke).not.toHaveBeenCalledWith(Queries.GetSettings)
  })

  it.each<AppUpdateState>([
    {
      phase: 'managed',
      currentVersion: packageJson.version,
      updateAuthority: 'system',
    },
    { phase: 'managed', currentVersion: packageJson.version },
    {
      phase: 'error',
      currentVersion: packageJson.version,
      updateAuthority: 'system',
      error: { message: 'backend failed' },
    },
  ])(
    'explains externally managed updates for $phase without app controls',
    async (state) => {
      vi.mocked(transport.invoke).mockResolvedValue(state)
      renderDialog()

      expect(
        await screen.findByText('Updates from your installation source')
      ).toBeInTheDocument()
      expect(
        screen.getByText(
          'This packaged Windows edition is updated through its original installation source. In-app updates are unavailable.'
        )
      ).toBeInTheDocument()
      expectNoUpdateControls()
      expect(screen.queryByText('Motrix is up to date')).not.toBeInTheDocument()
      expect(transport.invoke).not.toHaveBeenCalledWith(Queries.GetSettings)
      expect(transport.invoke).not.toHaveBeenCalledWith(
        Commands.CheckForUpdates
      )
    }
  )

  it('retains system update authority through late backend events', async () => {
    renderDialog()
    await emitState({
      phase: 'managed',
      currentVersion: packageJson.version,
      updateAuthority: 'system',
    })

    for (const phase of ['error', 'available', 'downloaded', 'idle'] as const) {
      await emitState({
        phase,
        currentVersion: packageJson.version,
        availableVersion: '2.0.1',
        error: { message: 'stale backend event' },
      })
      expectNoUpdateControls()
      expect(
        screen.getByText('Updates from your installation source')
      ).toBeInTheDocument()
    }
  })

  it('retains system update authority when an earlier command rejects', async () => {
    let rejectCheck!: (error: Error) => void
    vi.mocked(transport.invoke).mockImplementation((channel) => {
      if (channel === Queries.GetUpdateState) return Promise.resolve(idleState)
      if (channel === Queries.GetSettings)
        return Promise.resolve({
          app: { checkForUpdatesOnLaunch: true, updateChannel: 'stable' },
        })
      if (channel === Commands.CheckForUpdates)
        return new Promise((_, reject) => {
          rejectCheck = reject
        })
      return Promise.resolve({ ok: true })
    })
    renderDialog()
    await userEvent.click(
      await screen.findByRole('button', { name: 'Check for updates' })
    )
    await emitState({
      phase: 'managed',
      currentVersion: packageJson.version,
      updateAuthority: 'system',
    })
    await act(async () => {
      rejectCheck(new Error('late check failure'))
    })

    expectNoUpdateControls()
    expect(
      screen.getByText('Updates from your installation source')
    ).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shares one snapshot and subscription while supporting an older host', async () => {
    renderDialog()
    expect(
      await screen.findByRole('button', { name: 'Check for updates' })
    ).toBeEnabled()
    expect(
      await screen.findByRole('switch', { name: 'Check automatically' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Update channel' })
    ).toBeInTheDocument()
    expect(
      vi
        .mocked(transport.invoke)
        .mock.calls.filter(([channel]) => channel === Queries.GetUpdateState)
    ).toHaveLength(1)
    expect(
      vi
        .mocked(transport.on)
        .mock.calls.filter(([channel]) => channel === Events.UpdateStateChanged)
    ).toHaveLength(1)
  })

  it('offers download when a newer version becomes available', async () => {
    renderDialog()
    await emitState({
      phase: 'available',
      currentVersion: packageJson.version,
      availableVersion: '2.0.1',
    })

    expect(screen.getByText('Motrix 2.0.1 is available')).toBeInTheDocument()
    await userEvent.click(
      screen.getByRole('button', { name: 'Download update' })
    )

    expect(transport.invoke).toHaveBeenCalledWith(Commands.DownloadUpdate)
  })

  it('keeps the update action in place and uses a spinner while checking', async () => {
    renderDialog()
    const actionButton = await screen.findByRole('button', {
      name: 'Check for updates',
    })

    await emitState({
      phase: 'checking',
      currentVersion: packageJson.version,
    })

    const checkingButton = screen.getByRole('button', { name: 'Checking…' })
    expect(checkingButton).toBe(actionButton)
    expect(checkingButton).toBeDisabled()
    expect(checkingButton).toHaveAttribute('aria-busy', 'true')
    expect(checkingButton.querySelector('.animate-spin')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('renders a compact download percentage and survives rehydration', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetUpdateState) {
        return {
          phase: 'downloading',
          currentVersion: packageJson.version,
          availableVersion: '2.0.1',
          progress: {
            percent: 45,
            bytesPerSecond: 1024 * 1024,
            transferred: 4.5 * 1024 * 1024,
            total: 10 * 1024 * 1024,
          },
        } satisfies AppUpdateState
      }
      return { ok: true }
    })

    const view = render(
      <AboutDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.about.title"
        descKey="settings.cards.about.desc"
      />
    )

    const downloadButton = await screen.findByRole('button', {
      name: 'Downloading… 45%',
    })
    expect(downloadButton).toBeDisabled()
    expect(downloadButton).toHaveAttribute('aria-busy', 'true')
    expect(downloadButton).toHaveTextContent('45%')
    expect(downloadButton).not.toHaveTextContent('Downloading…')
    expect(downloadButton).not.toHaveClass('w-44')
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

    view.unmount()
    renderDialog()
    expect(
      await screen.findByRole('button', { name: 'Downloading… 45%' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('offers restart only after the update is downloaded', async () => {
    renderDialog()
    await emitState({
      phase: 'downloaded',
      currentVersion: packageJson.version,
      availableVersion: '2.0.1',
    })

    await userEvent.click(
      screen.getByRole('button', { name: 'Restart and install' })
    )

    expect(transport.invoke).toHaveBeenCalledWith(Commands.InstallUpdate)
    expect(screen.getByRole('button', { name: 'Installing…' })).toBeDisabled()
  })

  it('coalesces rapid install clicks and keeps the channel disabled during installation', async () => {
    renderDialog()
    await emitState({
      phase: 'downloaded',
      currentVersion: packageJson.version,
      availableVersion: '2.0.1',
    })
    await userEvent.dblClick(
      screen.getByRole('button', { name: 'Restart and install' })
    )
    expect(
      vi
        .mocked(transport.invoke)
        .mock.calls.filter(([channel]) => channel === Commands.InstallUpdate)
    ).toHaveLength(1)
    await emitState({
      phase: 'installing',
      currentVersion: packageJson.version,
      availableVersion: '2.0.1',
    })
    expect(screen.getByRole('button', { name: 'Installing…' })).toBeDisabled()
    expect(
      screen.getByRole('combobox', { name: 'Update channel' })
    ).toBeDisabled()
  })

  it.each(['available', 'downloaded'] as const)(
    'offers manual replacement for a cross-volume %s update',
    async (phase) => {
      renderDialog()
      await emitState({
        phase,
        currentVersion: packageJson.version,
        availableVersion: '2.0.1',
        manualInstallReason: 'cross-volume',
      })
      expect(
        screen.getByRole('link', { name: 'Download manually' })
      ).toHaveAttribute('href', EXTERNAL_URLS.github.releases)
      expect(
        screen.getByText(/Automatic installation across disks/)
      ).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Restart and install' })
      ).not.toBeInTheDocument()
      expect(transport.invoke).not.toHaveBeenCalledWith(Commands.DownloadUpdate)
      expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallUpdate)
    }
  )

  it('surfaces an install command failure without losing the update version', async () => {
    renderDialog()
    await emitState({
      phase: 'downloaded',
      currentVersion: packageJson.version,
      availableVersion: '2.0.1',
    })
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Commands.InstallUpdate) {
        throw new Error('installer launch failed')
      }
      return { ok: true }
    })

    await userEvent.click(
      screen.getByRole('button', { name: 'Restart and install' })
    )

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Update failed: installer launch failed'
    )
    expect(
      screen.getByRole('link', { name: 'Download manually' })
    ).toHaveAttribute('href', EXTERNAL_URLS.github.releases)
    expect(
      screen.queryByRole('button', { name: 'Retry' })
    ).not.toBeInTheDocument()
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.DownloadUpdate)
  })

  it('keeps a newer update event when the initial snapshot resolves late', async () => {
    let resolveSnapshot!: (state: AppUpdateState) => void
    vi.mocked(transport.invoke).mockImplementation((channel) => {
      if (channel === Queries.GetUpdateState) {
        return new Promise((resolve) => {
          resolveSnapshot = resolve
        })
      }
      if (channel === Queries.GetSettings) {
        return Promise.resolve({
          app: { checkForUpdatesOnLaunch: true, updateChannel: 'stable' },
        })
      }
      return Promise.resolve({ ok: true })
    })
    renderDialog()
    await emitState({
      phase: 'downloaded',
      currentVersion: packageJson.version,
      availableVersion: '2.0.1',
    })

    await act(async () => {
      resolveSnapshot(idleState)
      await Promise.resolve()
    })

    expect(
      screen.getByRole('button', { name: 'Restart and install' })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Check for updates' })
    ).not.toBeInTheDocument()
  })

  it('retries the download after a version-specific error', async () => {
    renderDialog()
    await emitState({
      phase: 'error',
      currentVersion: packageJson.version,
      availableVersion: '2.0.1',
      error: { message: 'network unavailable' },
    })

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Update failed: network unavailable'
    )
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(transport.invoke).toHaveBeenCalledWith(Commands.DownloadUpdate)
  })

  it('explains when this build cannot update itself', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetUpdateState) {
        return {
          phase: 'unsupported',
          currentVersion: packageJson.version,
        } satisfies AppUpdateState
      }
      if (channel === Queries.GetSettings) {
        return {
          app: { checkForUpdatesOnLaunch: true, updateChannel: 'stable' },
        }
      }
      return { ok: true }
    })

    renderDialog()

    expect(
      await screen.findByText('Automatic updates unavailable')
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'This version cannot update automatically. Download the latest version from the official website.'
      )
    ).toBeInTheDocument()
    const checkButton = screen.getByRole('button', {
      name: 'Check for updates',
    })
    expect(checkButton).toBeDisabled()
    expect(checkButton).toHaveTextContent('Check')
    expect(checkButton).toHaveClass('disabled:opacity-50')
    expect(checkButton).not.toHaveClass('disabled:opacity-100')
  })

  it('persists the automatic launch check setting from the footer', async () => {
    renderDialog()

    const automaticCheck = await screen.findByRole('switch', {
      name: 'Check automatically',
    })
    await waitFor(() => expect(automaticCheck).toBeEnabled())
    expect(automaticCheck).toBeChecked()

    await userEvent.click(automaticCheck)

    expect(transport.invoke).toHaveBeenCalledWith(Commands.UpdateSettings, {
      app: { checkForUpdatesOnLaunch: false },
    })
  })

  it('persists the beta channel and shows its risk and rollback semantics', async () => {
    renderDialog()

    const channel = await screen.findByRole('combobox', {
      name: 'Update channel',
    })
    await waitFor(() => expect(channel).toBeEnabled())
    await userEvent.click(channel)
    await userEvent.click(await screen.findByRole('option', { name: 'Beta' }))

    expect(transport.invoke).toHaveBeenCalledWith(Commands.UpdateSettings, {
      app: { updateChannel: 'beta' },
    })
    expect(channel).toHaveTextContent('Beta')
    expect(screen.getByText(/Beta may be less stable/)).toHaveTextContent(
      'Switching back stops beta updates without downgrading.'
    )
  })

  it('keeps release notes out of the compact dialog', () => {
    renderDialog()

    expect(
      screen.queryByRole('heading', { name: /changelog|release notes/i })
    ).not.toBeInTheDocument()
  })

  it('unsubscribes the update listener when the dialog unmounts', async () => {
    const view = render(
      <AboutDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.about.title"
        descKey="settings.cards.about.desc"
      />
    )
    await waitFor(() => {
      expect(transport.on).toHaveBeenCalledWith(
        Events.UpdateStateChanged,
        expect.any(Function)
      )
    })
    const listener = vi
      .mocked(transport.on)
      .mock.calls.find(([event]) => event === Events.UpdateStateChanged)?.[1]

    view.unmount()

    expect(transport.off).toHaveBeenCalledWith(
      Events.UpdateStateChanged,
      listener
    )
  })

  it('lets the web host check versions without offering an installer', async () => {
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: 'web',
    })
    renderDialog()
    const check = await screen.findByRole('button', {
      name: 'Check for updates',
    })
    expect(
      screen.getByText(
        'This web edition is updated by its deployment administrator.'
      )
    ).toBeInTheDocument()
    await userEvent.click(check)
    expect(transport.invoke).toHaveBeenCalledWith(Commands.CheckForUpdates)
    await emitState({
      phase: 'available',
      currentVersion: '2.1.0',
      availableVersion: '2.2.0',
      updateAuthority: 'administrator',
    })
    expect(screen.getByText('Version 2.1.0')).toBeInTheDocument()
    expect(
      within(screen.getByRole('group', { name: 'App updates' })).getByRole(
        'link',
        { name: 'Changelog' }
      )
    ).toHaveAttribute('href', `${EXTERNAL_URLS.github.releases}/tag/v2.2.0`)
    expect(
      screen.queryByRole('button', { name: 'Download update' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Restart and install' })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('switch', { name: 'Check automatically' })
    ).toBeInTheDocument()
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.DownloadUpdate)
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallUpdate)
  })

  it('keeps web error retries limited to checking, even with an available version', async () => {
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: 'web',
    })
    renderDialog()
    await emitState({
      phase: 'error',
      currentVersion: '2.1.0',
      availableVersion: '2.2.0',
      error: { message: 'private backend detail' },
    })
    expect(screen.queryByText(/private backend detail/)).not.toBeInTheDocument()
    await userEvent.click(
      screen.getByRole('button', { name: 'Check for updates' })
    )
    expect(transport.invoke).toHaveBeenCalledWith(Commands.CheckForUpdates)
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.DownloadUpdate)
  })
})

async function emitState(state: AppUpdateState) {
  await waitFor(() => {
    expect(transport.on).toHaveBeenCalledWith(
      Events.UpdateStateChanged,
      expect.any(Function)
    )
  })
  const call = vi
    .mocked(transport.on)
    .mock.calls.find(([event]) => event === Events.UpdateStateChanged)
  await act(async () => {
    call?.[1](state)
  })
}

function expectNoUpdateControls() {
  expect(
    screen.queryByRole('button', {
      name: /^(Check for updates|Download update|Restart and install|Retry)$/,
    })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('combobox', { name: 'Update channel' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('switch', { name: 'Check automatically' })
  ).not.toBeInTheDocument()
}
