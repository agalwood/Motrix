import { invalidateTaskList } from '@renderer/hooks/use-task-list'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { version as uuidVersion } from 'uuid'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { i18n } from '@renderer/lib/i18n'
import { readTorrentFile } from '@renderer/lib/parse-torrent-file'
import type { PlatformServices } from '@renderer/platform/services'
import { PlatformServicesProvider } from '@renderer/platform/services'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import { holdExitAnimation } from '@test-utils/hold-exit-animation'
import { AddTaskForm } from './add-task-form'

const { recordRecentMock, invokeMock } = vi.hoisted(() => ({
  recordRecentMock: vi.fn().mockResolvedValue(undefined),
  invokeMock: vi.fn().mockResolvedValue({ gid: 'test-gid' }),
}))
vi.mock('@renderer/hooks/use-task-list', () => ({
  invalidateTaskList: vi.fn(),
}))
vi.mock('@renderer/lib/directory-preferences', () => ({
  recordRecentDirectory: (...args: unknown[]) => recordRecentMock(...args),
}))
vi.mock('@renderer/components/desktop-kit/directory-history-menu', () => ({
  DirectoryHistoryMenu: ({
    onSelect,
  }: {
    onSelect: (path: string) => void
  }) => (
    <button type="button" onClick={() => onSelect('/later')}>
      History
    </button>
  ),
}))

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: invokeMock,
    on: vi.fn(),
    off: vi.fn(),
  },
}))

vi.mock('@renderer/lib/parse-torrent-file', () => ({
  readTorrentFile: vi.fn(),
}))

const mockServices: PlatformServices = {
  kind: 'electron',
  pickSaveDir: vi.fn().mockResolvedValue('/picked'),
  closeHost: vi.fn(),
  readClipboard: vi.fn().mockResolvedValue(''),
  openExternal: vi.fn(),
  notify: vi.fn(),
}

function renderForm(props = {}, services: PlatformServices = mockServices) {
  return render(
    <PlatformServicesProvider services={services}>
      <AddTaskForm
        onCancel={vi.fn()}
        onSubmitSuccess={vi.fn()}
        defaultValues={{ tab: 'links', urls: '', saveDir: '/d' }}
        subscribeEvents={false}
        {...props}
      />
    </PlatformServicesProvider>
  )
}

describe('AddTaskForm', () => {
  describe('per-task video page extraction', () => {
    const firstPage = 'https://first.example/watch'
    const nextPage = 'https://next.example/watch'
    const option = { name: 'Parse as video' }

    function loadMediaSettings(enabled: boolean) {
      invokeMock.mockImplementation(async (channel) =>
        channel === Queries.GetSettings
          ? {
              media: { ytdlpEnabled: enabled },
              app: { autofillClipboardLinks: false },
            }
          : { gid: 'test-gid' }
      )
    }

    it.each(['electron', 'web'] as const)(
      'previews and selects plugin quality without yt-dlp on %s',
      async (kind) => {
        const page = 'https://video.example/episode-202.html'
        invokeMock.mockImplementation(async (command, input) => {
          if (command === Queries.GetSettings)
            return {
              app: { autofillClipboardLinks: false },
              media: { ytdlpEnabled: false, selectBeforeDownload: true },
            }
          if (command === Queries.GetYtdlpDetection)
            return { enabled: false, available: false }
          if (command === Commands.MediaPreview) {
            if (input.action === 'supports')
              return input.urls.includes(page) ? [page] : []
            if (input.action === 'inspect')
              return {
                title: 'Episode 202',
                heights: [1080, 2160],
                defaultHeight: 1080,
                subtitles: [],
              }
          }
          if (command === Commands.MediaSelection) return []
          return null
        })
        renderForm({}, { ...mockServices, kind })
        fireEvent.change(screen.getByRole('textbox', { name: 'URLs' }), {
          target: { value: page },
        })
        await screen.findByText('Episode 202', {}, { timeout: 3000 })
        expect(screen.queryByText(/Install yt-dlp|Enable yt-dlp/)).toBeNull()
        expect(invokeMock).not.toHaveBeenCalledWith(Queries.GetYtdlpDetection)
        expect(
          invokeMock.mock.calls.some(
            ([command]) =>
              command === Commands.CreateTask ||
              command === Commands.MediaSelection
          )
        ).toBe(false)
        await userEvent.click(screen.getByRole('combobox', { name: 'Quality' }))
        await userEvent.click(
          await screen.findByRole('option', { name: '2160p' })
        )
        await userEvent.click(screen.getByRole('button', { name: 'Download' }))
        await waitFor(() =>
          expect(invokeMock).toHaveBeenCalledWith(
            Commands.MediaSelection,
            expect.objectContaining({ action: 'prepare' })
          )
        )
        const submitted = invokeMock.mock.calls.find(
          ([command, input]) =>
            command === Commands.MediaSelection && input.action === 'prepare'
        )?.[1]
        expect(submitted.requests).toHaveLength(1)
        expect(submitted.requests[0]).toMatchObject({
          uris: [page],
          parseAsVideo: true,
        })
        expect(
          submitted.options[submitted.requests[0].requestId].choice
        ).toEqual({
          height: 2160,
          subtitles: [],
        })
        expect(
          invokeMock.mock.calls.some(
            ([command]) => command === Commands.CreateTask
          )
        ).toBe(false)
      }
    )

    it.each(['checking', 'disabled'] as const)(
      'previews a plugin in a mixed draft while yt-dlp is %s',
      async (status) => {
        const pluginPage = 'https://video.example/episode-203.html'
        const extractorPage = 'https://youtu.be/extractor'
        const detection = Promise.withResolvers<unknown>()
        const inspect = vi.fn(async (url: string) => ({
          title:
            url === pluginPage
              ? 'Independent plugin preview'
              : 'Unexpected extractor preview',
          heights: [1080],
          defaultHeight: 1080,
          subtitles: [],
        }))
        invokeMock.mockImplementation(async (command, input) => {
          if (command === Queries.GetSettings)
            return {
              app: { autofillClipboardLinks: false },
              media: { ytdlpEnabled: status === 'checking' },
            }
          if (command === Queries.GetYtdlpDetection)
            return status === 'checking'
              ? detection.promise
              : { enabled: false, available: true }
          if (command === Commands.MediaPreview) {
            if (input.action === 'supports')
              return input.urls.includes(pluginPage) ? [pluginPage] : []
            if (input.action === 'inspect') return inspect(input.url)
          }
          return null
        })
        renderForm()
        fireEvent.change(screen.getByRole('textbox', { name: 'URLs' }), {
          target: { value: `${extractorPage}\n${pluginPage}` },
        })
        expect(
          await screen.findByText(
            'Independent plugin preview',
            {},
            { timeout: 3000 }
          )
        ).toBeVisible()
        expect(inspect).toHaveBeenCalledExactlyOnceWith(pluginPage)
        expect(screen.queryByText(/Install yt-dlp|Enable yt-dlp/)).toBeNull()
        if (status === 'checking') {
          await act(async () =>
            detection.resolve({ enabled: false, available: true })
          )
          expect(screen.getByText('Independent plugin preview')).toBeVisible()
          expect(inspect).toHaveBeenCalledExactlyOnceWith(pluginPage)
        }
      }
    )

    it('forwards the named plugin source and enables download without a default source', async () => {
      const page = 'https://video.example/episode-202.html'
      invokeMock.mockImplementation(async (command, input) => {
        if (command === Queries.GetSettings)
          return {
            app: { autofillClipboardLinks: false },
            media: { ytdlpEnabled: false, selectBeforeDownload: true },
          }
        if (command === Commands.MediaPreview) {
          if (input.action === 'supports') return [page]
          if (input.action === 'inspect')
            return {
              title: 'Named source episode',
              heights: [1080],
              defaultHeight: null,
              defaultAvailable: false,
              sources: [
                { id: 'v1', label: 'Vietsub 1080p V1', height: 1080 },
                { id: 'v2', label: 'Vietsub 1080p V2', height: 1080 },
              ],
              subtitles: [],
            }
        }
        if (command === Commands.MediaSelection) return []
        return null
      })
      renderForm({ defaultValues: { tab: 'links', urls: page, saveDir: '/d' } })
      await screen.findByText('Named source episode', {}, { timeout: 3000 })
      expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled()
      await userEvent.click(screen.getByRole('combobox', { name: 'Quality' }))
      await userEvent.click(
        await screen.findByRole('option', { name: 'Vietsub 1080p V2' })
      )
      expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled()
      await userEvent.click(screen.getByRole('button', { name: 'Download' }))
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          Commands.MediaSelection,
          expect.objectContaining({ action: 'prepare' })
        )
      )
      const submitted = invokeMock.mock.calls.find(
        ([command, input]) =>
          command === Commands.MediaSelection && input.action === 'prepare'
      )?.[1]
      expect(submitted.options[submitted.requests[0].requestId].choice).toEqual(
        {
          height: null,
          subtitles: [],
          sourceId: 'v2',
        }
      )
    })

    it('preserves video intent when a plugin becomes unavailable after preview', async () => {
      const page = 'https://video.example/episode-202.html'
      let supported = true
      invokeMock.mockImplementation(async (command, input) => {
        if (command === Queries.GetSettings)
          return {
            app: { autofillClipboardLinks: false },
            media: { ytdlpEnabled: false },
          }
        if (command === Commands.MediaPreview) {
          if (input.action === 'supports') return supported ? [page] : []
          if (input.action === 'inspect')
            return {
              title: 'Plugin episode',
              heights: [1080],
              defaultHeight: 1080,
              subtitles: [],
            }
        }
        if (command === Commands.CreateTask)
          throw new Error('The video resolver is unavailable')
        return null
      })
      renderForm({ defaultValues: { tab: 'links', urls: page, saveDir: '/d' } })
      await screen.findByText('Plugin episode', {}, { timeout: 3000 })
      supported = false
      const { transport } = await import('@renderer/lib/transport')
      const changed = vi
        .mocked(transport.on)
        .mock.calls.find(
          ([channel]) => channel === Events.PluginStatusChanged
        )?.[1]
      await act(async () => changed?.({}))
      await waitFor(() =>
        expect(screen.queryByText('Plugin episode')).toBeNull()
      )
      await userEvent.click(screen.getByRole('button', { name: 'Download' }))
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          Commands.CreateTask,
          expect.objectContaining({ uris: [page], parseAsVideo: true })
        )
      )
    })

    it('ignores plugin support discovered for a previous URL', async () => {
      const oldPage = 'https://video.example/episode-old.html'
      const currentPage = 'https://video.example/episode-current.html'
      let finishOld!: (value: unknown) => void
      const oldSupport = new Promise((resolve) => {
        finishOld = resolve
      })
      invokeMock.mockImplementation(async (command, input) => {
        if (command === Queries.GetSettings)
          return {
            app: { autofillClipboardLinks: false },
            media: { ytdlpEnabled: false },
          }
        if (command === Commands.MediaPreview) {
          if (input.action === 'supports')
            return input.urls.includes(oldPage) ? oldSupport : [currentPage]
          if (input.action === 'inspect')
            return {
              title: 'Current plugin episode',
              heights: [1080],
              defaultHeight: 1080,
              subtitles: [],
            }
        }
        return null
      })
      renderForm()
      const field = screen.getByRole('textbox', { name: 'URLs' })
      fireEvent.change(field, { target: { value: oldPage } })
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          Commands.MediaPreview,
          expect.objectContaining({ action: 'supports', urls: [oldPage] })
        )
      )
      fireEvent.change(field, { target: { value: currentPage } })
      await screen.findByText('Current plugin episode', {}, { timeout: 3000 })
      await act(async () => finishOld([oldPage]))
      expect(screen.getByText('Current plugin episode')).toBeVisible()
      expect(
        invokeMock.mock.calls.some(
          ([command, input]) =>
            command === Commands.MediaPreview &&
            input.action === 'inspect' &&
            input.url === oldPage
        )
      ).toBe(false)
    })

    it.each([
      ['electron', false, true, 'enableTool'],
      ['electron', false, false, 'installTool'],
      ['web', true, false, 'installServerTool'],
    ] as const)(
      'offers tool setup inline for a video URL on %s',
      async (kind, enabled, available, message) => {
        const detection = Promise.withResolvers<{
          enabled: boolean
          available: boolean
        }>()
        invokeMock.mockImplementation(async (channel) =>
          channel === Queries.GetYtdlpDetection
            ? detection.promise
            : {
                app: { autofillClipboardLinks: false },
                media: { ytdlpEnabled: enabled },
              }
        )
        const onOpenMediaSettings = vi.fn()
        renderForm({ onOpenMediaSettings }, { ...mockServices, kind })
        expect(screen.queryByRole('tab', { name: 'Video' })).toBeNull()
        expect(invokeMock).not.toHaveBeenCalledWith(Queries.GetYtdlpDetection)
        fireEvent.change(screen.getByRole('textbox', { name: 'URLs' }), {
          target: { value: 'https://youtu.be/test' },
        })
        await waitFor(() =>
          expect(invokeMock).toHaveBeenCalledWith(Queries.GetYtdlpDetection)
        )
        const preview = { name: i18n.t('mediaPicker.choose') }
        expect(screen.queryByRole('region', preview)).toBeNull()
        await act(async () => detection.resolve({ enabled, available }))
        expect(
          await screen.findByText(i18n.t(`mediaPicker.${message}`))
        ).toBeVisible()
        expect(screen.queryByRole('region', preview)).toBeNull()
        expect(
          invokeMock.mock.calls.some(
            ([cmd, input]) =>
              cmd === Commands.MediaPreview && input?.action === 'inspect'
          )
        ).toBe(false)
        await userEvent.click(
          screen.getByRole('button', {
            name: i18n.t('mediaPicker.openSettings'),
          })
        )
        expect(onOpenMediaSettings).toHaveBeenCalledOnce()
        expect(
          invokeMock.mock.calls.some(([cmd]) => cmd === Commands.MediaSelection)
        ).toBe(false)
      }
    )

    it('waits for a fresh tool check when another video is pasted after clearing the input', async () => {
      const recheck = Promise.withResolvers<{
        enabled: boolean
        available: boolean
      }>()
      const inspect = Promise.withResolvers<unknown>()
      const detect = vi
        .fn()
        .mockResolvedValueOnce({ enabled: true, available: true })
        .mockReturnValue(recheck.promise)
      invokeMock.mockImplementation(async (command, input) => {
        if (command === Queries.GetYtdlpDetection) return detect()
        if (command === Commands.MediaPreview && input.action === 'inspect')
          return inspect.promise
        if (command === Queries.GetSettings)
          return {
            app: { autofillClipboardLinks: false },
            media: { ytdlpEnabled: true },
          }
        return null
      })
      renderForm()
      const urls = screen.getByRole('textbox', { name: 'URLs' })
      const preview = { name: i18n.t('mediaPicker.choose') }
      fireEvent.change(urls, { target: { value: 'https://youtu.be/first' } })
      expect(await screen.findByRole('region', preview)).toBeVisible()
      await act(async () =>
        inspect.resolve({
          title: 'First video',
          heights: [],
          defaultHeight: null,
          subtitles: [],
        })
      )
      expect(await screen.findByText('First video')).toBeVisible()
      fireEvent.change(urls, { target: { value: '' } })
      fireEvent.change(urls, { target: { value: 'https://youtu.be/second' } })
      await waitFor(() => expect(detect).toHaveBeenCalledTimes(2))
      expect(screen.queryByRole('region', preview)).toBeNull()
      await act(async () =>
        recheck.resolve({ enabled: true, available: false })
      )
      expect(
        await screen.findByText(i18n.t('mediaPicker.installTool'))
      ).toBeVisible()
      expect(screen.queryByRole('region', preview)).toBeNull()
    })

    it('cancels the old preview and creates only video waiters when deferring a mixed draft', async () => {
      let finishOld!: (value: unknown) => void
      const inspect = vi.fn(async (url: string) => {
        if (url === 'https://youtu.be/old')
          return new Promise((resolve) => {
            finishOld = resolve
          })
        return {
          title: 'Current video',
          duration: 19,
          heights: [360],
          defaultHeight: 360,
          subtitles: [],
        }
      })
      invokeMock.mockImplementation(async (command, input) => {
        if (command === Queries.GetYtdlpDetection)
          return { enabled: true, available: true }
        if (command === Queries.GetSettings)
          return {
            app: { autofillClipboardLinks: false },
            media: { ytdlpEnabled: true, selectBeforeDownload: true },
          }
        if (command === Commands.MediaPreview && input.action === 'inspect')
          return inspect(input.url)
        if (command === Commands.MediaSelection) return []
        return null
      })
      renderForm()
      const field = screen.getByRole('textbox', { name: 'URLs' })
      fireEvent.change(field, { target: { value: 'https://youtu.be/old' } })
      await waitFor(
        () => expect(inspect).toHaveBeenCalledWith('https://youtu.be/old'),
        { timeout: 3000 }
      )
      const old = invokeMock.mock.calls.find(
        ([cmd, input]) =>
          cmd === Commands.MediaPreview && input.action === 'inspect'
      )?.[1]
      fireEvent.change(field, {
        target: {
          value: 'https://youtu.be/current\nhttps://example.org/file.zip',
        },
      })
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(Commands.MediaPreview, {
          action: 'cancel',
          id: old.id,
        })
      )
      await act(async () =>
        finishOld({
          title: 'Obsolete video',
          heights: [],
          subtitles: [],
          defaultHeight: null,
        })
      )
      await screen.findByText('Current video', {}, { timeout: 3000 })
      expect(screen.queryByText('Obsolete video')).toBeNull()
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) =>
            cmd === Commands.CreateTask || cmd === Commands.MediaSelection
        )
      ).toBe(false)
      await userEvent.click(
        screen.getByRole('button', { name: 'Choose later' })
      )
      await waitFor(() =>
        expect(field).toHaveValue('https://example.org/file.zip')
      )
      const submitted = invokeMock.mock.calls.find(
        ([cmd]) => cmd === Commands.MediaSelection
      )?.[1]
      expect(submitted.requests).toHaveLength(1)
      expect(submitted.options[submitted.requests[0].requestId].mode).toBe(
        'later'
      )
      expect(
        invokeMock.mock.calls.some(([cmd]) => cmd === Commands.CreateTask)
      ).toBe(false)
    })

    it('submits explicit extraction only after selecting the unchecked option', async () => {
      loadMediaSettings(true)
      renderForm({
        defaultValues: { tab: 'links', urls: firstPage, saveDir: '/d' },
      })
      const checkbox = await screen.findByRole('checkbox', option)
      expect(checkbox).not.toBeChecked()
      await userEvent.click(checkbox)
      await userEvent.click(screen.getByRole('button', { name: 'Download' }))
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          Commands.CreateTask,
          expect.objectContaining({ uris: [firstPage], parseAsVideo: true })
        )
      )
    })

    it('clears consent on URL changes, keeps it scoped to each page, and resets the next draft', async () => {
      loadMediaSettings(true)
      const { transport } = await import('@renderer/lib/transport')
      renderForm({
        subscribeEvents: true,
        defaultValues: { tab: 'links', urls: firstPage, saveDir: '/d' },
      })
      const urls = screen.getByRole('textbox')
      const change = (value: string) =>
        fireEvent.change(urls, { target: { value } })
      await userEvent.click(await screen.findByRole('checkbox', option))
      change(nextPage)
      expect(screen.getByRole('checkbox', option)).not.toBeChecked()
      change(firstPage)
      expect(screen.getByRole('checkbox', option)).not.toBeChecked()

      for (const input of [
        'https://example.com/file.zip',
        'https://www.youtube.com/watch?v=clip',
      ]) {
        await userEvent.click(screen.getByRole('checkbox', option))
        change(input)
        expect(screen.queryByRole('checkbox', option)).not.toBeInTheDocument()
        change(firstPage)
        expect(screen.getByRole('checkbox', option)).not.toBeChecked()
      }

      await userEvent.click(screen.getByRole('checkbox', option))
      const open = vi
        .mocked(transport.on)
        .mock.calls.find(([channel]) => channel === Events.SetAddTaskMode)?.[1]
      expect(open).toBeDefined()
      await act(async () =>
        open?.({ tab: 'links', urls: firstPage, saveDir: '/d' })
      )
      expect(await screen.findByRole('checkbox', option)).not.toBeChecked()
      await userEvent.click(screen.getByRole('button', { name: 'Download' }))
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          Commands.CreateTask,
          expect.objectContaining({ uris: [firstPage] })
        )
      )
      expect(
        invokeMock.mock.calls.find(
          ([channel]) => channel === Commands.CreateTask
        )?.[1]
      ).not.toHaveProperty('parseAsVideo')
    })

    it.each([
      { kind: 'electron', enabled: false },
      { kind: 'web', enabled: true },
    ] as const)(
      'keeps an unknown page an ordinary HTTP task on $kind when enabled=$enabled',
      async ({ kind, enabled }) => {
        loadMediaSettings(enabled)
        renderForm(
          { defaultValues: { tab: 'links', urls: firstPage, saveDir: '/d' } },
          { ...mockServices, kind }
        )
        await waitFor(() =>
          expect(invokeMock).toHaveBeenCalledWith(Queries.GetSettings)
        )
        if (enabled)
          expect(await screen.findByRole('checkbox', option)).not.toBeChecked()
        else
          expect(screen.queryByRole('checkbox', option)).not.toBeInTheDocument()
        await userEvent.click(screen.getByRole('button', { name: 'Download' }))
        await waitFor(() =>
          expect(invokeMock).toHaveBeenCalledWith(
            Commands.CreateTask,
            expect.objectContaining({ uris: [firstPage] })
          )
        )
        expect(
          invokeMock.mock.calls.find(
            ([channel]) => channel === Commands.CreateTask
          )?.[1]
        ).not.toHaveProperty('parseAsVideo')
      }
    )
  })

  it('explains an unnamed header and allows removing it before submission', async () => {
    renderForm({
      defaultValues: {
        tab: 'links',
        urls: 'https://example.com/archive.zip',
        saveDir: '/new/downloads',
      },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add header' }))
    await userEvent.type(screen.getByLabelText('Header value'), 'fresh-value')
    await userEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(
      await screen.findByText('Add a name for each header with a value.')
    ).toBeVisible()
    expect(screen.getByLabelText('Header name')).toHaveAccessibleDescription(
      'Add a name for each header with a value.'
    )
    expect(
      invokeMock.mock.calls.filter(
        ([channel]) => channel === Commands.CreateTask
      )
    ).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Remove header' }))
    await userEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        Commands.CreateTask,
        expect.objectContaining({ headers: [] })
      )
    )
  })

  it('reuses the unfinished row and omits it from a download', async () => {
    renderForm({
      defaultValues: {
        tab: 'links',
        urls: 'https://example.com/a',
        saveDir: '/d',
      },
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Advanced' }))
    const add = screen.getByRole('button', { name: 'Add header' })
    await user.click(add)
    await user.click(add)
    const name = screen.getByLabelText('Header name')
    expect(name).toHaveFocus()
    await user.type(name, ' ')
    await user.tab()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        Commands.CreateTask,
        expect.objectContaining({ headers: [] })
      )
    )
  })

  it('reveals incomplete headers on submit and shares one accessible hint until corrected', async () => {
    const user = userEvent.setup()
    renderForm({
      defaultValues: {
        tab: 'links',
        urls: 'https://example.com/a',
        saveDir: '/d',
        extraHeaders: [
          { name: '', value: 'one' },
          { name: ' ', value: 'two' },
        ],
      },
    })
    await user.click(screen.getByRole('button', { name: 'Download' }))
    const hint = await screen.findByRole('alert')
    const [first, second] = screen.getAllByLabelText('Header name')
    for (const name of [first, second]) {
      expect(name).toHaveAttribute('aria-invalid', 'true')
      expect(name).toHaveAccessibleDescription(hint.textContent ?? '')
    }
    await waitFor(() => expect(first).toHaveFocus())
    await user.type(first, 'Accept')
    expect(second).toHaveAttribute('aria-invalid', 'true')
    await user.clear(screen.getAllByLabelText('Header value')[1])
    await user.tab()
    await waitFor(() =>
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    )
    await user.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        Commands.CreateTask,
        expect.objectContaining({ headers: [{ name: 'Accept', value: 'one' }] })
      )
    )
  })

  it('keeps migration guidance visible while editing and submits only newly entered request settings', async () => {
    renderForm({
      defaultValues: {
        tab: 'links',
        urls: 'https://example.com/archive.zip',
        saveDir: '/new/downloads',
        legacyRequestOptions: ['header', 'all-proxy'],
      },
    })
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(
      screen.getByText('Saved request settings: header, all-proxy')
    ).toBeVisible()
    expect(screen.getByLabelText('Cookie')).toHaveValue('')
    expect(
      invokeMock.mock.calls.filter(
        ([channel]) => channel === Commands.CreateTask
      )
    ).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Add header' }))
    await userEvent.type(screen.getByLabelText('Header name'), 'X-Download-Key')
    await userEvent.type(screen.getByLabelText('Header value'), 'fresh-value')
    await userEvent.type(screen.getByLabelText('Cookie'), 'session=fresh')
    await userEvent.type(
      screen.getByLabelText('Proxy'),
      'http://localhost:8080'
    )
    await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(
      screen.getByText('The old request settings were not copied.', {
        exact: false,
      })
    ).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        Commands.CreateTask,
        expect.objectContaining({
          headers: [
            { name: 'X-Download-Key', value: 'fresh-value' },
            { name: 'Cookie', value: 'session=fresh' },
          ],
          proxy: 'http://localhost:8080',
        })
      )
    )
    const request = invokeMock.mock.calls.find(
      ([channel]) => channel === Commands.CreateTask
    )?.[1]
    expect(request).not.toHaveProperty('legacyRequestOptions')
  })

  it('hydrates a migration reminder without names and removes it for the next ordinary draft', async () => {
    const { transport } = await import('@renderer/lib/transport')
    renderForm({ subscribeEvents: true })
    const setModeListener = vi
      .mocked(transport.on)
      .mock.calls.find(([channel]) => channel === Events.SetAddTaskMode)?.[1]
    await act(async () => {
      setModeListener?.({
        tab: 'links',
        urls: 'https://example.com/archive.zip',
        saveDir: '/new/downloads',
        legacyRequestOptions: [],
      })
    })
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(
      screen.getByText('The old request settings were not copied.', {
        exact: false,
      })
    ).toBeVisible()
    await act(async () => {
      setModeListener?.({
        tab: 'links',
        urls: 'https://example.com/ordinary.zip',
      })
    })
    expect(
      screen.queryByText('The old request settings were not copied.', {
        exact: false,
      })
    ).not.toBeInTheDocument()
  })

  it('submits only valid lines and retains rejected input', async () => {
    const onSubmitSuccess = vi.fn()
    renderForm({
      onSubmitSuccess,
      defaultValues: {
        tab: 'links',
        urls: 'https://a/file\nsftp://a/file',
        saveDir: '/d',
      },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() =>
      expect(screen.getByRole('textbox')).toHaveValue('sftp://a/file')
    )
    expect(
      invokeMock.mock.calls.filter(
        ([channel]) => channel === 'command:createTask'
      )
    ).toHaveLength(1)
    expect(onSubmitSuccess).not.toHaveBeenCalled()
  })

  it('retries only unfinished rows with the same request ID after a lost response', async () => {
    let retry = false
    invokeMock.mockImplementation(async (channel, request) => {
      if (channel !== 'command:createTask') return {}
      if (request.uris[0] === 'https://a/second' && !retry)
        throw new TypeError('Failed to fetch')
      return {
        outcome: retry ? 'reused' : 'created',
        taskId: 'task',
        gid: 'gid',
      }
    })
    renderForm({
      defaultValues: {
        tab: 'links',
        urls: 'https://a/first\nhttps://a/second',
        saveDir: '/d',
      },
    })
    await userEvent.click(screen.getByRole('button', { name: /download/i }))
    await waitFor(() =>
      expect(screen.getByRole('textbox')).toHaveValue('https://a/second')
    )
    retry = true
    await userEvent.click(screen.getByRole('button', { name: /download/i }))
    const submitted = invokeMock.mock.calls
      .filter(([channel]) => channel === 'command:createTask')
      .map(([, request]) => request)
    expect(submitted).toHaveLength(3)
    for (const request of submitted)
      expect(uuidVersion(request.requestId)).toBe(7)
    expect(submitted[0].requestId).not.toBe(submitted[1].requestId)
    expect(submitted[1].requestId).toBe(submitted[2].requestId)
    expect(submitted[2].uris).toEqual(['https://a/second'])
  })
  it('autofills bare hashes from the clipboard as magnet links', async () => {
    const hash = 'a03e3f9a05341aa336e9d9d3f06b33cddafe0bdc'
    vi.mocked(mockServices.readClipboard).mockResolvedValueOnce(
      `${hash}\nhttps://a/b`
    )
    renderForm()
    await waitFor(() =>
      expect(screen.getByRole('textbox')).toHaveValue(
        `magnet:?xt=urn:btih:${hash}\nhttps://a/b`
      )
    )
  })

  it('applies the download-all choice to just the magnet lines in this submission', async () => {
    const user = userEvent.setup()
    const hash = 'a'.repeat(40)
    invokeMock.mockImplementation(async (channel) =>
      channel === Queries.GetSettings
        ? { app: { magnetFileSelection: true } }
        : { gid: 'test-gid' }
    )
    renderForm({
      defaultValues: {
        tab: 'links',
        urls: `${hash}\nhttps://example.com/file`,
        saveDir: '/d',
      },
    })
    const choice = await screen.findByRole('checkbox', {
      name: /all files from magnet links/i,
    })
    expect(choice).not.toBeChecked()
    await user.click(choice)
    await user.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() => {
      const requests = invokeMock.mock.calls
        .filter(([channel]) => channel === Commands.CreateTask)
        .map(([, payload]) => payload)
      expect(requests).toEqual([
        expect.objectContaining({
          payload: {
            kind: 'magnet',
            uri: `magnet:?xt=urn:btih:${hash}`,
            skipFileSelection: true,
          },
        }),
        expect.objectContaining({
          type: 'http',
          uris: ['https://example.com/file'],
        }),
      ])
    })
  })

  it('submits a typed hash as a BT task even without a blur or paste event', async () => {
    const user = userEvent.setup()
    const hash = 'a03e3f9a05341aa336e9d9d3f06b33cddafe0bdc'
    const onSubmitSuccess = vi.fn()
    renderForm({ onSubmitSuccess })
    const textbox = screen.getByRole('textbox')
    await user.type(textbox, hash)
    fireEvent.click(screen.getByRole('button', { name: /download/i }))
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.map(([, payload]) => payload)
      ).toContainEqual(
        expect.objectContaining({
          type: 'bt',
          payload: { kind: 'magnet', uri: `magnet:?xt=urn:btih:${hash}` },
        })
      )
    )
    expect(onSubmitSuccess).toHaveBeenCalledWith('test-gid')
  })

  afterEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem('motrix.pending-create-inputs.v1')
    invokeMock.mockResolvedValue({ gid: 'test-gid' })
  })

  it('recovers the request ID after closing and reopening an unconfirmed submission', async () => {
    let retry = false
    invokeMock.mockImplementation(async (channel) => {
      if (channel !== 'command:createTask') return {}
      if (!retry) throw new TypeError('Failed to fetch')
      return { outcome: 'reused', taskId: 'task', gid: 'gid' }
    })
    const props = {
      defaultValues: {
        tab: 'links',
        urls: 'https://a/uncertain',
        saveDir: '/d',
      },
    }
    const first = renderForm(props)
    await userEvent.click(screen.getByRole('button', { name: /download/i }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The result is unconfirmed'
      )
    )
    const requestId = invokeMock.mock.calls.find(
      ([channel]) => channel === 'command:createTask'
    )?.[1].requestId
    first.unmount()
    retry = true
    renderForm(props)
    await userEvent.click(screen.getByRole('button', { name: /download/i }))
    const submissions = invokeMock.mock.calls.filter(
      ([channel]) => channel === 'command:createTask'
    )
    expect(submissions).toHaveLength(2)
    expect(submissions[1][1].requestId).toBe(requestId)
    expect(localStorage.getItem('motrix.pending-create-inputs.v1')).toBeNull()
  })

  it('renders links tab by default', () => {
    renderForm()
    expect(screen.getByRole('textbox')).toBeInTheDocument()
  })

  it('measures natural content separately from the scroll viewport', () => {
    const { container } = renderForm()
    const content = container.querySelector('[data-adaptive-content]')

    expect(content).toBeInTheDocument()
    expect(content).not.toHaveClass('overflow-y-auto')
    expect(content?.parentElement).toHaveAttribute(
      'data-slot',
      'scroll-area-viewport'
    )
    expect(content?.parentElement).toHaveAttribute('tabindex', '-1')
  })

  it('disables submit when urls are empty', () => {
    renderForm()
    const submit = screen.getByRole('button', { name: /download/i })
    expect(submit).toBeDisabled()
  })

  it.each(['', '  \n  '])(
    'keeps blank input idle on blur, shortcut submission and clearing (%j)',
    async (blank) => {
      const user = userEvent.setup()
      renderForm()
      const textbox = screen.getByRole('textbox', { name: 'URLs' })
      expect(screen.queryByText('URLs')).not.toBeInTheDocument()
      await user.click(textbox)
      fireEvent.change(textbox, { target: { value: blank } })
      await user.tab()
      fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
      await waitFor(() => {
        expect(textbox).toHaveAttribute('aria-invalid', 'false')
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })

      await user.type(textbox, 'htps://example.com')
      await user.tab()
      expect(textbox).toHaveAttribute('aria-invalid', 'true')
      await user.clear(textbox)
      await user.tab()
      await waitFor(() => {
        expect(textbox).toHaveAttribute('aria-invalid', 'false')
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled()
      expect(
        invokeMock.mock.calls.filter(
          ([channel]) => channel === 'command:createTask'
        )
      ).toHaveLength(0)
    }
  )

  it('disables submit when saveDir is empty even if urls are filled', async () => {
    const user = userEvent.setup()
    renderForm({ defaultValues: { tab: 'links', urls: '', saveDir: '' } })

    await user.type(screen.getByRole('textbox'), 'https://a/b')
    const submit = screen.getByRole('button', { name: /download/i })
    expect(submit).toBeDisabled()
  })

  it('cancel button calls onCancel', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    renderForm({ onCancel })
    await user.click(screen.getByRole('button', { name: /cancel/i }))
    expect(onCancel).toHaveBeenCalled()
  })

  it('prefills empty urls from the clipboard when autofill is enabled', async () => {
    vi.mocked(mockServices.readClipboard).mockResolvedValue(
      'https://example.com/f.zip'
    )
    renderForm()
    await waitFor(() =>
      expect(screen.getByRole('textbox')).toHaveValue(
        'https://example.com/f.zip'
      )
    )
  })

  it('only reads the clipboard after a precreated window is shown', async () => {
    vi.mocked(mockServices.readClipboard).mockResolvedValue(
      'https://example.com/after-show.zip'
    )
    renderForm({ subscribeEvents: true })
    expect(mockServices.readClipboard).not.toHaveBeenCalled()

    const { transport } = await import('@renderer/lib/transport')
    const setModeListener = vi
      .mocked(transport.on)
      .mock.calls.find(([channel]) => channel === Events.SetAddTaskMode)?.[1]
    expect(setModeListener).toBeTypeOf('function')

    act(() => {
      setModeListener?.({ mode: 'links' })
    })

    await waitFor(() =>
      expect(screen.getByRole('textbox')).toHaveValue(
        'https://example.com/after-show.zip'
      )
    )
    expect(mockServices.readClipboard).toHaveBeenCalledOnce()
  })

  it('refreshes the default save directory when a precreated window is shown', async () => {
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === 'query:getSettings') {
        return {
          app: {
            autofillClipboardLinks: false,
            defaultSaveDir: '/downloads/new',
          },
        }
      }
      return { gid: 'test-gid' }
    })
    renderForm({
      subscribeEvents: true,
      defaultValues: {
        tab: 'links',
        urls: '',
        saveDir: '/downloads/old',
      },
    })
    expect(screen.getAllByTitle('/downloads/old').length).toBeGreaterThan(0)

    const setModeListener = vi
      .mocked(transport.on)
      .mock.calls.find(([channel]) => channel === Events.SetAddTaskMode)?.[1]
    act(() => {
      setModeListener?.({ mode: 'links' })
    })

    await waitFor(() =>
      expect(screen.getAllByTitle('/downloads/new').length).toBeGreaterThan(0)
    )
    expect(screen.queryAllByTitle('/downloads/old')).toHaveLength(0)
  })

  it('preserves a dirty per-task save directory when the mode is refreshed', async () => {
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === 'query:getSettings') {
        return {
          app: {
            autofillClipboardLinks: false,
            defaultSaveDir: '/downloads/default',
          },
        }
      }
      return { gid: 'test-gid' }
    })
    vi.mocked(mockServices.pickSaveDir).mockResolvedValueOnce(
      '/downloads/per-task'
    )
    renderForm({ subscribeEvents: true })

    await user.click(screen.getByRole('button', { name: /change directory/i }))
    await waitFor(() =>
      expect(
        screen.getAllByTitle('/downloads/per-task').length
      ).toBeGreaterThan(0)
    )

    const setModeListener = vi
      .mocked(transport.on)
      .mock.calls.find(([channel]) => channel === Events.SetAddTaskMode)?.[1]
    await act(async () => {
      setModeListener?.({ mode: 'links' })
      await Promise.resolve()
    })

    expect(transport.invoke).toHaveBeenCalledTimes(2)
    expect(screen.getAllByTitle('/downloads/per-task').length).toBeGreaterThan(
      0
    )
    expect(screen.queryAllByTitle('/downloads/default')).toHaveLength(0)
  })

  it('does not prefill when the setting is turned off', async () => {
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === 'query:getSettings') {
        return { app: { autofillClipboardLinks: false } }
      }
      return { gid: 'test-gid' }
    })
    vi.mocked(mockServices.readClipboard).mockResolvedValue(
      'https://example.com/f.zip'
    )
    renderForm()
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith('query:getSettings')
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(mockServices.readClipboard).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('does not overwrite urls that are already filled', async () => {
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) =>
      channel === 'query:getSettings'
        ? { app: { autofillClipboardLinks: true } }
        : { gid: 'test-gid' }
    )
    vi.mocked(mockServices.readClipboard).mockResolvedValue('https://clip/x')
    renderForm({
      defaultValues: { tab: 'links', urls: 'https://kept/1', saveDir: '/d' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(screen.getByRole('textbox')).toHaveValue('https://kept/1')
  })

  it('ignores clipboard content that is not a downloadable link', async () => {
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) =>
      channel === 'query:getSettings'
        ? { app: { autofillClipboardLinks: true } }
        : { gid: 'test-gid' }
    )
    vi.mocked(mockServices.readClipboard).mockResolvedValue(
      'hello world\nnot a url'
    )
    renderForm()
    await waitFor(() => expect(mockServices.readClipboard).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('stays quiet when the clipboard cannot be read', async () => {
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) =>
      channel === 'query:getSettings'
        ? { app: { autofillClipboardLinks: true } }
        : { gid: 'test-gid' }
    )
    vi.mocked(mockServices.readClipboard).mockRejectedValue(new Error('denied'))
    renderForm()
    await waitFor(() => expect(mockServices.readClipboard).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('submit flow calls transport and onSubmitSuccess', async () => {
    const onSubmitSuccess = vi.fn()
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    renderForm({ onSubmitSuccess })

    await user.type(screen.getByRole('textbox'), 'https://a/b')
    await user.click(screen.getByRole('button', { name: /download/i }))

    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(
        'command:createTask',
        expect.objectContaining({ type: 'http', uris: ['https://a/b'] })
      )
    )
    expect(onSubmitSuccess).toHaveBeenCalledWith('test-gid')
    expect(recordRecentMock).not.toHaveBeenCalled()
  })

  it.each([
    'https://a/file.zip',
    'magnet:?xt=urn:btih:a03e3f9a05341aa336e9d9d3f06b33cddafe0bdc',
  ])(
    'closes after host acceptance without another directory request for %s',
    async (url) => {
      const onSubmitSuccess = vi.fn()
      renderForm({
        onSubmitSuccess,
        defaultValues: { tab: 'links', urls: url, saveDir: '/d' },
      })

      await userEvent.click(screen.getByRole('button', { name: 'Download' }))
      await waitFor(() =>
        expect(onSubmitSuccess).toHaveBeenCalledWith('test-gid')
      )
      expect(recordRecentMock).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['electron', 'created'],
    ['electron', 'reused'],
    ['electron', 'rechecked'],
    ['web', 'created'],
    ['web', 'reused'],
    ['web', 'rechecked'],
  ] as const)(
    'submits the %s %s directory snapshot and leaves history to the host',
    async (kind, outcome) => {
      let accept!: (value: unknown) => void
      const { transport } = await import('@renderer/lib/transport')
      vi.mocked(transport.invoke).mockImplementation(async (channel) => {
        if (channel === 'query:getSettings') return { app: {} }
        if (channel === 'command:createTask')
          return new Promise((resolve) => {
            accept = resolve
          })
        return {}
      })
      const success = vi.fn()
      renderForm(
        {
          onSubmitSuccess: success,
          defaultValues: {
            tab: 'links',
            urls: 'https://a/1',
            saveDir: '/submitted ',
          },
        },
        { ...mockServices, kind }
      )
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'Download' }))
      await waitFor(() => expect(accept).toBeDefined())
      await user.click(screen.getByRole('button', { name: 'History' }))
      expect(recordRecentMock).not.toHaveBeenCalled()
      await act(async () =>
        accept({ outcome, gid: 'accepted', taskId: 'accepted' })
      )
      expect(success).toHaveBeenCalledWith('accepted')
      expect(transport.invoke).toHaveBeenCalledWith(
        'command:createTask',
        expect.objectContaining({ saveDir: '/submitted ' })
      )
      expect(recordRecentMock).not.toHaveBeenCalled()
    }
  )

  it.each(['electron', 'web'] as const)(
    'records %s picker confirmation but not history-only selection or parent cancellation',
    async (kind) => {
      const { transport } = await import('@renderer/lib/transport')
      vi.mocked(transport.invoke).mockResolvedValue({ app: {} })
      const onCancel = vi.fn()
      const pick = vi.fn().mockResolvedValue('/selected ')
      renderForm({ onCancel }, { ...mockServices, kind, pickSaveDir: pick })
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'History' }))
      expect(recordRecentMock).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Change directory' }))
      expect(pick).toHaveBeenCalledWith('/later')
      expect(recordRecentMock.mock.calls).toEqual([['/selected ']])
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(onCancel).toHaveBeenCalledOnce()
      expect(recordRecentMock.mock.calls).toEqual([['/selected ']])
    }
  )

  it('submits one createTask per link line', async () => {
    const onSubmitSuccess = vi.fn()
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    renderForm({ onSubmitSuccess })

    await user.type(
      screen.getByRole('textbox'),
      'https://a/1{Enter}https://b/2'
    )
    await user.click(screen.getByRole('button', { name: /download/i }))

    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(
        'command:createTask',
        expect.objectContaining({ type: 'http', uris: ['https://b/2'] })
      )
    )
    expect(transport.invoke).toHaveBeenCalledWith(
      'command:createTask',
      expect.objectContaining({ type: 'http', uris: ['https://a/1'] })
    )
    expect(onSubmitSuccess).toHaveBeenCalledWith('test-gid')
    expect(mockServices.notify).toHaveBeenCalledWith('info', 'task.add.created')
    expect(recordRecentMock).not.toHaveBeenCalled()
  })

  it.each(['created', 'conflict', 'failure'] as const)(
    'leaves local batch history to the host when its second item is %s',
    async (secondOutcome) => {
      const onSubmitSuccess = vi.fn()
      const user = userEvent.setup()
      const { transport } = await import('@renderer/lib/transport')
      vi.mocked(readTorrentFile).mockImplementation(async (file) => {
        const isAlpha = file.name.startsWith('alpha')
        return {
          name: file.name,
          base64: isAlpha ? 'YWxwaGE=' : 'YmV0YQ==',
          meta: {
            name: isAlpha ? 'alpha.bin' : 'beta.bin',
            infoHash: isAlpha ? 'a'.repeat(40) : 'b'.repeat(40),
            totalSize: 1,
            comment: '',
            isPrivate: false,
            files: [
              {
                index: 0,
                path: isAlpha ? 'alpha.bin' : 'beta.bin',
                size: 1,
                extension: 'bin',
              },
            ],
          },
        }
      })
      vi.mocked(transport.invoke).mockImplementation(
        async (channel, request) => {
          if (channel === 'query:getSettings') {
            return { app: { defaultSaveDir: '/d' } }
          }
          if (channel === 'command:createTask') {
            const base64 = (request as { payload?: { base64?: string } })
              .payload?.base64
            if (base64 === 'YmV0YQ==' && secondOutcome === 'failure')
              throw new Error('test rejection')
            if (base64 === 'YmV0YQ==' && secondOutcome === 'conflict')
              return { outcome: 'conflict' }
            return {
              outcome: 'created',
              gid: base64 === 'YWxwaGE=' ? 'alpha-gid' : 'beta-gid',
              taskId: base64 === 'YWxwaGE=' ? 'alpha-task' : 'beta-task',
            }
          }
          return {}
        }
      )
      const webServices = { ...mockServices, kind: 'web' as const }
      const { container } = renderForm(
        {
          onSubmitSuccess,
          defaultValues: { tab: 'torrent', saveDir: '/d' },
        },
        webServices
      )
      const input =
        container.querySelector<HTMLInputElement>('input[type="file"]')
      expect(input).toHaveAttribute('multiple')

      fireEvent.change(input as HTMLInputElement, {
        target: {
          files: [
            new File(['alpha'], 'alpha.torrent'),
            new File(['beta'], 'beta.torrent'),
          ],
        },
      })

      expect(await screen.findByText('Torrent 1 of 2')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Download All (2)' }))

      await waitFor(() =>
        expect(onSubmitSuccess).toHaveBeenCalledWith('alpha-task')
      )
      expect(transport.invoke).toHaveBeenCalledWith(
        'command:createTask',
        expect.objectContaining({
          payload: { kind: 'torrent-base64', base64: 'YWxwaGE=' },
        })
      )
      expect(transport.invoke).toHaveBeenCalledWith(
        'command:createTask',
        expect.objectContaining({
          payload: { kind: 'torrent-base64', base64: 'YmV0YQ==' },
        })
      )
      expect(transport.invoke).not.toHaveBeenCalledWith(
        'command:downloadAllTorrents'
      )
      expect(recordRecentMock).not.toHaveBeenCalled()
    }
  )

  it.each([2, 1, 0])(
    'closes App batch only if at least one torrent is accepted (%s)',
    async (succeeded) => {
      const onSubmitSuccess = vi.fn()
      const user = userEvent.setup()
      const { transport } = await import('@renderer/lib/transport')
      vi.mocked(transport.invoke).mockImplementation(async (channel) => {
        if (channel === 'query:getSettings') {
          return { app: { defaultSaveDir: '/default' } }
        }
        if (channel === 'command:downloadAllTorrents') {
          return {
            total: 2,
            succeeded,
            failed: 2 - succeeded,
            firstTaskId: succeeded > 0 ? 'first-task' : null,
          }
        }
        return {}
      })
      renderForm({
        subscribeEvents: true,
        onSubmitSuccess,
        defaultValues: {
          tab: 'torrent',
          source: 'file',
          base64: 'dG9ycmVudA==',
          torrentMeta: {
            name: 'current.bin',
            infoHash: 'a'.repeat(40),
            totalSize: 2,
            files: [
              { index: 0, path: 'skip.bin', size: 1, extension: '.bin' },
              { index: 1, path: 'keep.bin', size: 1, extension: '.bin' },
            ],
          },
          selectedFiles: [1],
          saveDir: '/custom',
          dlLimit: 2048,
          ulLimit: 1024,
          seedRatio: 1.5,
        },
      })

      const queueListener = vi
        .mocked(transport.on)
        .mock.calls.find(
          ([channel]) => channel === Events.TorrentQueueSizeChanged
        )?.[1]
      act(() => queueListener?.({ queueTotal: 2 }))
      await user.click(
        await screen.findByRole('button', { name: 'Download All (2)' })
      )

      await waitFor(() =>
        expect(transport.invoke).toHaveBeenCalledWith(
          'command:downloadAllTorrents',
          {
            selectedFiles: [1],
            saveDir: '/custom',
            dlLimit: 2048,
            ulLimit: 1024,
            seedRatio: 1.5,
          }
        )
      )
      if (succeeded > 0) {
        expect(onSubmitSuccess).toHaveBeenCalledWith('first-task')
        expect(recordRecentMock).not.toHaveBeenCalled()
      } else {
        expect(onSubmitSuccess).not.toHaveBeenCalled()
        expect(recordRecentMock).not.toHaveBeenCalled()
      }
    }
  )

  it('keeps a torrent creation timeout visible in the open dialog', async () => {
    const user = userEvent.setup()
    const onSubmitSuccess = vi.fn()
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === 'command:createTask')
        throw new Error('aria2.addTorrent timed out')
      return {}
    })
    renderForm({
      onSubmitSuccess,
      defaultValues: {
        tab: 'torrent',
        source: 'file',
        base64: 'dG9ycmVudA==',
        saveDir: '/custom',
        selectedFiles: [0],
        torrentMeta: {
          name: 'library',
          infoHash: 'a'.repeat(40),
          totalSize: 1,
          files: [
            { index: 0, path: 'library.bin', size: 1, extension: '.bin' },
          ],
        },
      },
    })
    await user.click(screen.getByRole('button', { name: /^download$|^add$/i }))
    expect(await screen.findByText(/aria2\.addTorrent timed out/)).toBeVisible()
    expect(onSubmitSuccess).not.toHaveBeenCalled()
  })

  it('closes an external queue when the shell reports no valid next torrent', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel) => {
      if (channel === 'query:getSettings') {
        return { app: { defaultSaveDir: '/default' } }
      }
      if (channel === 'command:nextTorrent') return { advanced: false }
      return {}
    })
    renderForm({
      subscribeEvents: true,
      onCancel,
      defaultValues: {
        tab: 'torrent',
        source: 'file',
        base64: 'dG9ycmVudA==',
        torrentMeta: {
          name: 'current.bin',
          infoHash: 'a'.repeat(40),
          totalSize: 1,
          files: [
            { index: 0, path: 'current.bin', size: 1, extension: '.bin' },
          ],
        },
        selectedFiles: [0],
        saveDir: '/custom',
      },
    })

    const queueListener = vi
      .mocked(transport.on)
      .mock.calls.find(
        ([channel]) => channel === Events.TorrentQueueSizeChanged
      )?.[1]
    act(() => queueListener?.({ queueTotal: 2 }))
    await user.click(await screen.findByRole('button', { name: 'Skip' }))

    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce())
    expect(screen.queryByText('Torrent 1 of 2')).not.toBeInTheDocument()
  })

  it('reports a partial failure when some lines fail', async () => {
    const onSubmitSuccess = vi.fn()
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(
      async (channel: string, payload?: unknown) => {
        if (channel !== 'command:createTask') return {}
        const req = payload as { uris?: string[] }
        if (req.uris?.[0] === 'https://bad/2') throw new Error('boom')
        return { gid: 'ok-gid' }
      }
    )
    renderForm({ onSubmitSuccess })

    await user.type(
      screen.getByRole('textbox'),
      'https://a/1{Enter}https://bad/2'
    )
    await user.click(screen.getByRole('button', { name: /download/i }))

    await waitFor(() =>
      expect(mockServices.notify).toHaveBeenCalledWith(
        'warn',
        'task.add.createdPartial',
        { ok: 1, failed: 1 }
      )
    )
    expect(onSubmitSuccess).not.toHaveBeenCalled()
    expect(invalidateTaskList).toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toHaveValue('https://bad/2')
    expect(recordRecentMock).not.toHaveBeenCalled()
  })

  it('surfaces the create failure reason without Electron IPC prefixes', async () => {
    const onSubmitSuccess = vi.fn()
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    const reason =
      'ffmpeg is required to download this video: its video and audio are separate streams that must be muxed. Install ffmpeg (or set MOTRIX_FFMPEG_BIN) and restart Motrix.'
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === 'query:getSettings') return { app: {} }
      throw new Error(
        `Error invoking remote method 'command:createTask': AppError: ${reason}`
      )
    })
    renderForm({ onSubmitSuccess })

    await user.type(screen.getByRole('textbox'), 'https://a/video')
    const submit = screen.getByRole('button', { name: /download/i })
    await user.click(submit)

    await waitFor(() =>
      expect(mockServices.notify).toHaveBeenCalledWith(
        'error',
        'task.add.createFailedWithReason',
        { reason }
      )
    )
    expect(onSubmitSuccess).not.toHaveBeenCalled()
    expect(recordRecentMock).not.toHaveBeenCalled()
    await waitFor(() => expect(submit).toBeEnabled())
  })

  it('leaves connections unset so new downloads use the app setting', async () => {
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === 'query:getSettings') {
        return {
          app: { defaultSaveDir: '/d', autofillClipboardLinks: true },
          engine: { split: 32 },
        }
      }
      return { outcome: 'created', gid: 'profile-gid', taskId: 'profile-task' }
    })
    renderForm()

    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith('query:getSettings')
    )
    await user.type(screen.getByRole('textbox'), 'https://a/profile.zip')
    await user.click(screen.getByRole('button', { name: /download/i }))

    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(
        'command:createTask',
        expect.not.objectContaining({ connections: expect.any(Number) })
      )
    )
  })

  it('keeps a closing draft visible without accepting click or global shortcut submissions', async () => {
    const { transport } = await import('@renderer/lib/transport')
    renderForm({
      active: false,
      defaultValues: {
        tab: 'links',
        urls: 'https://example.test/closing.zip',
        saveDir: '/d',
      },
    })
    expect(screen.getByRole('textbox')).toHaveValue(
      'https://example.test/closing.zip'
    )
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
    await userEvent.click(screen.getByRole('button', { name: /download/i }))
    expect(transport.invoke).not.toHaveBeenCalledWith(
      'command:createTask',
      expect.anything()
    )
  })

  it('requires confirmation before creating a renamed torrent copy', async () => {
    const onSubmitSuccess = vi.fn()
    const user = userEvent.setup()
    const { transport } = await import('@renderer/lib/transport')
    let createCalls = 0
    vi.mocked(transport.invoke).mockImplementation(async (channel: string) => {
      if (channel === 'query:getSettings') return { app: {} }
      createCalls += 1
      if (createCalls === 1) {
        return {
          outcome: 'conflict',
          conflict: {
            reason: 'selection-mismatch',
            infoHash: 'a03e3f9a05341aa336e9d9d3f06b33cddafe0bdc',
            targetDir: '/d',
            existingTaskId: 'existing-task',
            existingTaskName: 'sample-data',
            existingTaskStatus: 'completed',
            canCreateCopy: true,
          },
        }
      }
      return {
        outcome: 'created',
        gid: 'copy-gid',
        taskId: 'copy-task',
      }
    })
    renderForm({ onSubmitSuccess })

    await user.type(
      screen.getByRole('textbox'),
      'magnet:?xt=urn:btih:a03e3f9a05341aa336e9d9d3f06b33cddafe0bdc'
    )
    await user.click(screen.getByRole('button', { name: /download/i }))

    expect(
      await screen.findByRole('heading', {
        name: 'This torrent already exists',
      })
    ).toBeInTheDocument()
    expect(recordRecentMock).not.toHaveBeenCalled()
    const conflictDialog = screen.getByRole('alertdialog')
    const conflictContent = conflictDialog.textContent
    const finishExit = holdExitAnimation(conflictDialog)
    await user.click(
      screen.getByRole('button', { name: 'Create separate copy' })
    )

    await waitFor(() =>
      expect(transport.invoke).toHaveBeenLastCalledWith(
        'command:createTask',
        expect.objectContaining({ duplicatePolicy: 'create-copy' })
      )
    )
    expect(onSubmitSuccess).toHaveBeenCalledWith('copy-task')
    expect(recordRecentMock).not.toHaveBeenCalled()
    expect(conflictDialog.textContent).toBe(conflictContent)
    await finishExit()
  })
})
