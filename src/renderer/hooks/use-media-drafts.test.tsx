import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMediaDrafts, videoDraftRows } from './use-media-drafts'

const { previewMock } = vi.hoisted(() => ({ previewMock: vi.fn() }))
vi.mock('@renderer/lib/media-selection', () => ({ mediaPreview: previewMock }))
vi.mock('./use-transport-mirror', () => ({ useTransportMirror: vi.fn() }))

const extractorUrl = 'https://youtu.be/first'
const pluginUrl = 'https://plugin.example/episode'
const rows = videoDraftRows(
  `${extractorUrl}\n${pluginUrl}`,
  undefined,
  '',
  new Set([pluginUrl])
)
const extractorKey = rows[0].key
const pluginKey = rows[1].key
const catalog = (title: string) => ({
  title,
  heights: [720, 1080],
  defaultHeight: 720,
  subtitles: [],
})

async function startPreviews() {
  await act(async () => vi.advanceTimersByTimeAsync(500))
}

describe('media preview provider readiness', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('keeps an explicit selection and completed choices during recheck while another plugin remains usable', async () => {
    previewMock.mockImplementation(async (action) =>
      action.action === 'inspect' ? catalog(action.url) : null
    )
    const { result, rerender } = renderHook(
      ({ checking }) =>
        useMediaDrafts(
          rows,
          '',
          true,
          true,
          (url) => url === pluginUrl || !checking
        ),
      { initialProps: { checking: false } }
    )
    await startPreviews()
    act(() => {
      result.current.select(extractorKey)
      result.current.edit({ height: 1080, subtitles: [] })
    })
    const extractorId = result.current.get(extractorKey)?.id
    const pluginId = result.current.get(pluginKey)?.id
    previewMock.mockClear()
    rerender({ checking: true })
    await startPreviews()
    expect(result.current.current?.key).toBe(extractorKey)
    expect(result.current.draft).toMatchObject({
      id: extractorId,
      status: 'ready',
      choice: { height: 1080, subtitles: [] },
    })
    expect(result.current.get(pluginKey)?.id).toBe(pluginId)
    expect(previewMock).not.toHaveBeenCalled()
    rerender({ checking: false })
    await startPreviews()
    expect(result.current.draft?.choice.height).toBe(1080)
    expect(previewMock).not.toHaveBeenCalled()
  })

  it('starts only the available plugin and resumes extractor inspection after readiness returns', async () => {
    previewMock.mockImplementation(async (action) =>
      action.action === 'inspect' ? catalog(action.url) : null
    )
    const { result, rerender } = renderHook(
      ({ checking }) =>
        useMediaDrafts(
          rows,
          '',
          true,
          true,
          (url) => url === pluginUrl || !checking
        ),
      { initialProps: { checking: true } }
    )
    await startPreviews()
    expect(result.current.current?.key).toBe(pluginKey)
    expect(result.current.get(pluginKey)?.status).toBe('ready')
    expect(result.current.get(extractorKey)).toBeUndefined()
    expect(
      previewMock.mock.calls
        .filter(([action]) => action.action === 'inspect')
        .map(([action]) => action.url)
    ).toEqual([pluginUrl])
    rerender({ checking: false })
    await startPreviews()
    expect(result.current.get(extractorKey)?.status).toBe('ready')
    expect(
      previewMock.mock.calls
        .filter(([action]) => action.action === 'inspect')
        .map(([action]) => action.url)
    ).toEqual([pluginUrl, extractorUrl])
  })

  it('cancels an unready extractor in flight without cancelling the plugin or accepting stale metadata', async () => {
    const extraction = Promise.withResolvers<unknown>()
    previewMock.mockImplementation(async (action) => {
      if (action.action !== 'inspect') return null
      return action.url === extractorUrl
        ? extraction.promise
        : catalog(pluginUrl)
    })
    const { result, rerender } = renderHook(
      ({ checking }) =>
        useMediaDrafts(
          rows,
          '',
          true,
          true,
          (url) => url === pluginUrl || !checking
        ),
      { initialProps: { checking: false } }
    )
    await startPreviews()
    const extractorId = result.current.get(extractorKey)?.id
    const pluginId = result.current.get(pluginKey)?.id
    previewMock.mockClear()
    rerender({ checking: true })
    expect(
      previewMock.mock.calls
        .filter(([action]) => action.action === 'cancel')
        .map(([action]) => action.id)
    ).toEqual([extractorId])
    expect(result.current.get(extractorKey)).toBeUndefined()
    expect(result.current.get(pluginKey)).toMatchObject({
      id: pluginId,
      status: 'ready',
    })
    await act(async () =>
      extraction.resolve(catalog('Stale extractor metadata'))
    )
    expect(result.current.get(extractorKey)).toBeUndefined()
    expect(result.current.get(pluginKey)?.catalog?.title).toBe(pluginUrl)
  })
})
