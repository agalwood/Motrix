import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'
import { AddTaskForm } from '@renderer/components/add-task/add-task-form'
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
import { resetMediaPage, useMediaPage } from './store'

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
