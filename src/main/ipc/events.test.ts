import { EventBus } from '@core/events/event-bus'
import { Events } from '@shared/protocol/events'
import {
  getHiddenNotificationKinds,
  NotificationKinds,
} from '@shared/types/notification'
import { describe, expect, it, vi } from 'vitest'
import type { WindowManager } from '../window/window-manager'
import { setupEventForwarding } from './events'

function createFakeWindow(isDestroyed = false, isLoading = false) {
  return {
    isDestroyed: vi.fn(() => isDestroyed),
    webContents: {
      send: vi.fn(),
      isLoading: vi.fn(() => isLoading),
      once: vi.fn(),
    },
  }
}

function createWindowManager(
  mainWin: ReturnType<typeof createFakeWindow> | null = null,
  addTaskWin: ReturnType<typeof createFakeWindow> | null = null
): WindowManager {
  return {
    get: vi.fn((id: string) => {
      if (id === 'main') return mainWin
      if (id === 'add-task') return addTaskWin
      return null
    }),
    broadcast: vi.fn(),
    open: vi.fn(),
    show: vi.fn(),
    close: vi.fn(),
    getAllWindows: vi.fn(() => []),
    getWindowIdBySender: vi.fn(),
    precreate: vi.fn(),
  } as unknown as WindowManager
}

describe('setupEventForwarding', () => {
  it('silences only hidden task events in renderers while preserving native subscribers and live preference changes', () => {
    const eventBus = new EventBus()
    const wm = createWindowManager()
    const preferences = {
      notifyInAppOnComplete: false,
      notifyInAppOnError: false,
    }
    setupEventForwarding(eventBus, wm, vi.fn(), () =>
      getHiddenNotificationKinds(preferences)
    )
    const nativeSubscriber = vi.fn()
    eventBus.on(Events.NotificationAdded, nativeSubscriber)
    for (const kind of [
      NotificationKinds.TaskComplete,
      NotificationKinds.TaskError,
    ]) {
      eventBus.emit(Events.NotificationAdded, { kind })
    }
    expect(wm.broadcast).not.toHaveBeenCalled()
    expect(nativeSubscriber).toHaveBeenCalledTimes(2)
    for (const kind of [
      NotificationKinds.EngineFailure,
      NotificationKinds.EngineCompatibility,
      'unknown-alert',
    ]) {
      eventBus.emit(Events.NotificationAdded, { kind })
      expect(wm.broadcast).toHaveBeenCalledWith(Events.NotificationAdded, {
        kind,
      })
    }
    eventBus.emit(Events.NotificationsChanged)
    expect(wm.broadcast).toHaveBeenCalledWith(Events.NotificationsChanged)
    preferences.notifyInAppOnError = true
    eventBus.emit(Events.NotificationAdded, {
      kind: NotificationKinds.TaskError,
    })
    expect(wm.broadcast).toHaveBeenLastCalledWith(Events.NotificationAdded, {
      kind: NotificationKinds.TaskError,
    })
  })

  it('broadcasts locale changes to every managed window', () => {
    const eventBus = new EventBus()
    const wm = createWindowManager()

    setupEventForwarding(eventBus, wm, vi.fn())
    eventBus.emit(Events.LocaleChanged, { language: 'zh-CN' })

    expect(wm.broadcast).toHaveBeenCalledWith(Events.LocaleChanged, {
      language: 'zh-CN',
    })
  })

  describe('NavigateTo', () => {
    it('shows main and forwards NavigateTo when its renderer is loaded', () => {
      vi.useFakeTimers()
      const eventBus = new EventBus()
      const mainWin = createFakeWindow(false, false)
      const wm = createWindowManager(mainWin)

      setupEventForwarding(eventBus, wm, vi.fn())
      eventBus.emit(
        Events.NavigateTo as Parameters<typeof eventBus.emit>[0],
        '/settings'
      )

      expect(wm.show).toHaveBeenCalledWith('main')
      vi.advanceTimersByTime(100)
      expect(mainWin.webContents.send).toHaveBeenCalledExactlyOnceWith(
        Events.NavigateTo,
        '/settings'
      )
      vi.useRealTimers()
    })

    it('shows main but tolerates a legal gate that leaves it unavailable', () => {
      const eventBus = new EventBus()
      const wm = createWindowManager(null)

      setupEventForwarding(eventBus, wm, vi.fn())

      expect(() => {
        eventBus.emit(
          Events.NavigateTo as Parameters<typeof eventBus.emit>[0],
          '/settings'
        )
      }).not.toThrow()
      expect(wm.show).toHaveBeenCalledWith('main')
    })

    it('does not send NavigateTo when main window is destroyed', () => {
      const eventBus = new EventBus()
      const mainWin = createFakeWindow(true)
      const wm = createWindowManager(mainWin)

      setupEventForwarding(eventBus, wm, vi.fn())
      eventBus.emit(
        Events.NavigateTo as Parameters<typeof eventBus.emit>[0],
        '/settings'
      )

      expect(wm.show).toHaveBeenCalledWith('main')
      expect(mainWin.webContents.send).not.toHaveBeenCalled()
    })

    it('delegates cold navigation to the consumer readiness coordinator', () => {
      const eventBus = new EventBus()
      const mainWin = createFakeWindow(false, true)
      const wm = createWindowManager(mainWin)
      const deliver = vi.fn()
      setupEventForwarding(eventBus, wm, vi.fn(), () => [], {
        deliver,
        settleMagnetSelection: vi.fn(),
      })
      eventBus.emit(Events.NavigateTo, '/downloads/all')
      expect(deliver).toHaveBeenCalledWith(
        'main',
        Events.NavigateTo,
        '/downloads/all'
      )
      expect(mainWin.webContents.send).not.toHaveBeenCalled()
    })
  })

  it('offers each valid metadata event to the desktop picker queue', () => {
    const eventBus = new EventBus()
    const offer = vi.fn()
    const windows = createWindowManager()
    setupEventForwarding(eventBus, windows, offer)
    const selection = {
      taskId: 'first',
      magnetUri: 'magnet:?xt=urn:btih:x',
      meta: { name: 'file', infoHash: 'a'.repeat(40), totalSize: 1, files: [] },
      torrentBase64: 'YQ==',
      saveDir: '/downloads',
    }
    eventBus.emit(Events.MagnetFileSelection, {})
    eventBus.emit(Events.MagnetFileSelection, selection)
    expect(offer).toHaveBeenCalledExactlyOnceWith(selection)
    expect(windows.broadcast).not.toHaveBeenCalled()
  })
})
