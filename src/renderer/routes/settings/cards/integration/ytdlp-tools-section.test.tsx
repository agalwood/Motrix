import '@testing-library/jest-dom/vitest'
import { useSettingsForm } from '@renderer/components/settings-kit/use-settings-form'
import { Toaster } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { transport } from '@renderer/lib/transport'
import { PlatformServicesProvider } from '@renderer/platform/services'
import { EXTERNAL_URLS } from '@shared/external-urls'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import { DEFAULT_MEDIA_SETTINGS } from '@shared/schemas'
import type { YtdlpInstallStatus } from '@shared/types/ytdlp-install'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider } from 'react-hook-form'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { integrationFormSchema } from '../settings-form-schemas'
import type { IntegrationFormValues } from './integration-dialog'
import { YtdlpToolsSection } from './ytdlp-tools-section'

vi.mock('@renderer/lib/transport', () => ({
  transport: { invoke: vi.fn(), on: vi.fn(), off: vi.fn() },
}))

const found = {
  enabled: false,
  available: true,
  binaryPath: '/usr/bin/yt-dlp',
  version: '2026.08.19',
}
const key = 'settings.integration.media.ytdlp'
function downloadText(key: string) {
  return i18n.t(`settings.integration.media.download.${key}`, {
    tool: 'yt-dlp',
  })
}

function notifications() {
  return within(
    screen.getByRole('region', {
      name: i18n.t('notification.center.toastRegionAria'),
    })
  )
}

function detectionText(state: string) {
  return i18n.t(`settings.integration.media.detection.status.${state}`)
}

const detect = vi.fn<() => Promise<unknown>>()
let installCompletion: ReturnType<
  typeof Promise.withResolvers<YtdlpInstallStatus>
>
let installStatus: YtdlpInstallStatus
type MaxHeight = IntegrationFormValues['media']['ytdlpMaxHeight']

function TestForm({
  savedPath = '',
  savedFormat = '',
  savedMaxHeight = null,
  onSaveFormat,
}: {
  savedPath?: string
  savedFormat?: string
  savedMaxHeight?: MaxHeight
  onSaveFormat?: (format: string, maxHeight: MaxHeight) => void
}) {
  const form = useSettingsForm<IntegrationFormValues>(integrationFormSchema, {
    app: { browserBridgeEnabled: true, protocols: { magnet: false } },
    media: {
      ...DEFAULT_MEDIA_SETTINGS,
      ytdlpBinaryPath: savedPath,
      ytdlpFormat: savedFormat,
      ytdlpMaxHeight: savedMaxHeight,
    },
  })
  return (
    <Toaster>
      <FormProvider {...form}>
        <YtdlpToolsSection />
        {onSaveFormat && (
          <button
            type="button"
            onClick={form.handleSubmit(({ media }) =>
              onSaveFormat(media.ytdlpFormat, media.ytdlpMaxHeight)
            )}
          >
            {i18n.t('common.save')}
          </button>
        )}
      </FormProvider>
    </Toaster>
  )
}

async function selectFormat(
  user: ReturnType<typeof userEvent.setup>,
  preset:
    | 'auto'
    | 'max2160'
    | 'max1080'
    | 'max720'
    | 'single'
    | 'audio'
    | 'custom'
) {
  await user.click(screen.getByTestId('ytdlp-format-preset'))
  await user.click(
    await screen.findByRole('option', {
      name: i18n.t(`${key}.formatPresets.${preset}`),
    })
  )
}

describe('yt-dlp settings', () => {
  beforeEach(() => {
    installCompletion = Promise.withResolvers<YtdlpInstallStatus>()
    detect.mockReset().mockResolvedValue(found)
    installStatus = {
      supported: true,
      phase: 'idle',
      bytesReceived: 0,
      bytesTotal: 0,
      error: null,
    }
    vi.mocked(transport.on).mockClear()
    vi.mocked(transport.invoke)
      .mockReset()
      .mockImplementation(async (channel) => {
        if (channel === Queries.GetYtdlpDetection) return detect()
        if (channel === Queries.GetYtdlpInstallStatus)
          return { ...installStatus }
        if (channel === Commands.InstallYtdlp) {
          installStatus = {
            ...installStatus,
            phase: 'downloading',
            bytesReceived: 5,
            bytesTotal: 10,
          }
          for (const [event, listener] of vi.mocked(transport.on).mock.calls) {
            if (event === Events.YtdlpInstallStatusChanged) listener()
          }
          return installCompletion.promise
        }
        if (channel === Commands.CancelYtdlpInstall) {
          installStatus = { ...installStatus, phase: 'cancelled', error: null }
          return
        }
        throw new Error(`Unexpected call: ${channel}`)
      })
  })

  it('keeps advanced controls editable while extraction is off', async () => {
    const user = userEvent.setup()
    render(<TestForm />)

    const toggle = screen.getByRole('switch', { name: i18n.t(`${key}.title`) })
    const advanced = screen.getByRole('button', {
      name: i18n.t('settings.integration.media.advanced'),
    })
    expect(toggle).toBeVisible()
    expect(toggle).not.toBeChecked()
    expect(advanced).toHaveAttribute('aria-expanded', 'false')
    expect(
      await screen.findByRole('heading', { name: `yt-dlp ${found.version}` })
    ).toBeVisible()
    expect(screen.getByRole('status').textContent).toBe(
      i18n.t(`${key}.description`)
    )
    expect(screen.queryByTitle(found.binaryPath)).toBeNull()
    await user.click(advanced)
    expect(
      screen.getByRole('switch', { name: i18n.t('mediaPicker.ask') })
    ).toBeEnabled()
    expect(screen.getByTitle(found.binaryPath)).toBeVisible()
    await selectFormat(user, 'custom')
    const format = screen.getByTestId('ytdlp-format-input')
    fireEvent.change(format, { target: { value: 'bestaudio' } })
    await user.click(advanced)
    await user.click(advanced)
    expect(screen.getByTestId('ytdlp-format-input')).toHaveValue('bestaudio')
    expect(toggle).not.toBeChecked()
  })

  it('offers all seven choices and saves the height limit independently of the selector', async () => {
    const user = userEvent.setup()
    const save = vi.fn()
    render(<TestForm onSaveFormat={save} />)
    await user.click(
      screen.getByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
    )
    expect(screen.getByTestId('ytdlp-format-preset')).toHaveTextContent(
      i18n.t(`${key}.formatPresets.auto`)
    )
    await user.click(screen.getByTestId('ytdlp-format-preset'))
    expect(await screen.findAllByRole('option')).toHaveLength(7)
    await user.keyboard('{Escape}')
    const single = "b[protocol~='^https?$']"
    const audio = "ba[protocol~='^https?$']"
    const cases = [
      ['max2160', '', 2160],
      ['single', single, null],
      ['max1080', single, 1080],
      ['audio', audio, null],
      ['max720', audio, 720],
      ['auto', '', null],
    ] as const
    for (const [preset, format, maxHeight] of cases) {
      await selectFormat(user, preset)
      expect(screen.queryByTestId('ytdlp-format-input')).toBeNull()
      await user.click(
        screen.getByRole('button', { name: i18n.t('common.save') })
      )
      await waitFor(() =>
        expect(save).toHaveBeenLastCalledWith(format, maxHeight)
      )
    }
  })

  it('preserves custom expressions verbatim across preset changes and reopening advanced options', async () => {
    const user = userEvent.setup()
    const save = vi.fn()
    const existing = "  b[protocol~='^https?$']  "
    const draft = '  bestaudio[ext=m4a]/bestaudio  '
    render(<TestForm savedFormat={existing} onSaveFormat={save} />)
    const advanced = screen.getByRole('button', {
      name: i18n.t('settings.integration.media.advanced'),
    })
    await user.click(advanced)
    expect(screen.getByTestId('ytdlp-format-preset')).toHaveTextContent(
      i18n.t(`${key}.formatPresets.custom`)
    )
    const input = screen.getByTestId('ytdlp-format-input')
    expect(input).toHaveValue(existing)
    fireEvent.change(input, { target: { value: draft } })
    await selectFormat(user, 'single')
    await user.click(advanced)
    await user.click(advanced)
    await selectFormat(user, 'custom')
    expect(screen.getByTestId('ytdlp-format-input')).toHaveValue(draft)
    expect(save).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole('button', { name: i18n.t('common.save') })
    )
    await waitFor(() => expect(save).toHaveBeenCalledWith(draft, null))
  })

  it('restores the original custom selector after saving a height preset and reopening the form', async () => {
    const user = userEvent.setup()
    const original = '  best[ext=mp4]/best  '
    const save = vi.fn<(format: string, maxHeight: MaxHeight) => void>()
    const view = render(<TestForm savedFormat={original} onSaveFormat={save} />)
    const advanced = { name: i18n.t('settings.integration.media.advanced') }
    const saveButton = { name: i18n.t('common.save') }
    await user.click(screen.getByRole('button', advanced))
    expect(screen.getByTestId('ytdlp-format-input')).toHaveValue(original)
    await selectFormat(user, 'max720')
    await user.click(screen.getByRole('button', advanced))
    await user.click(screen.getByRole('button', advanced))
    expect(screen.getByTestId('ytdlp-format-preset')).toHaveTextContent(
      i18n.t(`${key}.formatPresets.max720`)
    )
    await user.click(screen.getByRole('button', saveButton))
    await waitFor(() => expect(save).toHaveBeenCalledWith(original, 720))
    const [savedFormat, savedMaxHeight] = save.mock.calls[0]!
    view.unmount()

    render(
      <TestForm
        savedFormat={savedFormat}
        savedMaxHeight={savedMaxHeight}
        onSaveFormat={save}
      />
    )
    await user.click(screen.getByRole('button', advanced))
    expect(screen.getByTestId('ytdlp-format-preset')).toHaveTextContent(
      i18n.t(`${key}.formatPresets.max720`)
    )
    expect(screen.queryByTestId('ytdlp-format-input')).toBeNull()
    await selectFormat(user, 'custom')
    expect(screen.getByTestId('ytdlp-format-input')).toHaveValue(original)
    await user.click(screen.getByRole('button', saveButton))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(original, null))
  })

  it('keeps custom editing active for a literal preset expression until the user changes modes', async () => {
    const user = userEvent.setup()
    render(<TestForm />)
    const advanced = screen.getByRole('button', {
      name: i18n.t('settings.integration.media.advanced'),
    })
    await user.click(advanced)
    await selectFormat(user, 'custom')
    const canonical = "ba[protocol~='^https?$']"
    fireEvent.change(screen.getByTestId('ytdlp-format-input'), {
      target: { value: canonical },
    })
    await user.click(advanced)
    await user.click(advanced)
    expect(screen.getByTestId('ytdlp-format-preset')).toHaveTextContent(
      i18n.t(`${key}.formatPresets.custom`)
    )
    expect(screen.getByTestId('ytdlp-format-input')).toHaveValue(canonical)
    await selectFormat(user, 'audio')
    expect(screen.queryByTestId('ytdlp-format-input')).toBeNull()
  })

  it('discards an unsaved custom draft when the form is closed and reopened with its saved preset', async () => {
    const user = userEvent.setup()
    const save = vi.fn()
    const savedFormat = "ba[protocol~='^https?$']"
    const view = render(
      <TestForm savedFormat={savedFormat} onSaveFormat={save} />
    )
    const advanced = { name: i18n.t('settings.integration.media.advanced') }
    await user.click(screen.getByRole('button', advanced))
    await selectFormat(user, 'custom')
    fireEvent.change(screen.getByTestId('ytdlp-format-input'), {
      target: { value: 'bestaudio[ext=m4a]' },
    })
    view.unmount()
    expect(save).not.toHaveBeenCalled()

    render(<TestForm savedFormat={savedFormat} onSaveFormat={save} />)
    await user.click(screen.getByRole('button', advanced))
    expect(screen.getByTestId('ytdlp-format-preset')).toHaveTextContent(
      i18n.t(`${key}.formatPresets.audio`)
    )
    expect(screen.queryByTestId('ytdlp-format-input')).toBeNull()
  })

  it.each(['', '/saved/yt-dlp'])(
    'only rechecks after reverting to the saved path %j',
    async (savedPath) => {
      const user = userEvent.setup()
      render(<TestForm savedPath={savedPath} />)
      await waitFor(() =>
        expect(screen.getByRole('status')).toHaveTextContent(
          i18n.t(`${key}.description`)
        )
      )
      await user.click(
        screen.getByRole('button', {
          name: i18n.t('settings.integration.media.advanced'),
        })
      )
      const path = screen.getByTestId('ytdlp-binary-path-input')
      const refresh = screen.getByRole('button', {
        name: i18n.t(`${key}.refresh`),
      })
      fireEvent.change(path, { target: { value: '/custom/yt-dlp' } })
      expect(screen.getByRole('status').textContent).toBe(
        detectionText('pending')
      )
      expect(screen.getByText(i18n.t(`${key}.pendingPath`))).toBeVisible()
      expect(refresh).toBeDisabled()
      expect(detect).toHaveBeenCalledTimes(1)

      await user.clear(path)
      if (savedPath) {
        expect(refresh).toBeDisabled()
        fireEvent.change(path, { target: { value: savedPath } })
      }
      expect(refresh).toBeEnabled()
      expect(screen.getByRole('status')).toHaveTextContent(
        i18n.t(`${key}.description`)
      )
      await user.click(refresh)
      await waitFor(() => expect(detect).toHaveBeenCalledTimes(2))
    }
  )

  it('preserves the saved path on picker cancellation and only edits the draft on selection', async () => {
    const user = userEvent.setup()
    const pickFile = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('/picked/yt-dlp')
    render(
      <PlatformServicesProvider
        services={{
          kind: 'electron',
          pickFile,
          pickSaveDir: vi.fn(),
          closeHost: vi.fn(),
          readClipboard: vi.fn(),
          openExternal: vi.fn(),
          notify: vi.fn(),
        }}
      >
        <TestForm savedPath="/saved/yt-dlp" />
      </PlatformServicesProvider>
    )
    await user.click(
      screen.getByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
    )
    const path = screen.getByTestId('ytdlp-binary-path-input')
    const browse = screen.getByRole('button', {
      name: i18n.t('settings.common.browse'),
    })
    await user.click(browse)
    expect(pickFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'open', defaultPath: '/saved/yt-dlp' })
    )
    expect(path).toHaveValue('/saved/yt-dlp')
    expect(screen.getByRole('status')).toHaveTextContent(
      i18n.t(`${key}.description`)
    )

    fireEvent.change(path, { target: { value: '/draft/yt-dlp' } })
    await user.click(browse)
    expect(pickFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'open', defaultPath: '/draft/yt-dlp' })
    )
    expect(path).toHaveValue('/picked/yt-dlp')
    expect(screen.getByRole('status').textContent).toBe(
      detectionText('pending')
    )
    expect(screen.getByText(i18n.t(`${key}.pendingPath`))).toBeVisible()
    expect(detect).toHaveBeenCalledTimes(1)
    await user.click(
      screen.getByRole('button', {
        name: i18n.t('settings.integration.media.advanced'),
      })
    )
    expect(screen.queryByText(i18n.t(`${key}.pendingPath`))).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(
      detectionText('pending')
    )
  })

  it('distinguishes a failed check from a missing executable and retries either state', async () => {
    const user = userEvent.setup()
    const checking = Promise.withResolvers<typeof found>()
    detect.mockReturnValueOnce(checking.promise).mockResolvedValueOnce({
      enabled: false,
      available: false,
      binaryPath: null,
      version: null,
    })
    render(<TestForm />)
    const status = screen.getByRole('status')
    const refresh = screen.getByRole('button', {
      name: i18n.t(`${key}.refresh`),
    })
    expect(status).toHaveTextContent(detectionText('checking'))
    expect(refresh).toBeDisabled()
    await act(async () => checking.reject(new Error('probe failed')))
    expect(status).toHaveTextContent(detectionText('failed'))
    await user.click(refresh)
    await waitFor(() =>
      expect(status).toHaveTextContent(detectionText('missing'))
    )
    await user.click(refresh)
    await waitFor(() =>
      expect(status).toHaveTextContent(i18n.t(`${key}.description`))
    )
    expect(detect).toHaveBeenCalledTimes(3)
  })

  it('installs only after confirmation and refreshes the detected version on completion', async () => {
    const user = userEvent.setup()
    const installLabel = downloadText('action')
    detect.mockResolvedValueOnce({
      available: false,
      binaryPath: null,
      version: null,
    })
    render(<TestForm />)
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        detectionText('missing')
      )
    )
    const install = screen.getByRole('button', { name: installLabel })
    await user.click(install)
    expect(
      screen.getByText(downloadText('projectDisclosure'))
    ).toHaveTextContent('yt-dlp')
    await user.click(
      screen.getByRole('button', { name: i18n.t('common.cancel') })
    )
    expect(transport.invoke).not.toHaveBeenCalledWith(Commands.InstallYtdlp)
    expect(transport.invoke).not.toHaveBeenCalledWith(
      Commands.CancelYtdlpInstall
    )

    await user.click(install)
    await user.click(
      screen.getByRole('button', {
        name: downloadText('verifyInstall'),
      })
    )
    expect(transport.invoke).toHaveBeenCalledWith(Commands.InstallYtdlp)
    const progress = await screen.findByRole('progressbar', {
      name: downloadText('progress'),
    })
    expect(progress).toHaveAttribute('aria-valuenow', '50')
    const progressButton = screen.getByRole('button', {
      name: `${downloadText('phases.downloading')} 50%`,
    })
    expect(progressButton).toBeDisabled()
    expect(progressButton).toHaveAttribute('aria-busy', 'true')
    expect(progressButton).toHaveAttribute('aria-describedby', progress.id)
    expect(progressButton).toHaveAttribute(
      'title',
      i18n.t('settings.integration.media.download.bytes', {
        received: '5',
        total: '10',
      })
    )
    expect(install).toBeDisabled()
    const listener = vi
      .mocked(transport.on)
      .mock.calls.find(
        ([name]) => name === Events.YtdlpInstallStatusChanged
      )?.[1]
    expect(listener).toBeDefined()
    installStatus = { ...installStatus, phase: 'installed' }
    await act(async () => {
      await listener?.()
      installCompletion.resolve(installStatus)
    })
    expect(
      await screen.findByRole('heading', { name: `yt-dlp ${found.version}` })
    ).toBeVisible()
    expect(detect).toHaveBeenCalledTimes(2)
    expect(
      await notifications().findByText(downloadText('installed'))
    ).toBeVisible()
    expect(
      within(screen.getByTestId('ytdlp-tools-section')).queryByText(
        downloadText('installed')
      )
    ).toBeNull()
  })

  it('cancels an active yt-dlp download and returns to the installation prompt on retry', async () => {
    installStatus = {
      ...installStatus,
      phase: 'downloading',
      bytesReceived: 4,
      bytesTotal: 10,
    }
    const user = userEvent.setup()
    render(<TestForm />)
    const cancelName = { name: i18n.t('common.cancel') }
    await user.click(await screen.findByRole('button', cancelName))
    expect(transport.invoke).toHaveBeenCalledWith(Commands.CancelYtdlpInstall)
    const start = screen.getByRole('button', { name: downloadText('action') })
    await waitFor(() => expect(start).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(downloadText('installed'))).toBeNull()
    expect(screen.queryByRole('button', cancelName)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
    await user.click(start)
    expect(screen.getByText(downloadText('projectDisclosure'))).toBeVisible()
  })

  it.each([
    ['verification', 'settings.integration.media.download.errors.verification'],
    ['python-unavailable', `${key}.pythonUnavailable`],
  ] as const)(
    'explains the %s installation failure and offers the upstream release',
    async (error, message) => {
      const user = userEvent.setup()
      installStatus = { ...installStatus, phase: 'failed', error }
      render(<TestForm />)
      const install = await screen.findByRole('button', {
        name: downloadText('action'),
      })
      await waitFor(() => expect(install).toBeEnabled())
      // Restoring the last failure on mount must not emit a new notification.
      expect(notifications().queryByText(downloadText('failed'))).toBeNull()
      await user.click(install)
      await user.click(
        screen.getByRole('button', { name: downloadText('verifyInstall') })
      )
      await act(async () => {
        installStatus = { ...installStatus, phase: 'failed', error }
        installCompletion.resolve(installStatus)
      })
      expect(
        await notifications().findByText(downloadText('failed'))
      ).toBeVisible()
      expect(notifications().getByText(i18n.t(message))).toBeVisible()
      expect(
        notifications().getByRole('link', {
          name: downloadText('manualDownload'),
        })
      ).toHaveAttribute('href', EXTERNAL_URLS.github.ytdlpReleases)
      expect(
        within(screen.getByTestId('ytdlp-tools-section')).queryByText(
          downloadText('failed')
        )
      ).toBeNull()
    }
  )

  it('offers a manual download instead of invoking installation on an unsupported platform', async () => {
    installStatus = { ...installStatus, supported: false }
    render(<TestForm />)
    expect(
      await screen.findByRole('link', { name: downloadText('manualDownload') })
    ).toHaveAttribute('href', EXTERNAL_URLS.github.ytdlpReleases)
    expect(
      screen.queryByRole('button', { name: downloadText('action') })
    ).toBeNull()
  })
})
