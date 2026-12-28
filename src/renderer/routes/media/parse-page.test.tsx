import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'
import { AddTaskForm } from '@renderer/components/add-task/add-task-form'
import { toast } from '@renderer/components/ui/toast'
import { openAddTaskDialog } from '@renderer/lib/open-add-task-dialog'
import { transport } from '@renderer/lib/transport'
import {
  type PlatformServices,
  PlatformServicesProvider,
} from '@renderer/platform/services'
import { Commands } from '@shared/protocol/commands'
import { Queries } from '@shared/protocol/queries'
import { addTaskPrefillSchema } from '@shared/schemas/add-task'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MediaParsePage } from './parse-page'
import { openMediaReplay, resetMediaPage, useMediaPage } from './store'

vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: vi.fn(), close: vi.fn() },
}))
vi.mock('@renderer/lib/open-add-task-dialog', () => ({
  openAddTaskDialog: vi.fn(async () => {}),
}))
vi.mock('@renderer/lib/transport', () => ({
  transport: { invoke: vi.fn(), on: vi.fn(), off: vi.fn() },
}))
vi.mock('@renderer/hooks/use-task-list', () => ({
  invalidateTaskList: vi.fn(),
}))
const services = {
  kind: 'electron',
  readClipboard: vi.fn(async () => ''),
  pickSaveDir: vi.fn(),
  closeHost: vi.fn(),
  openExternal: vi.fn(),
  notify: vi.fn(),
} satisfies PlatformServices
const invoke = vi.mocked(transport.invoke)
const page = 'https://example.com/watch/movie'
const video = {
  key: 'a'.repeat(64),
  kind: 'video',
  height: 720,
  ext: 'mp4',
  language: 'fr',
  videoCodec: 'avc1',
  audioCodec: 'aac',
}
const audio = {
  key: 'b'.repeat(64),
  kind: 'audio',
  ext: 'm4a',
  language: 'de',
  bitrate: 160,
}
const catalog = {
  title: 'Movie',
  heights: [720],
  defaultHeight: 720,
  formats: [video, audio],
  subtitles: [],
}
const submit = vi.fn()
const mount = () =>
  render(
    <PlatformServicesProvider services={services}>
      <MemoryRouter>
        <MediaParsePage />
      </MemoryRouter>
    </PlatformServicesProvider>
  )
beforeEach(() => {
  vi.clearAllMocks()
  submit.mockResolvedValue([])
  invoke.mockImplementation(async (key, ...args) => {
    if (key === Queries.GetYtdlpDetection)
      return { enabled: true, available: true }
    if (key === Queries.GetFfmpegDetection)
      return { active: { version: '7.1' }, candidates: [] }
    if (key === Queries.GetSettings)
      return {
        app: { defaultSaveDir: '/files' },
        media: { ytdlpEnabled: true, selectBeforeDownload: true },
      }
    if (key === Commands.MediaPreview)
      return (args[0] as { action: string }).action === 'inspect'
        ? catalog
        : null
    if (key === Commands.PreviewBatchRename)
      return { names: ['Clip01.mp4', 'Clip02.mp4'] }
    if (key === Commands.MediaSelection) return submit(args[0])
    return null
  })
})
afterEach(() => {
  act(() => resetMediaPage())
})
it('restores the original page, exact audio row and destination, then waits for a new submission', async () => {
  const original = invoke.getMockImplementation()!
  invoke.mockImplementation(async (key, ...args) => {
    if (
      key === Commands.MediaPreview &&
      (args[0] as { action: string }).action === 'reopen'
    )
      return {
        url: page,
        formatKey: audio.key,
        subtitles: [],
        saveDir: '/original',
        filename: 'song.m4a',
      }
    return original(key, ...args)
  })
  await openMediaReplay('00000000-0000-4000-8000-000000000001')
  mount()
  await waitFor(() =>
    expect(useMediaPage.getState().selected).toEqual([audio.key])
  )
  expect(useMediaPage.getState().kind).toBe('audio')
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: /Download now/i }))
  await waitFor(() => expect(submit).toHaveBeenCalledOnce())
  expect(submit.mock.calls[0][0].requests[0]).toMatchObject({
    uris: [page],
    mediaFormatKey: audio.key,
    saveDir: '/original',
    filename: 'song.m4a',
  })
})

async function inspect() {
  const box = await screen.findByRole('textbox', { name: 'Page URL' })
  fireEvent.change(box, { target: { value: page } })
  fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
  return box
}
it('keeps choices across navigation and hands off exact formats for confirmation without creating tasks', async () => {
  const view = mount()
  await inspect()
  fireEvent.click(await screen.findByText('720p'))
  fireEvent.click(screen.getByRole('tab', { name: /Audio/ }))
  fireEvent.click(await screen.findByText('160 kbps'))
  view.unmount()
  const again = mount()
  expect(await screen.findByText('Selected: 2')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Download to…' }))
  await waitFor(() => expect(openAddTaskDialog).toHaveBeenCalledOnce())
  expect(submit).not.toHaveBeenCalled()
  const prefill = addTaskPrefillSchema.parse(
    vi.mocked(openAddTaskDialog).mock.calls[0][0]
  )
  expect(prefill).toMatchObject({
    tab: 'links',
    urls: page,
    mediaBatch: { formats: [video, audio] },
  })
  again.unmount()
  const done = vi.fn()
  render(
    <PlatformServicesProvider services={services}>
      <AddTaskForm
        defaultValues={prefill}
        onCancel={vi.fn()}
        onSubmitSuccess={done}
      />
    </PlatformServicesProvider>
  )
  expect(screen.queryByRole('tab')).toBeNull()
  expect(screen.getByText('Movie')).toBeVisible()
  const download = screen.getByRole('button', { name: 'Download' })
  await waitFor(() => expect(download).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Batch rename' }))
  fireEvent.change(screen.getByLabelText('Filename'), {
    target: { value: 'Clip(01+).mp4' },
  })
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(Commands.PreviewBatchRename, {
      rule: 'Clip(01+).mp4',
      count: 2,
    })
  )
  await waitFor(() => expect(download).toBeEnabled())
  fireEvent.click(download)
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  const body = submit.mock.calls[0][0]
  expect(body.requests[0].filename).toBe('Clip01.mp4')
  expect(body.requests[1].filename).toBe('Clip02.m4a')
  expect(
    body.requests.map((r: { mediaFormatKey: string }) => r.mediaFormatKey)
  ).toEqual([video.key, audio.key])
  expect(body.requests[0].requestId).not.toBe(body.requests[1].requestId)
  expect(body.requests[0]).toMatchObject({
    uris: [page],
    parseAsVideo: true,
    saveDir: '/files',
  })
  expect(body.options[body.requests[0].requestId]).toMatchObject({
    mode: 'download',
    choice: { height: null },
  })
  expect(
    invoke.mock.calls.filter(
      ([key, arg]) =>
        key === Commands.MediaPreview &&
        (arg as { action: string }).action === 'inspect'
    )
  ).toHaveLength(1)
})
it('will not submit a stale result or join separate clipboard URLs', async () => {
  mount()
  const box = await inspect()
  fireEvent.click(await screen.findByText('720p'))
  fireEvent.paste(box, {
    clipboardData: { getData: () => [page, page].join('\n') },
  })
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.queryByText('720p')).toBeNull()
  await inspect()
  fireEvent.click(await screen.findByText('720p'))
  fireEvent.change(box, {
    target: { value: 'https://elsewhere.example/watch/b' },
  })
  expect(screen.queryByText('720p')).toBeNull()
  expect(screen.queryByText('Download now')).toBeNull()
  expect(submit).not.toHaveBeenCalled()
})
it('retries only the chosen audio with its original ID after a lost mixed-batch reply', async () => {
  mount()
  await inspect()
  fireEvent.click(await screen.findByText('720p'))
  fireEvent.click(screen.getByRole('tab', { name: /Audio/ }))
  fireEvent.click(await screen.findByText('160 kbps'))
  act(() => useMediaPage.setState({ subtitles: ['manual:en'] }))
  submit.mockRejectedValueOnce(new Error('disconnected'))
  fireEvent.click(screen.getByText('Download now'))
  await screen.findByRole('alert')
  const initial = submit.mock.calls[0][0]
  const id = initial.requests[1].requestId
  expect(initial.options[id].choice.subtitles).toEqual([])
  fireEvent.click(screen.getByRole('tab', { name: /Video/ }))
  fireEvent.click(await screen.findByText('720p'))
  fireEvent.click(screen.getByText('Download now'))
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
  expect(submit.mock.calls[1][0].requests).toEqual([initial.requests[1]])
  expect(screen.getByText('Download now').closest('button')).toBeDisabled()
})
it('keeps entries with identical quality distinguishable through Add Task', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Page URL' })
  invoke.mockResolvedValueOnce({
    ...catalog,
    formats: [
      { ...video, entry: { index: 1, title: 'Part One' } },
      { ...video, key: 'c'.repeat(64), entry: { index: 2, title: 'Part Two' } },
    ],
  })
  await inspect()
  fireEvent.click(await screen.findByRole('checkbox', { name: /Part Two/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Download to…' }))
  await waitFor(() => expect(openAddTaskDialog).toHaveBeenCalledOnce())
  const prefill = addTaskPrefillSchema.parse(
    vi.mocked(openAddTaskDialog).mock.calls[0][0]
  )
  if (prefill.tab !== 'links') throw new Error('Expected links prefill')
  expect(prefill.mediaBatch?.formats).toMatchObject([
    { key: 'c'.repeat(64), entry: { index: 2, title: 'Part Two' } },
  ])
})

it('keeps analysis and cancellation in the input without losing the link', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Page URL' })
  const pending = Promise.withResolvers<unknown>()
  invoke.mockImplementationOnce(() => pending.promise)
  const input = await inspect()
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  expect(cancel).toHaveTextContent('Analyzing…')
  expect(input.closest('[data-slot=input-group]')).toContainElement(cancel)
  expect(screen.getAllByText('Analyzing…')).toHaveLength(1)
  fireEvent.click(cancel)
  expect(input).toHaveValue(page)
  expect(input).toHaveFocus()
  expect(invoke).toHaveBeenCalledWith(
    Commands.MediaPreview,
    expect.objectContaining({ action: 'cancel' })
  )
  await act(async () => pending.resolve(catalog))
  expect(screen.queryByText('Movie')).toBeNull()
  expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled()
})

it('ignores a late response when a newer link has replaced the page', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Page URL' })
  const old = Promise.withResolvers<unknown>()
  invoke.mockImplementationOnce(() => old.promise)
  const box = await inspect()
  fireEvent.change(box, { target: { value: 'https://new.example/movie' } })
  fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
  await screen.findByText('Movie')
  await act(async () => old.resolve({ ...catalog, title: 'Old title' }))
  expect(screen.queryByText('Old title')).toBeNull()
  expect(invoke).toHaveBeenCalledWith(
    Commands.MediaPreview,
    expect.objectContaining({ action: 'cancel' })
  )
})

it('directs users to media tools when extraction is disabled, with no inspection', async () => {
  invoke.mockImplementationOnce(async () => ({
    enabled: false,
    available: true,
  }))
  mount()
  const link = await screen.findByRole('link', { name: 'Open settings' })
  expect(link).toHaveAttribute(
    'href',
    '/settings/integration#integration-media'
  )
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(
    invoke.mock.calls.some(([channel]) => channel === Commands.MediaPreview)
  ).toBe(false)
})

it('offers FFmpeg setup when only segmented formats are available', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Page URL' })
  invoke.mockResolvedValueOnce({ failure: 'ffmpeg' })
  await inspect()
  expect(await screen.findByRole('alert')).toHaveTextContent('requires FFmpeg')
  expect(screen.getByRole('link', { name: 'Open settings' })).toHaveAttribute(
    'href',
    '/settings/integration#integration-ffmpeg'
  )
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
})

it('does not offer downloads when the host has no executable choices', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Page URL' })
  invoke.mockImplementationOnce(async () => ({ ...catalog, formats: [] }))
  await inspect()
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'No downloadable formats'
  )
  expect(screen.queryByRole('button', { name: 'Download now' })).toBeNull()
})

it.each([
  [{ available: false, enabled: true }, 'install and enable yt-dlp'],
  [
    { available: false, enabled: true, failureReason: 'unsupported' },
    'version of yt-dlp is incompatible',
  ],
  [
    { available: false, enabled: true, failureReason: 'failed' },
    'check yt-dlp',
  ],
])(
  'provides a settings link and rechecks a blocked extractor: %j',
  async (status, description) => {
    invoke.mockResolvedValueOnce(status)
    mount()
    expect(await screen.findByRole('alert')).toHaveTextContent(description)
    expect(screen.getByRole('link', { name: 'Open settings' })).toHaveAttribute(
      'href',
      '/settings/integration#integration-media'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(
      await screen.findByRole('textbox', { name: 'Page URL' })
    ).toBeVisible()
  }
)

it.each([
  ['missing', 'Not found'],
  ['untrusted', 'Blocked'],
  ['version_mismatch', 'version of FFmpeg is incompatible'],
  ['verification_unavailable', 'check FFmpeg'],
])(
  'keeps audio available without offering a merge for FFmpeg state %s',
  async (state, text) => {
    invoke
      .mockResolvedValueOnce({ available: true, enabled: true })
      .mockResolvedValueOnce({ active: null, candidates: [{ state }] })
    mount()
    await screen.findByRole('textbox', { name: 'Page URL' })
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(text)
    )
    expect(screen.getByRole('link', { name: 'Open settings' })).toHaveAttribute(
      'href',
      '/settings/integration#integration-ffmpeg'
    )
    invoke.mockResolvedValueOnce({
      ...catalog,
      formats: [{ ...video, requiresFfmpeg: true }, audio],
    })
    await inspect()
    fireEvent.click(await screen.findByText('160 kbps'))
    expect(screen.queryByText('720p')).toBeNull()
    fireEvent.click(screen.getByText('Download now'))
    await waitFor(() => expect(submit).toHaveBeenCalledOnce())
    expect(submit.mock.calls[0][0].requests).toMatchObject([
      { mediaFormatKey: audio.key },
    ])
  }
)

it.each([
  ['rateLimited', 'limiting requests'],
  ['jsRuntime', 'JavaScript runtime'],
  ['restricted', 'sign-in or verification'],
])(
  'shows a contextual %s message and clears it on retry',
  async (failure, heading) => {
    mount()
    await screen.findByRole('textbox', { name: 'Page URL' })
    invoke.mockResolvedValueOnce({ failure })
    const input = await inspect()
    const notice = await screen.findByRole('alert')
    expect(notice).toHaveTextContent(heading)
    expect(notice).not.toHaveTextContent('No downloadable formats')
    expect(input).toHaveAttribute('aria-describedby', notice.id)
    if (failure === 'jsRuntime')
      expect(screen.getByRole('link', { name: /Deno/ })).toHaveAttribute(
        'href',
        'https://github.com/yt-dlp/yt-dlp/wiki/EJS#deno'
      )
    expect(input).toHaveValue(page)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('720p')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  }
)

it('retries a timed-out page with the URL intact and links to network settings', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Page URL' })
  invoke.mockResolvedValueOnce({ failure: 'timeout' })
  const input = await inspect()
  expect(await screen.findByRole('alert')).toHaveTextContent('timed out')
  expect(input).toHaveValue(page)
  expect(
    screen.getByRole('link', { name: 'Network settings' })
  ).toHaveAttribute('href', '/settings/network')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('720p')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})
it('offers New Task for a direct file and never sends it to the extractor', async () => {
  mount()
  const input = await screen.findByRole('textbox', { name: 'Page URL' })
  const url = 'https://example.com/clip.mp4'
  fireEvent.change(input, { target: { value: url } })
  fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
  fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
  expect(openAddTaskDialog).toHaveBeenCalledWith({ tab: 'links', urls: url })
  expect(
    invoke.mock.calls.some(([channel]) => channel === Commands.MediaPreview)
  ).toBe(false)
})

it('reports unsupported pages only once by toast and keeps the link editable', async () => {
  mount()
  await screen.findByRole('textbox', { name: 'Page URL' })
  invoke.mockResolvedValueOnce({ failure: 'unsupportedPage' })
  const box = await inspect()
  await waitFor(() => expect(toast.add).toHaveBeenCalledOnce())
  expect(toast.add).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'error',
      title: expect.stringContaining('yt-dlp doesn’t support this page'),
      actionProps: expect.objectContaining({ children: 'Open settings' }),
    })
  )
  expect(screen.queryByRole('alert')).toBeNull()
  expect(box).toHaveValue(page)
  expect(box).toHaveFocus()
  vi.mocked(toast.close).mockClear()
  fireEvent.change(box, { target: { value: 'https://example.com/other' } })
  expect(toast.close).toHaveBeenCalledWith('media-unsupported-page')
})

it('only reads the clipboard on request and leaves analysis to the user', async () => {
  services.readClipboard.mockResolvedValueOnce(page)
  mount()
  const box = await screen.findByRole('textbox', { name: 'Page URL' })
  expect(services.readClipboard).not.toHaveBeenCalled()
  expect(box).toHaveAccessibleDescription('Drop a link here')
  expect(screen.queryByRole('button', { name: 'Analyze' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Paste' }))
  await waitFor(() => expect(box).toHaveValue(page))
  expect(box).not.toHaveAccessibleDescription()
  expect(screen.queryByRole('button', { name: 'Paste' })).toBeNull()
  expect(box).toHaveFocus()
  expect(
    invoke.mock.calls.some(([channel]) => channel === Commands.MediaPreview)
  ).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
  expect(await screen.findByText('Movie')).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Page URL' })).toBe(box)
})

it('does not overwrite an edited link after a delayed clipboard permission prompt', async () => {
  const clipboard = Promise.withResolvers<string>()
  services.readClipboard.mockReturnValueOnce(clipboard.promise)
  mount()
  const box = await screen.findByRole('textbox', { name: 'Page URL' })
  fireEvent.click(screen.getByRole('button', { name: 'Paste' }))
  fireEvent.change(box, { target: { value: page } })
  await act(async () => clipboard.resolve('https://old.example/media'))
  expect(box).toHaveValue(page)
})

it('offers manual paste when the clipboard is unavailable', async () => {
  services.readClipboard.mockResolvedValueOnce('')
  mount()
  const box = await screen.findByRole('textbox', { name: 'Page URL' })
  fireEvent.click(screen.getByRole('button', { name: 'Paste' }))
  await waitFor(() =>
    expect(services.notify).toHaveBeenCalledWith(
      'warn',
      'mediaDownloads.pasteManually'
    )
  )
  expect(box).toHaveFocus()
})

it('takes a single dropped page link, discards stale formats and leaves file drops alone', async () => {
  mount()
  const box = await inspect()
  fireEvent.click(await screen.findByText('720p'))
  const area = screen.getByRole('group', { name: 'Page URL' })
  const drop = (types: string[], data: string) =>
    fireEvent.drop(area, {
      dataTransfer: {
        types,
        getData: (type: string) => (types.includes(type) ? data : ''),
      },
    })
  expect(drop(['Files', 'text/uri-list'], 'file:///a.torrent')).toBe(true)
  expect(box).toHaveValue(page)
  const next = 'https://different.example/watch'
  expect(
    drop(['text/uri-list'], ['# A browser link', next, ''].join('\r\n'))
  ).toBe(false)
  expect(box).toHaveValue(next)
  expect(box).toHaveFocus()
  expect(screen.queryByText('720p')).toBeNull()
  drop(['text/plain'], [page, next].join('\n'))
  expect(box).toHaveValue('')
  expect(screen.getByRole('alert')).toBeVisible()
  expect(submit).not.toHaveBeenCalled()
})
