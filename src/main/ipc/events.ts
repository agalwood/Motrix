import type { EventBus } from '@core/events/event-bus'
import { subscribeForwardableEvents } from '@core/events/forward-events'
import { Events } from '@shared/protocol/events'
import {
  type MagnetFileSelectionPayload,
  magnetFileSelectionPayloadSchema,
  magnetFileSelectionSettledPayloadSchema,
} from '@shared/schemas/add-task'
import type { AppNotification } from '@shared/types/notification'
import type { RendererIntents } from '../window/renderer-intents'
import type { WindowManager } from '../window/window-manager'

export function setupEventForwarding(
  eventBus: EventBus,
  windowManager: WindowManager,
  offerMagnetSelection: (selection: MagnetFileSelectionPayload) => void,
  getHiddenNotificationKinds: () => readonly string[] = () => [],
  intents?: Pick<RendererIntents, 'deliver' | 'settleMagnetSelection'>
): void {
  subscribeForwardableEvents(eventBus, (channel, args) => {
    // Web clients consume the raw event. On desktop only the queued window
    // intent may hydrate a form, including when a hidden window is prewarmed.
    if (channel === Events.MagnetFileSelection) {
      const parsed = magnetFileSelectionPayloadSchema.safeParse(args[0])
      if (parsed.success) offerMagnetSelection(parsed.data)
      return
    }
    if (channel === Events.MagnetFileSelectionSettled) {
      const settled = magnetFileSelectionSettledPayloadSchema.safeParse(args[0])
      if (settled.success) intents?.settleMagnetSelection(settled.data.taskId)
    }
    // Keep the durable event available to the native OS bridge. Only the
    // Electron renderer's transient presentation is filtered here, using
    // current settings synchronously even before the renderer has loaded.
    if (
      channel === Events.NotificationAdded &&
      getHiddenNotificationKinds().includes((args[0] as AppNotification).kind)
    )
      return
    windowManager.broadcast(channel, ...args)
  })

  // Navigation — only the main window has a React Router,
  // so forward directly instead of broadcasting.
  eventBus.on(
    Events.NavigateTo as Parameters<typeof eventBus.on>[0],
    (...args) => {
      windowManager.show('main')
      if (intents) intents.deliver('main', Events.NavigateTo, args[0])
      else {
        const win = windowManager.get('main')
        if (win && !win.isDestroyed())
          win.webContents.send(Events.NavigateTo, ...args)
      }
    }
  )
}
