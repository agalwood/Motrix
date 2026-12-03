import '@testing-library/jest-dom/vitest'
import {
  useSettingsForm,
  useSettingsSubmit,
} from '@renderer/components/settings-kit/use-settings-form'
import { Toaster } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import { DEFAULT_MEDIA_SETTINGS } from '@shared/schemas'
import type { FfmpegInstallStatus } from '@shared/schemas/ffmpeg-release'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { FormProvider } from 'react-hook-form'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { integrationFormSchema } from '../settings-form-schemas'
import type { IntegrationFormValues } from './integration-dialog'
import { MediaToolsSection } from './media-tools-section'

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  },
}))

function downloadText(key: string) {
  return i18n.t(`settings.integration.media.download.${key}`, {
    tool: 'FFmpeg',
  })
}

function notifications() {
  return within(
    screen.getByRole('region', {
      name: i18n.t('notification.center.toastRegionAria'),
    })
  )
}

function detectionText(key: string) {
  return i18n.t(`settings.integration.media.detection.status.${key}`)
}

function openAdvanced() {
  fireEvent.click(
    screen.getByRole('button', {
      name: i18n.t('settings.integration.media.advanced'),
    })
  )
}

function TestForm({
  onSave = () => {},
}: {
  onSave?: (values: IntegrationFormValues) => void
}) {
  const form = useSettingsForm<IntegrationFormValues>(integrationFormSchema, {
    app: {
      browserBridgeEnabled: false,
      protocols: { magnet: false },
    },
    media: { ...DEFAULT_MEDIA_SETTINGS },
  })
  const submit = useSettingsSubmit(form, onSave)
  return (
    <Toaster>
      <FormProvider {...form}>
        <MediaToolsSection />
        <button type="button" onClick={submit}>
          Save
        </button>
      </FormProvider>
    </Toaster>
  )
}

function mockInstallStatus(status: Partial<FfmpegInstallStatus>) {
  Object.defineProperty(transport, 'platform', {
    configurable: true,
    value: 'linux',
  })
  const snapshot: FfmpegInstallStatus = {
    phase: 'downloading',
    bytesReceived: 50,
    bytesTotal: 100,
    percent: 0.5,
    directory: null,
    releaseVersion: '9.0.2-motrix.2',
    error: null,
    ...status,
  }
  vi.mocked(transport.invoke).mockImplementation(async (channel) =>
    channel === Queries.GetFfmpegInstallStatus
      ? snapshot
      : { active: null, candidates: [] }
  )
  return snapshot
}

describe('MediaToolsSection', () => {
  it.each(['darwin', 'linux', 'web'])(
    'offers verified one-click install on %s only after consent',
    async (platform) => {
      Object.defineProperty(transport, 'platform', {
        configurable: true,
        value: platform,
      })
      vi.mocked(transport.invoke).mockImplementation(async (channel) =>
        channel === Commands.InstallFfmpeg
          ? { ok: true, releaseVersion: '9.0.2-motrix.2' }
          : channel === Queries.GetFfmpegInstallStatus
            ? {
                phase: 'idle',
                bytesReceived: 0,
                bytesTotal: 0,
                percent: null,
                directory: null,
                releaseVersion: null,
                error: null,
              }
            : { active: null, candidates: [] }
      )
      render(<TestForm />)
      fireEvent.click(
        await screen.findByRole('button', { name: downloadText('action') })
      )
      expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallFfmpeg)
      expect(
        screen.getByText(downloadText('projectDisclosure'))
      ).toHaveTextContent('FFmpeg')
      fireEvent.click(
        screen.getByRole('button', {
          name: downloadText('verifyInstall'),
        })
      )
      expect(
        await notifications().findByText(downloadText('installed'))
      ).toBeVisible()
      expect(screen.queryByText(downloadText('restartPluginHint'))).toBeNull()
      openAdvanced()
      if (platform === 'web') {
        expect(screen.queryByText(downloadText('restartPluginHint'))).toBeNull()
      } else {
        expect(
          screen.getByText(downloadText('restartPluginHint'))
        ).toBeVisible()
      }
      expect(
        screen.queryByRole('button', {
          name: downloadText('verifyInstall'),
        })
      ).not.toBeInTheDocument()
      fireEvent.click(
        screen.getByRole('button', { name: downloadText('action') })
      )
      expect(
        screen.getByRole('button', {
          name: downloadText('verifyInstall'),
        })
      ).toBeVisible()
      expect(
        vi
          .mocked(transport.invoke)
          .mock.calls.filter(([channel]) => channel === Commands.InstallFfmpeg)
      ).toHaveLength(1)
    }
  )
  it('mirrors an in-flight download after reopening, shows byte progress, and prevents duplicate operations', async () => {
    mockInstallStatus({})
    render(<TestForm />)
    const progress = await screen.findByRole('progressbar', {
      name: downloadText('progress'),
    })
    expect(progress).toHaveAttribute('aria-valuenow', '50')
    expect(progress).toHaveClass('sr-only', 'absolute!', 'h-px', 'w-px')
    const button = screen.getByRole('button', {
      name: `${downloadText('phases.downloading')} 50%`,
    })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveAttribute('aria-describedby', progress.id)
    expect(button).toHaveAttribute('title', '50 / 100 bytes')
    expect(button).toHaveTextContent('50%')
    expect(button).not.toHaveTextContent(downloadText('phases.downloading'))
    expect(
      button.querySelector('[data-slot="ffmpeg-download-fill"]')
    ).toHaveStyle({ transform: 'scaleX(0.5)' })
    fireEvent.click(button)
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallFfmpeg)
    expect(transport.on).toHaveBeenCalledWith(
      Events.FfmpegInstallStatusChanged,
      expect.any(Function)
    )
  })

  it.each(['metadata', 'downloading'] as const)(
    'dismisses confirmation locally, cancels an active %s operation, and allows another attempt',
    async (phase) => {
      const status = mockInstallStatus({ phase: 'idle', percent: null })
      const result = Promise.withResolvers<{ ok: false; error: 'cancelled' }>()
      vi.mocked(transport.invoke).mockImplementation(async (channel) => {
        if (channel === Queries.GetFfmpegInstallStatus) return { ...status }
        if (channel === Commands.InstallFfmpeg) {
          status.phase = phase
          return result.promise
        }
        if (channel === Commands.CancelFfmpegInstall) {
          status.phase = 'cancelled'
          return
        }
        return { active: null, candidates: [] }
      })
      render(<TestForm />)
      const installName = {
        name: downloadText('verifyInstall'),
      }
      const cancelName = { name: i18n.t('common.cancel') }
      const start = await screen.findByRole('button', {
        name: downloadText('action'),
      })
      fireEvent.click(start)
      fireEvent.click(screen.getByRole('button', cancelName))
      expect(screen.queryByRole('button', installName)).toBeNull()
      expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallFfmpeg)
      expect(transport.invoke).not.toHaveBeenCalledWith(
        Commands.CancelFfmpegInstall
      )

      fireEvent.click(start)
      fireEvent.click(screen.getByRole('button', installName))
      expect(transport.invoke).toHaveBeenCalledWith(Commands.InstallFfmpeg)
      expect(
        screen.getByRole('button', { name: downloadText('phases.idle') })
      ).toBeDisabled()
      const listener = vi
        .mocked(transport.on)
        .mock.calls.find(
          ([event]) => event === Events.FfmpegInstallStatusChanged
        )?.[1]
      expect(listener).toBeDefined()
      await act(async () => listener?.())
      fireEvent.click(await screen.findByRole('button', cancelName))
      expect(transport.invoke).toHaveBeenCalledWith(
        Commands.CancelFfmpegInstall
      )
      await act(async () => {
        listener?.()
        result.resolve({ ok: false, error: 'cancelled' })
      })
      expect(
        await notifications().findByText(downloadText('cancelled'))
      ).toBeVisible()
      await waitFor(() => expect(start).toBeEnabled())
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByText(downloadText('installed'))).toBeNull()
      expect(screen.queryByRole('button', cancelName)).toBeNull()
      expect(screen.queryByRole('progressbar')).toBeNull()
      fireEvent.click(start)
      expect(screen.getByRole('button', installName)).toBeEnabled()
    }
  )
  it.each([
    [0, '0%', 'scaleX(0)'],
    [0.456, '46%', 'scaleX(0.46)'],
    [0.999, '99%', 'scaleX(0.99)'],
    [1, '100%', 'scaleX(1)'],
  ] as const)(
    'fills the download button for progress %s',
    async (percent, label, transform) => {
      mockInstallStatus({ percent })
      render(<TestForm />)
      const button = await screen.findByRole('button', {
        name: `${downloadText('phases.downloading')} ${label}`,
      })
      expect(button).toHaveTextContent(label)
      expect(button).toBeDisabled()
      const fill = button.querySelector('[data-slot="ffmpeg-download-fill"]')
      expect(fill).toHaveStyle({ transform })
      expect(fill).toHaveAttribute('aria-hidden', 'true')
      expect(fill).toHaveClass(
        'transition-transform',
        'motion-reduce:transition-none'
      )
      expect(screen.getByRole('progressbar')).toHaveAttribute(
        'aria-valuenow',
        label.replace('%', '')
      )
      expect(
        screen.queryByText(downloadText('installed'))
      ).not.toBeInTheDocument()
      expect(
        screen.queryByText(downloadText('projectDisclosure'), { exact: false })
      ).not.toBeInTheDocument()
    }
  )

  it('does not invent a percentage while the download size is unknown', async () => {
    mockInstallStatus({ bytesTotal: 0, percent: null })
    render(<TestForm />)
    const button = await screen.findByRole('button', {
      name: downloadText('phases.downloading'),
    })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).not.toHaveAttribute('title')
    const spinner = button.querySelector('.animate-spin')
    expect(spinner).toBeInTheDocument()
    expect(spinner).toHaveClass('motion-reduce:animate-none')
    expect(
      button.querySelector('[data-slot="ffmpeg-download-fill"]')
    ).toBeNull()
    expect(button).not.toHaveTextContent('%')
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
  })

  it.each([
    'metadata',
    'verifying',
    'extracting',
    'systemTrust',
    'installing',
  ] as const)(
    'shows the %s phase inside the button without download progress',
    async (phase) => {
      const label = downloadText(`phases.${phase}`)
      mockInstallStatus({ phase, percent: 1 })
      render(<TestForm />)
      const button = await screen.findByRole('button', { name: label })
      expect(button).toHaveTextContent(label)
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('aria-busy', 'true')
      expect(button).not.toHaveAttribute('aria-describedby')
      expect(button.querySelector('.animate-spin')).toBeInTheDocument()
      expect(
        button.querySelector('[data-slot="ffmpeg-download-fill"]')
      ).toBeNull()
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
      if (phase === 'metadata') {
        expect(
          screen.getByRole('button', { name: i18n.t('common.cancel') })
        ).toBeEnabled()
      } else {
        expect(
          screen.queryByRole('button', { name: i18n.t('common.cancel') })
        ).toBeNull()
      }
      expect(screen.getByRole('status')).toHaveTextContent(label)
    }
  )

  it('updates the same button from download percentage to verification on a transport event', async () => {
    const snapshot = mockInstallStatus({})
    render(<TestForm />)
    const button = await screen.findByRole('button', {
      name: `${downloadText('phases.downloading')} 50%`,
    })
    const listener = vi
      .mocked(transport.on)
      .mock.calls.find(
        ([event]) => event === Events.FfmpegInstallStatusChanged
      )?.[1]
    expect(listener).toBeDefined()
    snapshot.phase = 'verifying'
    snapshot.percent = null
    await act(async () => listener?.())
    expect(
      screen.getByRole('button', { name: downloadText('phases.verifying') })
    ).toBe(button)
    expect(button).toBeDisabled()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(
      button.querySelector('[data-slot="ffmpeg-download-fill"]')
    ).toBeNull()
  })

  it('links to the official FFmpeg manual before install consent', async () => {
    mockInstallStatus({ phase: 'idle', percent: null })
    render(<TestForm />)
    const manual = await screen.findByRole('link', { name: 'FFmpeg manual' })
    expect(manual).toHaveAttribute('href', 'https://motrix.app/manual/ffmpeg/')
    expect(manual).toHaveAttribute('rel', 'noopener noreferrer')
    expect(manual).toHaveAttribute('target', '_blank')
    expect(
      screen.queryByRole('button', {
        name: downloadText('verifyInstall'),
      })
    ).not.toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', { name: downloadText('action') })
    )
    expect(
      screen.getByRole('button', {
        name: downloadText('verifyInstall'),
      })
    ).toBeVisible()
    const trigger = screen.getByRole('button', { name: downloadText('action') })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(
      screen.queryByRole('button', {
        name: downloadText('verifyInstall'),
      })
    ).toBeNull()
    expect(manual).toBeInTheDocument()
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallFfmpeg)
  })

  it.each(['zh-CN', 'zh-TW'])(
    'links to the Chinese FFmpeg manual for %s without English fallback',
    async (locale) => {
      mockInstallStatus({ phase: 'idle', percent: null })
      try {
        await act(async () => i18n.changeLanguage(locale))
        render(<TestForm />)
        const manual = await screen.findByRole('link', {
          name: locale === 'zh-CN' ? 'FFmpeg 手册' : 'FFmpeg 手冊',
        })
        expect(manual).toHaveAttribute(
          'href',
          'https://motrix.app/zh/manual/ffmpeg/'
        )
        expect(
          screen.queryByRole('link', { name: 'FFmpeg manual' })
        ).not.toBeInTheDocument()
      } finally {
        await act(async () => i18n.changeLanguage('en-US'))
      }
    }
  )

  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: undefined,
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
  })

  it('requires an explicit Windows install action and reports failed verification', async () => {
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: 'win32',
    })
    vi.mocked(transport.invoke).mockImplementation(async (channel) =>
      channel === Commands.InstallFfmpeg
        ? { ok: false, error: 'verification' }
        : channel === Queries.GetFfmpegInstallStatus
          ? {
              phase: 'idle',
              bytesReceived: 0,
              bytesTotal: 0,
              percent: null,
              directory: null,
              releaseVersion: null,
              error: null,
            }
          : { active: null, candidates: [] }
    )
    render(<TestForm />)
    fireEvent.click(
      await screen.findByRole('button', { name: downloadText('action') })
    )
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallFfmpeg)
    expect(
      screen.getByText(downloadText('projectDisclosure'), { exact: false })
    ).toBeInTheDocument()
    expect(
      screen.getByText(downloadText('disclosure'), { exact: false })
    ).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', {
        name: downloadText('verifyInstall'),
      })
    )
    expect(
      await notifications().findByText(downloadText('failed'))
    ).toBeVisible()
    expect(transport.invoke).toHaveBeenCalledWith(Commands.InstallFfmpeg)
    expect(
      screen.queryByText(downloadText('installed'))
    ).not.toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', { name: downloadText('action') })
    )
    expect(
      screen.getByRole('button', {
        name: downloadText('verifyInstall'),
      })
    ).toBeEnabled()
    expect(
      within(screen.getByRole('region', { name: 'FFmpeg' })).queryByText(
        downloadText('failed'),
        { exact: false }
      )
    ).toBeNull()
    expect(
      vi
        .mocked(transport.invoke)
        .mock.calls.filter(([channel]) => channel === Commands.InstallFfmpeg)
    ).toHaveLength(1)
  })

  it('refreshes detection only after successful verified Windows installation', async () => {
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: 'win32',
    })
    vi.mocked(transport.invoke).mockImplementation(async (channel) =>
      channel === Commands.InstallFfmpeg
        ? { ok: true, releaseVersion: '9.0.2-motrix.2' }
        : channel === Queries.GetFfmpegInstallStatus
          ? {
              phase: 'idle',
              bytesReceived: 0,
              bytesTotal: 0,
              percent: null,
              directory: null,
              releaseVersion: null,
              error: null,
            }
          : { active: null, candidates: [] }
    )
    render(<TestForm />)
    fireEvent.click(
      await screen.findByRole('button', { name: downloadText('action') })
    )
    fireEvent.click(
      screen.getByRole('button', {
        name: downloadText('verifyInstall'),
      })
    )
    expect(
      await notifications().findByText(downloadText('installed'))
    ).toBeVisible()
    expect(
      vi
        .mocked(transport.invoke)
        .mock.calls.filter(
          ([channel]) => channel === Queries.GetFfmpegDetection
        )
    ).toHaveLength(2)
  })
  it('keeps a successful install result when the separate detection refresh fails', async () => {
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: 'darwin',
    })
    let detections = 0
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Commands.InstallFfmpeg)
        return { ok: true, releaseVersion: '9.0.2-motrix.8' }
      if (channel === Queries.GetFfmpegInstallStatus)
        return {
          phase: 'idle',
          bytesReceived: 0,
          bytesTotal: 0,
          percent: null,
          directory: null,
          releaseVersion: null,
          error: null,
        }
      if (channel === Queries.GetFfmpegDetection && ++detections > 1)
        throw new Error('detection refresh unavailable')
      return { active: null, candidates: [] }
    })
    render(<TestForm />)
    fireEvent.click(
      await screen.findByRole('button', { name: downloadText('action') })
    )
    fireEvent.click(
      screen.getByRole('button', {
        name: downloadText('verifyInstall'),
      })
    )
    expect(
      await notifications().findByText(downloadText('installed'))
    ).toBeVisible()
    expect(await screen.findByText(detectionText('failed'))).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    openAdvanced()
    expect(screen.getByRole('alert')).toHaveTextContent(
      downloadText('detectionRefreshFailed')
    )
    expect(
      screen.getByText(
        'Restart Motrix for active plugins to detect the installation.'
      )
    ).toBeInTheDocument()
    expect(
      screen.queryByText(downloadText('failed'), { exact: false })
    ).not.toBeInTheDocument()
  })

  it('places the FFmpeg download action before refresh without a separate card', async () => {
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: 'web',
    })
    vi.mocked(transport.invoke).mockResolvedValue({
      active: null,
      candidates: [],
    })
    render(<TestForm />)

    const card = await screen.findByTestId('media-detection-card')
    const download = within(card).getByRole('button', {
      name: downloadText('action'),
    })
    const refresh = within(card).getByRole('button', { name: 'Refresh' })

    expect(download).not.toHaveAttribute('href')
    expect(
      download.compareDocumentPosition(refresh) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(screen.queryByText('Motrix static FFmpeg')).not.toBeInTheDocument()
  })

  it('restores server installation progress in the browser and refreshes it after reconnect', async () => {
    const status = mockInstallStatus({})
    Object.defineProperty(transport, 'platform', {
      configurable: true,
      value: 'web',
    })
    const onConnectionChange = vi.fn()
    Object.defineProperty(transport, 'onConnectionChange', {
      configurable: true,
      value: onConnectionChange,
    })
    const view = render(<TestForm />)
    expect(
      await screen.findByRole('button', {
        name: `${downloadText('phases.downloading')} 50%`,
      })
    ).toBeDisabled()
    status.bytesReceived = 80
    status.percent = 0.8
    await act(async () =>
      onConnectionChange.mock.calls[0][0]({ state: 'connected' })
    )
    expect(
      await screen.findByRole('button', { name: 'Downloading FFmpeg… 80%' })
    ).toBeDisabled()
    view.unmount()
    Object.defineProperty(transport, 'onConnectionChange', {
      configurable: true,
      value: undefined,
    })
  })

  it('copies the complete Motrix data FFmpeg path when clicked', async () => {
    const managedPath =
      '/Users/example/Library/Application Support/Motrix/binaries/ffmpeg-verified/releases/hash-darwin-arm64/ffmpeg'
    vi.mocked(transport.invoke).mockResolvedValue({
      active: { path: managedPath, version: '9.0.2' },
      candidates: [
        { kind: 'manual', path: null, state: 'unconfigured' },
        {
          kind: 'userData',
          path: managedPath,
          state: 'active',
          version: '9.0.2',
        },
      ],
    })
    render(<TestForm />)

    expect(
      await screen.findByRole('heading', { name: 'FFmpeg 9.0.2' })
    ).toBeVisible()
    expect(
      screen.getByText(i18n.t('settings.integration.media.desc'))
    ).toBeVisible()
    const source = i18n.t('settings.integration.media.detection.usingSource', {
      source: i18n.t('settings.integration.media.candidateKind.userData'),
    })
    const count = i18n.t(
      'settings.integration.media.detection.sourcesChecked',
      { count: 2 }
    )
    expect(screen.queryByText(source)).toBeNull()
    expect(screen.queryByText(count)).toBeNull()
    expect(screen.queryByTitle(managedPath)).toBeNull()
    expect(
      screen.queryByText(i18n.t('settings.integration.media.applyHint'))
    ).not.toBeInTheDocument()
    fireEvent.click(
      await screen.findByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
    )
    expect(screen.getByText(source, { exact: false })).toBeVisible()
    expect(screen.getByText(count, { exact: false })).toBeVisible()
    const managedPathButton = await screen.findByRole('button', {
      name: 'Copy Motrix FFmpeg path',
    })
    const managedRow = screen.getByTestId('candidate-row-userData')
    expect(within(managedRow).getByTitle(managedPath)).toHaveAttribute(
      'title',
      managedPath
    )
    expect(managedPathButton).toHaveAttribute('data-size', 'icon-xs')
    expect(managedPathButton.lastElementChild).toHaveAttribute(
      'data-icon',
      'copy'
    )

    fireEvent.click(managedPathButton)

    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(managedPath)
    )
  })

  it('shows and copies the complete installed directory without hiding its suffix', async () => {
    const directory =
      '/Users/example/Library/Application Support/Motrix/binaries/ffmpeg-verified/releases/hash-darwin-arm64'
    mockInstallStatus({ phase: 'installed', directory, percent: null })
    render(<TestForm />)
    expect(screen.queryByTestId('ffmpeg-installed-directory')).toBeNull()
    openAdvanced()
    const row = await screen.findByTestId('ffmpeg-installed-directory')
    expect(within(row).getByTitle(directory)).toHaveAttribute(
      'data-slot',
      'middle-ellipsis'
    )
    expect(within(row).getByText('Installed directory:')).toBeVisible()
    fireEvent.click(
      within(row).getByRole('button', { name: 'Copy Motrix FFmpeg path' })
    )
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(directory)
    )
  })

  it.each(['env', 'path'] as const)(
    'keeps the complete %s path in the title',
    async (kind) => {
      const binaryPath = '/opt/media tools/ffmpeg/bin/ffmpeg'
      vi.mocked(transport.invoke).mockResolvedValue({
        active: null,
        candidates: [{ kind, path: binaryPath, state: 'available' }],
      })
      render(<TestForm />)
      fireEvent.click(
        await screen.findByRole('button', {
          name: i18n.t('settings.integration.media.advanced'),
        })
      )
      expect(
        within(screen.getByTestId(`candidate-row-${kind}`)).getByTitle(
          binaryPath
        )
      ).toHaveAttribute('data-slot', 'middle-ellipsis')
    }
  )

  it('edits the custom FFmpeg path directly in the detection row', async () => {
    vi.mocked(transport.invoke).mockResolvedValue({
      active: null,
      candidates: [
        { kind: 'manual', path: null, state: 'unconfigured' },
        { kind: 'env', path: null, state: 'unconfigured' },
      ],
    })
    render(<TestForm />)

    fireEvent.click(
      await screen.findByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
    )
    const manualRow = await screen.findByTestId('candidate-row-manual')
    expect(within(manualRow).queryByRole('textbox')).not.toBeInTheDocument()
    expect(within(manualRow).getAllByText('Not set')).toHaveLength(2)

    fireEvent.click(
      within(manualRow).getByRole('button', {
        name: 'Edit custom FFmpeg path',
      })
    )
    const input = within(manualRow).getByRole('textbox', {
      name: 'Custom FFmpeg path',
    })

    expect(input).toHaveAttribute('placeholder', 'Not set')
    fireEvent.change(input, { target: { value: '/opt/ffmpeg/bin/ffmpeg' } })
    expect(input).toHaveValue('/opt/ffmpeg/bin/ffmpeg')
    expect(
      screen.getByText(i18n.t('settings.integration.media.applyHint'))
    ).toBeVisible()
    expect(input).toHaveAttribute('title', '/opt/ffmpeg/bin/ffmpeg')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(within(manualRow).queryByRole('textbox')).not.toBeInTheDocument()
    )
    expect(within(manualRow).getByText('/opt/ffmpeg/bin/ffmpeg')).toBeVisible()
    expect(
      within(manualRow).getByTitle('/opt/ffmpeg/bin/ffmpeg')
    ).toHaveAttribute('data-slot', 'middle-ellipsis')
    expect(
      within(manualRow).getByRole('button', {
        name: 'Edit custom FFmpeg path',
      })
    ).toBeVisible()
    expect(
      within(await screen.findByTestId('candidate-row-env')).queryByRole(
        'textbox'
      )
    ).not.toBeInTheDocument()
  })

  it('keeps the tool name and shows only a short status while detection runs or finds no binary', async () => {
    const checking = Promise.withResolvers<{ active: null; candidates: [] }>()
    vi.mocked(transport.invoke).mockImplementation(async (channel) =>
      channel === Queries.GetFfmpegDetection ? checking.promise : null
    )
    render(<TestForm />)
    expect(screen.getByRole('heading', { name: 'FFmpeg' })).toBeVisible()
    expect(screen.getByText(detectionText('checking'))).toBeVisible()
    await act(async () => checking.resolve({ active: null, candidates: [] }))
    expect(screen.getByRole('heading', { name: 'FFmpeg' })).toBeVisible()
    expect(screen.getByText(detectionText('missing'))).toBeVisible()
    expect(
      screen.queryByText(
        i18n.t('settings.integration.media.detection.unavailableDesc')
      )
    ).toBeNull()
    expect(
      screen.queryByText(
        i18n.t('settings.integration.media.detection.sourcesChecked', {
          count: 0,
        })
      )
    ).toBeNull()
  })

  it('shows a retryable initial detection failure and recovers on Refresh without a macOS blocked warning', async () => {
    let unavailable = true
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetFfmpegDetection && unavailable)
        throw new Error('FFMPEG_RELEASE_UNAVAILABLE')
      return {
        active: { path: '/legacy/ffmpeg', version: '9.0.2' },
        candidates: [
          { kind: 'userData', path: '/legacy/ffmpeg', state: 'active' },
        ],
      }
    })
    render(<TestForm />)
    expect(await screen.findByText(detectionText('failed'))).toBeVisible()
    expect(screen.getByRole('heading', { name: 'FFmpeg' })).toBeVisible()
    expect(screen.queryByText(detectionText('blocked'))).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    openAdvanced()
    expect(screen.getByRole('alert')).toHaveTextContent(
      downloadText('detectionRefreshFailed')
    )
    unavailable = false
    fireEvent.click(screen.getByRole('button', { name: /^Refresh$/ }))
    expect(await screen.findByText('FFmpeg 9.0.2')).toBeInTheDocument()
    expect(
      screen.queryByText(downloadText('detectionRefreshFailed'), {
        exact: false,
      })
    ).not.toBeInTheDocument()
  })

  it('does not let a late initial failure overwrite a successful retry', async () => {
    let rejectInitial!: (error: Error) => void
    const initial = new Promise((_, reject) => {
      rejectInitial = reject
    })
    let calls = 0
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === Queries.GetFfmpegDetection && ++calls === 1)
        return initial
      return {
        active: { path: '/legacy/ffmpeg', version: '9.0.2' },
        candidates: [
          { kind: 'userData', path: '/legacy/ffmpeg', state: 'active' },
        ],
      }
    })
    render(<TestForm />)
    fireEvent.click(screen.getByRole('button', { name: /^Refresh$/ }))
    expect(await screen.findByText('FFmpeg 9.0.2')).toBeInTheDocument()
    await act(async () => rejectInitial(new Error('old request timed out')))
    expect(
      screen.queryByText(downloadText('detectionRefreshFailed'), {
        exact: false,
      })
    ).not.toBeInTheDocument()
  })

  it.each(['manual', 'path', 'none'])(
    'shows incomplete verification while preserving the %s detection result',
    async (source) => {
      vi.mocked(transport.invoke).mockResolvedValue({
        active:
          source === 'none'
            ? null
            : { path: '/custom/ffmpeg', version: '9.0.2' },
        candidates: [
          ...(source === 'none'
            ? []
            : [{ kind: source, path: '/custom/ffmpeg', state: 'active' }]),
          {
            kind: 'userData',
            path: '/legacy/ffmpeg',
            state: 'verification_unavailable',
          },
        ],
      })
      render(<TestForm />)
      if (source === 'none') {
        expect(await screen.findByText(detectionText('failed'))).toBeVisible()
        expect(screen.getByRole('heading', { name: 'FFmpeg' })).toBeVisible()
      } else {
        expect(
          await screen.findByRole('heading', { name: 'FFmpeg 9.0.2' })
        ).toBeVisible()
        expect(
          screen.getByText(i18n.t('settings.integration.media.desc'))
        ).toBeVisible()
      }
      expect(screen.queryByText(detectionText('blocked'))).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      openAdvanced()
      expect(screen.getByRole('alert')).toHaveTextContent(
        downloadText('detectionRefreshFailed')
      )
      expect(
        within(screen.getByTestId('candidate-row-userData')).getByText(
          'Verification unavailable'
        )
      ).toBeInTheDocument()
    }
  )

  it('shows a macOS trust failure instead of reporting the file as missing', async () => {
    vi.mocked(transport.invoke).mockResolvedValue({
      active: null,
      candidates: [
        { kind: 'manual', path: null, state: 'unconfigured' },
        {
          kind: 'userData',
          path: '/Users/example/ffmpeg',
          state: 'untrusted',
        },
      ],
    })
    render(<TestForm />)

    expect(
      await screen.findByText(detectionText('blocked'))
    ).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
    )
    expect(await screen.findByText('Blocked by macOS')).toBeInTheDocument()
    expect(screen.queryByText('Not found')).not.toBeInTheDocument()
  })

  it.each([
    [
      'media-staging-mb-input',
      '65537',
      'Enter a whole number from 256 to 65536.',
      '2048',
    ],
    [
      'media-op-timeout-sec-input',
      '1.5',
      'Enter a whole number from 60 to 3600.',
      '600',
    ],
  ])(
    'blocks invalid %s and saves its correction',
    async (id, value, message, valid) => {
      vi.mocked(transport.invoke).mockResolvedValue({
        active: null,
        candidates: [],
      })
      const onSave = vi.fn()
      render(<TestForm onSave={onSave} />)
      const advanced = await screen.findByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
      expect(advanced).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(advanced)
      const input = screen.getByTestId(id)
      fireEvent.change(input, { target: { value } })
      fireEvent.click(advanced)
      expect(advanced).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(await screen.findByText(message)).toBeVisible()
      expect(advanced).toHaveAttribute('aria-expanded', 'true')
      expect(onSave).not.toHaveBeenCalled()
      fireEvent.change(screen.getByTestId(id), { target: { value: valid } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    }
  )

  it('keeps an invalid custom path visible and editable until it is corrected', async () => {
    vi.mocked(transport.invoke).mockResolvedValue({
      active: null,
      candidates: [],
    })
    const onSave = vi.fn()
    render(<TestForm onSave={onSave} />)
    fireEvent.click(
      await screen.findByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
    )
    fireEvent.click(
      await screen.findByRole('button', { name: 'Edit custom FFmpeg path' })
    )
    const input = screen.getByRole('textbox', { name: 'Custom FFmpeg path' })
    fireEvent.change(input, { target: { value: '/tmp/\0ffmpeg' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(
      await screen.findByText(
        'Remove line breaks or hidden control characters.'
      )
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).not.toHaveBeenCalled()
    expect(input).toBeVisible()
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
  })
})
