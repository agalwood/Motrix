import {
  setByteUnitSystem,
  useByteFormat,
} from '@renderer/hooks/use-byte-format'
import { i18n } from '@renderer/lib/i18n'
import { transport } from '@renderer/lib/transport'
import type {
  EventListener,
  TransportConnectionListener,
} from '@renderer/lib/transport/types'
import { Events } from '@shared/protocol/events'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ByteUnitSync } from './byte-unit-sync'

vi.mock('@renderer/lib/transport', async () => {
  const { createTransportMock } = await import('@test-utils/renderer-mocks')
  return { transport: createTransportMock({ platform: 'darwin' }).transport }
})

let onChange: EventListener
let onConnectionChange: TransportConnectionListener
const stopConnectionSync = vi.fn()

function Values() {
  const { formatBytes, formatSpeed } = useByteFormat()
  return (
    <output>
      {formatBytes(1_048_576)} · {formatSpeed(1_048_576)}
    </output>
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  vi.clearAllMocks()
  setByteUnitSystem('decimal')
  vi.stubGlobal('navigator', { platform: 'MacIntel' })
  Object.defineProperty(transport, 'platform', {
    value: 'darwin',
    configurable: true,
  })
  vi.mocked(transport.invoke).mockResolvedValue({
    app: { byteUnitSystem: 'binary' },
  })
  vi.mocked(transport.on).mockImplementation((event, listener) => {
    if (event === Events.ByteUnitSystemChanged) onChange = listener
  })
  vi.mocked(transport.onConnectionChange!).mockImplementation((listener) => {
    onConnectionChange = listener
    return stopConnectionSync
  })
})

afterEach(async () => {
  await i18n.changeLanguage('en-US')
  cleanup()
  vi.unstubAllGlobals()
  setByteUnitSystem('decimal')
})

it('hydrates and updates mounted size and speed displays without a reload', async () => {
  render(
    <>
      <ByteUnitSync />
      <Values />
    </>
  )
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('1.00 MiB · 1.0 MiB/s')
  )
  act(() => onChange({ byteUnitSystem: 'decimal' }))
  expect(screen.getByRole('status').textContent).toBe('1.05 MB · 1.0 MB/s')
  act(() => onChange({ byteUnitSystem: 'invalid' }))
  expect(screen.getByRole('status').textContent).toBe('1.05 MB · 1.0 MB/s')
})

it('updates mounted values on language changes without changing the unit preference', async () => {
  setByteUnitSystem('binary')
  render(<Values />)
  for (const [locale, expected] of [
    ['fr', '1,00 Mio · 1,0 Mio/s'],
    ['ru', '1,00 МиБ · 1,0 МиБ/с'],
    ['uk', '1,00 МіБ · 1,0 МіБ/с'],
    ['zh-CN', '1.00 MiB · 1.0 MiB/s'],
  ]) {
    await act(async () => {
      await i18n.changeLanguage(locale)
    })
    expect(screen.getByRole('status').textContent).toBe(expected)
  }
  expect(transport.invoke).not.toHaveBeenCalled()
})

it('subscribes first and ignores snapshots older than a live update', async () => {
  let resolveSnapshot!: (value: unknown) => void
  vi.mocked(transport.invoke).mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveSnapshot = resolve
      })
  )
  render(
    <>
      <ByteUnitSync />
      <Values />
    </>
  )
  expect(vi.mocked(transport.on).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(transport.invoke).mock.invocationCallOrder[0]!
  )
  act(() => onChange({ byteUnitSystem: 'binary' }))
  await act(async () => resolveSnapshot({ app: { byteUnitSystem: 'decimal' } }))
  expect(screen.getByRole('status').textContent).toBe('1.00 MiB · 1.0 MiB/s')
})

it('refreshes after reconnect and removes subscriptions on unmount', async () => {
  const { unmount } = render(
    <>
      <ByteUnitSync />
      <Values />
    </>
  )
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('1.00 MiB · 1.0 MiB/s')
  )
  vi.mocked(transport.invoke).mockResolvedValue({
    app: { byteUnitSystem: 'decimal' },
  })
  act(() => onConnectionChange({ state: 'connected' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('1.05 MB · 1.0 MB/s')
  )
  unmount()
  expect(transport.off).toHaveBeenCalledWith(
    Events.ByteUnitSystemChanged,
    onChange
  )
  expect(stopConnectionSync).toHaveBeenCalledOnce()
})

it.each([
  ['darwin', '1.05 MB · 1.0 MB/s'],
  ['win32', '1.00 MiB · 1.0 MiB/s'],
  ['linux', '1.00 MiB · 1.0 MiB/s'],
  ['web', '1.05 MB · 1.0 MB/s'],
] as const)('hydrates system defaults on %s', async (platform, expected) => {
  Object.defineProperty(transport, 'platform', {
    value: platform,
    configurable: true,
  })
  vi.mocked(transport.invoke).mockResolvedValue({
    app: { byteUnitSystem: 'system' },
  })
  render(
    <>
      <ByteUnitSync />
      <Values />
    </>
  )
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe(expected)
  )
})
