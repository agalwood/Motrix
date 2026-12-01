import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { MediaSubtitleSelect } from './media-subtitle-select'

it('keeps a long subtitle list collapsed, searches it and retains selections outside the filter', async () => {
  const user = userEvent.setup()
  const tracks = Array.from({ length: 300 }, (_, i) => ({
    key: `manual:lang-${i}`,
    language: `lang-${i}`,
    name: `Track ${i} ${'Subtitle '.repeat(18)}`,
    automatic: false,
    ext: 'vtt' as const,
  }))
  const open = vi.fn()
  function Picker() {
    const [value, setValue] = useState<string[]>([])
    return (
      <MediaSubtitleSelect
        tracks={tracks}
        value={value}
        onChange={setValue}
        onOpen={open}
      />
    )
  }
  render(<Picker />)
  const trigger = screen.getByTestId('media-subtitle-select')
  expect(screen.queryByRole('option')).not.toBeInTheDocument()
  trigger.focus()
  await user.keyboard('{ArrowDown}')
  const search = await screen.findByLabelText('Find a language')
  await user.type(search, 'lang-299')
  expect(screen.getAllByRole('option')).toHaveLength(1)
  await user.click(screen.getByRole('option', { name: /Track 299 / }))
  await user.clear(search)
  await user.type(search, 'lang-257')
  await user.click(screen.getByRole('option', { name: /Track 257 / }))
  await user.keyboard('{Escape}')
  expect(trigger).toHaveTextContent('+1')
  expect(screen.queryByRole('option')).not.toBeInTheDocument()
  expect(open).toHaveBeenCalled()
})
