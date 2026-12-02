import '@test-utils/dom-animations'
import '@testing-library/jest-dom/vitest'
import { i18n } from '@renderer/lib/i18n'
import { Commands } from '@shared/protocol/commands'
import { Queries } from '@shared/protocol/queries'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: vi.fn(async () => undefined),
    on: vi.fn(),
    off: vi.fn(),
    platform: 'darwin',
  },
}))
const { toastAddMock } = vi.hoisted(() => ({ toastAddMock: vi.fn() }))
vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: toastAddMock, close: vi.fn() },
}))

import { transport } from '@renderer/lib/transport'
import { NetworkDialog } from './network-dialog'

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const FIXTURE = {
  proxy: {
    enabled: false,
    protocol: 'http',
    host: '',
    port: 8080,
    user: '',
    password: '',
    bypass: [],
    scopes: {
      download: false,
      updateApp: false,
      updateTrackers: false,
      plugins: false,
    },
  },
  nat: {
    enabled: true,
    preferredProtocol: 'auto',
    mappingTtl: 7200,
    natTypeDetectionEnabled: false,
    stunServers: [],
    portReachabilityCheckEnabled: false,
    portCheckerEndpoints: [],
    autoDiagnostic: false,
    diagnosticIntervalSec: 3600,
  },
  engine: {
    dnsMode: 'auto',
  },
}

describe('<NetworkDialog>', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    vi.mocked(transport.invoke).mockReset()
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === Queries.GetSettings) return FIXTURE
      if (channel === Queries.GetSystemProxy)
        return { protocol: 'http', host: '10.0.0.1', port: 3128 }
      return { saved: true, requiresRestart: false, changedRestartKeys: [] }
    })
  })

  it('tests the saved endpoint and reports its IPv4 and IPv6 TCP results', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel) =>
      channel === Queries.GetProxyDiagnostics
        ? { status: 'requestFailed', ipv4: true, ipv6: false }
        : FIXTURE
    )
    render(
      <NetworkDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.network.title"
        descKey="settings.cards.network.desc"
      />
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Test saved proxy' })
    )
    expect(transport.invoke).toHaveBeenCalledWith(Queries.GetProxyDiagnostics)
    expect(
      await screen.findByText(/proxy accepts TCP connections/)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/IPv4 reachable · IPv6 unreachable/)
    ).toBeInTheDocument()
  })

  it('hydrates and saves dirty proxy fields without restart', async () => {
    const onClose = vi.fn()
    render(
      <NetworkDialog
        open
        onClose={onClose}
        labelKey="settings.cards.network.title"
        descKey="settings.cards.network.desc"
      />
    )
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: /^proxy$/i })
      ).toBeInTheDocument()
    )
    const user = userEvent.setup()
    const switches = screen.getAllByRole('switch')
    await user.click(switches[0])
    await user.type(
      screen.getByPlaceholderText('proxy.example.com'),
      'proxy.example.com'
    )
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() => {
      expect(transport.invoke).toHaveBeenCalledWith(
        Commands.UpdateSettings,
        expect.objectContaining({
          proxy: expect.objectContaining({ enabled: true }),
        })
      )
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('changing dns resolution submits an engine dnsMode patch', async () => {
    const onClose = vi.fn()
    render(
      <NetworkDialog
        open
        onClose={onClose}
        labelKey="settings.cards.network.title"
        descKey="settings.cards.network.desc"
      />
    )
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: /^dns$/i })
      ).toBeInTheDocument()
    )
    const user = userEvent.setup()
    const dnsMode = screen.getByRole('combobox', { name: /dns lookup/i })
    expect(dnsMode).toHaveClass('min-w-30', 'max-w-64')
    expect(dnsMode).not.toHaveClass('w-35')
    await user.click(dnsMode)
    await user.click(await screen.findByRole('option', { name: /system dns/i }))
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() => {
      expect(transport.invoke).toHaveBeenCalledWith(Commands.UpdateSettings, {
        engine: { dnsMode: 'system' },
      })
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('allows the longest localized DNS value to size intrinsically', async () => {
    await i18n.changeLanguage('zh-CN')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === Queries.GetSettings) {
        return { ...FIXTURE, engine: { dnsMode: 'engine' } }
      }
      return { saved: true, requiresRestart: false, changedRestartKeys: [] }
    })

    render(
      <NetworkDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.network.title"
        descKey="settings.cards.network.desc"
      />
    )

    const dnsMode = await screen.findByRole('combobox', {
      name: 'DNS 解析方式',
    })
    expect(dnsMode).toHaveTextContent('内置 DNS')
    expect(dnsMode).toHaveClass('min-w-30', 'max-w-64')
    expect(dnsMode).not.toHaveClass('w-35')
  })

  it('Import from system populates host/port/protocol', async () => {
    render(
      <NetworkDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.network.title"
        descKey="settings.cards.network.desc"
      />
    )
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: /^proxy$/i })
      ).toBeInTheDocument()
    )
    const user = userEvent.setup()
    await user.click(
      screen.getByRole('button', { name: /import from system/i })
    )
    expect(transport.invoke).toHaveBeenCalledWith(Queries.GetSystemProxy)
    await waitFor(() => {
      expect(screen.getByDisplayValue('10.0.0.1')).toBeInTheDocument()
    })
  })

  it('clears stale bypass and authentication fields on system import', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === Queries.GetSettings) {
        return {
          ...FIXTURE,
          proxy: {
            ...FIXTURE.proxy,
            enabled: true,
            user: 'stale-user',
            password: 'stale-password',
            bypass: ['stale.internal'],
          },
        }
      }
      if (channel === Queries.GetSystemProxy) {
        return { protocol: 'http', host: '10.0.0.2', port: 8080 }
      }
      return { saved: true, requiresRestart: false, changedRestartKeys: [] }
    })
    render(
      <NetworkDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.network.title"
        descKey="settings.cards.network.desc"
      />
    )

    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('button', { name: /import from system/i })
    )
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(
        Commands.UpdateSettings,
        expect.objectContaining({
          proxy: expect.objectContaining({
            user: '',
            password: '',
            bypass: [],
          }),
        })
      )
    )
  })

  it('keeps download proxying enabled when importing socks5', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === Queries.GetSettings) {
        return {
          ...FIXTURE,
          proxy: {
            ...FIXTURE.proxy,
            enabled: true,
            scopes: { ...FIXTURE.proxy.scopes, download: true },
          },
        }
      }
      if (channel === Queries.GetSystemProxy) {
        return { protocol: 'socks5', host: '127.0.0.1', port: 1080 }
      }
      return { saved: true, requiresRestart: false, changedRestartKeys: [] }
    })

    render(
      <NetworkDialog
        open
        onClose={vi.fn()}
        labelKey="settings.cards.network.title"
        descKey="settings.cards.network.desc"
      />
    )

    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('button', { name: /import from system/i })
    )

    await waitFor(() =>
      expect(screen.getByDisplayValue('127.0.0.1')).toBeInTheDocument()
    )
    await user.click(screen.getByRole('button', { name: 'Use proxy for' }))
    expect(
      await screen.findByRole('menuitemcheckbox', { name: 'File downloads' })
    ).toHaveAttribute('aria-checked', 'true')
    expect(
      screen.getByText(/BT peers, DHT and UDP trackers connect directly\./)
    ).toBeVisible()
  })

  it('saves plugin proxying independently of the other uses', async () => {
    render(<NetworkDialog open onClose={vi.fn()} labelKey="" descKey="" />)
    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('button', { name: /import from system/i })
    )
    await user.click(screen.getByRole('button', { name: 'Use proxy for' }))
    const plugins = await screen.findByRole('menuitemcheckbox', {
      name: 'Plugin installation and updates',
    })
    expect(plugins).toHaveAttribute('aria-checked', 'false')
    await user.click(plugins)
    expect(plugins).toHaveAttribute('aria-checked', 'true')
    expect(
      screen.getByRole('menuitemcheckbox', { name: 'File downloads' })
    ).toHaveAttribute('aria-checked', 'false')
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(
        Commands.UpdateSettings,
        expect.objectContaining({
          proxy: expect.objectContaining({
            scopes: { plugins: true },
          }),
        })
      )
    )
  })

  it('shows an actionable error for an enabled proxy without a server', async () => {
    const onClose = vi.fn()
    render(<NetworkDialog open onClose={onClose} labelKey="" descKey="" />)
    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('switch', { name: 'Enable proxy' })
    )
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(
      await screen.findByText(
        'Enter a server name or IP address, without http:// or a port.'
      )
    ).toBeVisible()
    expect(onClose).not.toHaveBeenCalled()
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.UpdateSettings,
      expect.anything()
    )
  })

  it('validates edits to saved STUN addresses and persists the corrected string array', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === Queries.GetSettings)
        return {
          ...FIXTURE,
          nat: { ...FIXTURE.nat, stunServers: ['stun.example.com:3478'] },
        }
      return { saved: true }
    })
    render(<NetworkDialog open onClose={vi.fn()} labelKey="" descKey="" />)
    const input = await screen.findByDisplayValue('stun.example.com:3478')
    fireEvent.change(input, { target: { value: 'stun.example.com:99999' } })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Use host:port, such as/)).toBeVisible()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.UpdateSettings,
      expect.anything()
    )
    fireEvent.change(input, { target: { value: 'stun.example.com:19302' } })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(Commands.UpdateSettings, {
        nat: { stunServers: ['stun.example.com:19302'] },
      })
    )
  })

  it('shows errors for an individual bypass entry instead of silently blocking Save', async () => {
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === Queries.GetSettings)
        return {
          ...FIXTURE,
          proxy: { ...FIXTURE.proxy, enabled: true, host: 'localhost' },
        }
      return { saved: true }
    })
    render(<NetworkDialog open onClose={vi.fn()} labelKey="" descKey="" />)
    const input = await screen.findByPlaceholderText(/localhost/)
    fireEvent.change(input, { target: { value: 'x'.repeat(254) } })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(
      await screen.findByText('Use 253 characters or fewer.')
    ).toBeVisible()
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.UpdateSettings,
      expect.anything()
    )
  })
})
