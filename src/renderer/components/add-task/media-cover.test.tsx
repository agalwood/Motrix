import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import {
  isMediaQualityChoiceAvailable,
  MediaCover,
  MediaOptions,
} from './media-options'
import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'

it('shimmers through fetching and decoding, then settles for a loaded or unavailable cover', async () => {
  const view = render(<MediaCover loading />)
  const slot = view.container.querySelector('[data-slot="media-cover"]')
  expect(slot).toHaveAttribute('data-loading')
  view.rerender(
    <MediaCover loading={false} src="data:image/jpeg;base64,AAAA" />
  )
  const img = view.getByTestId('media-cover') as HTMLImageElement
  let decoded!: () => void
  img.decode = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        decoded = resolve
      })
  )
  fireEvent.load(img)
  expect(slot).toHaveAttribute('data-loading')
  await act(async () => decoded())
  expect(slot).not.toHaveAttribute('data-loading')
  view.rerender(
    <MediaCover loading={false} src="data:image/jpeg;base64,AABB" />
  )
  expect(slot).toHaveAttribute('data-loading')
  fireEvent.error(view.getByTestId('media-cover'))
  expect(slot).not.toHaveAttribute('data-loading')
  expect(view.queryByTestId('media-cover')).toBeNull()
  view.rerender(<MediaCover loading={false} />)
  expect(slot).not.toHaveAttribute('data-loading')
})

it('selects named sources independently at the same height and clears a source choice for defaults', async () => {
  const edit = vi.fn()
  const catalog = {
    title: 'Episode',
    heights: [1080],
    defaultHeight: 1080,
    defaultSourceId: 'v1',
    sources: [
      { id: 'v1', label: '1080p V1', height: 1080 },
      { id: 'v2', label: '1080p V2', height: 1080 },
    ],
    subtitles: [],
  }
  const view = render(
    <MediaOptions
      catalog={catalog}
      choice={{ height: null, subtitles: [] }}
      edit={edit}
    />
  )
  await userEvent.click(screen.getByRole('combobox', { name: 'Quality' }))
  expect(screen.queryByRole('option', { name: '1080p' })).toBeNull()
  await userEvent.click(screen.getByRole('option', { name: '1080p V2' }))
  expect(edit).toHaveBeenLastCalledWith({
    height: null,
    subtitles: [],
    sourceId: 'v2',
  })
  view.rerender(
    <MediaOptions
      catalog={catalog}
      choice={{ height: null, subtitles: [], sourceId: 'v2' }}
      edit={edit}
    />
  )
  await userEvent.click(screen.getByRole('combobox', { name: 'Quality' }))
  await userEvent.click(await screen.findByRole('option', { name: '1080p V1' }))
  expect(edit).toHaveBeenLastCalledWith({
    height: null,
    subtitles: [],
    sourceId: 'v1',
  })
  await userEvent.click(screen.getByRole('combobox', { name: 'Quality' }))
  await userEvent.click(
    await screen.findByRole('option', { name: /Follow settings/ })
  )
  expect(edit).toHaveBeenLastCalledWith({ height: null, subtitles: [] })
  expect(
    isMediaQualityChoiceAvailable(catalog, {
      height: null,
      subtitles: [],
      sourceId: 'missing',
    })
  ).toBe(false)
})

it('keeps numeric quality choices for existing catalogs and removes stale source IDs', async () => {
  const edit = vi.fn()
  render(
    <MediaOptions
      catalog={{
        title: 'YouTube video',
        heights: [720, 1080],
        defaultHeight: 720,
        subtitles: [],
      }}
      choice={{ height: null, subtitles: [], sourceId: 'old-source' }}
      edit={edit}
    />
  )
  await userEvent.click(screen.getByRole('combobox', { name: 'Quality' }))
  await userEvent.click(await screen.findByRole('option', { name: '1080p' }))
  expect(edit).toHaveBeenCalledWith({ height: 1080, subtitles: [] })
})
