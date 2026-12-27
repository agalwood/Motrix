// @vitest-environment jsdom
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { FormProvider, useForm } from 'react-hook-form'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { YtdlpTabPanel } from './ytdlp-tab-panel'

const row = (id: string, height: number) => ({
  id,
  height,
  label: `${height}p`,
  size: 1000,
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('./ytdlp-summary', () => ({
  YtdlpSummary: ({ subtitles }: { subtitles?: ReactNode }) => subtitles ?? null,
}))
const picker = vi.hoisted(() => ({
  change: (_keys: string[]) => {},
}))
vi.mock('./media-subtitle-select', () => ({
  MediaSubtitleSelect: ({
    onChange,
  }: {
    onChange: (keys: string[]) => void
  }) => {
    picker.change = onChange
    return null
  },
}))
vi.mock('@renderer/lib/ytdlp-search', () => ({
  searchYtdlp: vi.fn(async () => ({
    ok: true,
    searchId: 's1',
    title: 'Video',
    mp4: [row('v-1080', 1080), row('v-720', 720)],
    webm: [],
    audio: [],
    subtitles: ['en', 'fr', 'de'].map((language) => ({
      key: `m:${language}`,
      language,
      name: language,
      automatic: false,
      ext: 'vtt',
    })),
  })),
}))

function Harness({ onChange }: { onChange: (value: unknown) => void }) {
  const form = useForm<AddTaskFormValues>({
    defaultValues: {
      tab: 'ytdlp',
      urls: 'https://example.com/v',
      ytdlpRowId: 'v-720',
      ytdlpMode: 'mp4',
    } as unknown as AddTaskFormValues,
  })
  return (
    <FormProvider {...form}>
      <YtdlpTabPanel onSelectionChange={onChange} />
    </FormProvider>
  )
}

afterEach(cleanup)

describe('YtdlpTabPanel redownload', () => {
  it('shows every row and ticks only the saved one', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ rowIds: ['v-720'] })
      )
    )
    expect(screen.getByText(/1080/)).toBeDefined()
  })

  it('keeps the two newest subtitle picks', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ rowIds: ['v-720'] })
      )
    )
    act(() => picker.change(['m:en', 'm:fr']))
    act(() => picker.change(['m:en', 'm:fr', 'm:de']))
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ subtitles: ['m:fr', 'm:de'] })
    )
  })
})
