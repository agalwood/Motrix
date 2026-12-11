import { EventBus } from '@core/events/event-bus'
import { Events } from '@shared/protocol/events'
import { createMockSettingsManager } from '@test-utils/core-mocks'
import { makeAppSettings } from '@test-utils/settings'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { nativeThemeMock } = vi.hoisted(() => ({
  nativeThemeMock: {
    themeSource: 'system' as 'system' | 'light' | 'dark',
    shouldUseDarkColors: false,
    on: vi.fn(),
    off: vi.fn(),
  },
}))

vi.mock('electron', () => ({
  nativeTheme: nativeThemeMock,
}))

import { setupNativeThemeSync } from './native-theme-sync'

const makeSettings = (theme: 'system' | 'light' | 'dark') =>
  makeAppSettings({ app: { theme } })

const makeSettingsManager = (theme: 'system' | 'light' | 'dark') =>
  createMockSettingsManager({ app: { theme } })

describe('setupNativeThemeSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    nativeThemeMock.themeSource = 'system'
    nativeThemeMock.shouldUseDarkColors = false
  })

  it('applies the persisted theme to nativeTheme on setup', () => {
    const bus = new EventBus()
    setupNativeThemeSync(bus, makeSettingsManager('dark'))
    expect(nativeThemeMock.themeSource).toBe('dark')
  })

  it('updates nativeTheme.themeSource when SettingsChanged carries a new theme', () => {
    const bus = new EventBus()
    setupNativeThemeSync(bus, makeSettingsManager('system'))
    expect(nativeThemeMock.themeSource).toBe('system')

    bus.emit(Events.SettingsChanged, {
      old: makeSettings('system'),
      updated: makeSettings('dark'),
    })
    expect(nativeThemeMock.themeSource).toBe('dark')

    bus.emit(Events.SettingsChanged, {
      old: makeSettings('dark'),
      updated: makeSettings('light'),
    })
    expect(nativeThemeMock.themeSource).toBe('light')
  })

  it('reports the initial and updated resolved native theme', () => {
    const bus = new EventBus()
    const onResolvedThemeChanged = vi.fn()
    setupNativeThemeSync(
      bus,
      makeSettingsManager('system'),
      onResolvedThemeChanged
    )

    expect(onResolvedThemeChanged).toHaveBeenCalledWith(false)

    nativeThemeMock.shouldUseDarkColors = true
    bus.emit(Events.SettingsChanged, {
      old: makeSettings('system'),
      updated: makeSettings('dark'),
    })
    expect(onResolvedThemeChanged).toHaveBeenLastCalledWith(true)

    const updatedListener = nativeThemeMock.on.mock.calls.find(
      ([event]) => event === 'updated'
    )?.[1] as (() => void) | undefined
    expect(updatedListener).toBeTypeOf('function')

    nativeThemeMock.shouldUseDarkColors = false
    updatedListener?.()
    updatedListener?.()

    expect(onResolvedThemeChanged).toHaveBeenCalledTimes(3)
    expect(onResolvedThemeChanged).toHaveBeenLastCalledWith(false)
  })

  it('ignores SettingsChanged when theme is unchanged', () => {
    const bus = new EventBus()
    setupNativeThemeSync(bus, makeSettingsManager('dark'))
    nativeThemeMock.themeSource = 'system' // simulate external override

    bus.emit(Events.SettingsChanged, {
      old: makeSettings('dark'),
      updated: makeSettings('dark'),
    })
    expect(nativeThemeMock.themeSource).toBe('system')
  })

  it('destroy() unsubscribes from the EventBus', () => {
    const bus = new EventBus()
    const handle = setupNativeThemeSync(bus, makeSettingsManager('system'))
    const updatedListener = nativeThemeMock.on.mock.calls.find(
      ([event]) => event === 'updated'
    )?.[1]
    handle.destroy()

    bus.emit(Events.SettingsChanged, {
      old: makeSettings('system'),
      updated: makeSettings('dark'),
    })
    expect(nativeThemeMock.themeSource).toBe('system')
    expect(nativeThemeMock.off).toHaveBeenCalledWith('updated', updatedListener)
  })
})
