import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { EventBus } from '@core/events/event-bus'
import { getLogger } from '@core/logger'
import type { SettingsManager } from '@core/settings/settings-manager'
import { RunMode } from '@shared/constants'
import { Events } from '@shared/protocol/events'
import { resolveByteUnitSystem } from '@shared/schemas/byte-unit-system'
import type { AppSettings } from '@shared/types/settings'
import { app, Menu, nativeTheme, systemPreferences, Tray } from 'electron'
import { i18n } from '../lib/i18n'
import type { MenuManager } from '../menu/menu-manager'
import { resolveDesktopBackgroundPolicy } from './desktop-background-policy'
import type { createProtocolManager } from './protocol-manager'
import type { TrayIconProvider } from './tray-icon'
import { createIconProvider } from './tray-icon'
import type { SpeedometerHandle } from './tray-speedometer'
import { createSpeedometer } from './tray-speedometer'

// NOTE: logger is created inside setupTray(), not at module scope.
// Module-scope getLogger() runs before initLogger() and would only
// write to stdout (invisible in packaged apps).

// Keep this value stable: macOS uses it to restore the tray item's position
// between launches.
const MACOS_TRAY_GUID = '493f17b6-d4ac-48d3-8723-c3ac490b14cf'
const MACOS_TRAY_POSITION_KEY = `NSStatusItem Preferred Position ${MACOS_TRAY_GUID}`

// Windows and Linux bind the tray context menu natively so right-click and
// keyboard activation still work when no application window is focused.
function applyMenuToTray(tray: Tray, menu: Menu): void {
  if (process.platform !== 'darwin') {
    tray.setContextMenu(menu)
  }
}

function rebuildDockMenu(): void {
  if (process.platform !== 'darwin' || !app.dock) return
  app.dock.setMenu(
    Menu.buildFromTemplate([
      {
        label: i18n.t('menu.app.clearRecentDownloads'),
        click: () => app.clearRecentDocuments(),
      },
    ])
  )
}

export interface TrayDeps {
  eventBus: EventBus
  settingsManager: SettingsManager
  menuManager: MenuManager
  protocolManager: ReturnType<typeof createProtocolManager>
  extraResourceDir: string
  toggleMainWindow: () => void
}

export interface TrayHandle {
  prepareForQuit(): void
  destroy(): void
}

export function setupTray(deps: TrayDeps): TrayHandle {
  const log = getLogger('tray')
  const {
    eventBus,
    settingsManager,
    menuManager,
    protocolManager,
    extraResourceDir,
    toggleMainWindow,
  } = deps

  // Resolve asset paths — all tray assets live in extra/tray/
  const trayAssetDir = path.join(extraResourceDir, 'tray')
  const svgPath = path.join(trayAssetDir, 'tray.svg')

  // State
  let tray: Tray | null = null
  let iconProvider: TrayIconProvider | null = null
  let speedometer: SpeedometerHandle | null = null
  let offTrayRebuilt: (() => void) | null = null
  const onLanguageChanged = (): void => rebuildDockMenu()
  let isActive = false
  let isDisposed = false

  // ─── Icon SVG content (for speedometer) ─────────────────

  let iconSvgContent: string | null = null
  function getIconSvg(): string {
    if (!iconSvgContent) {
      iconSvgContent = readFileSync(svgPath, 'utf-8')
      iconSvgContent = iconSvgContent.replace(/fill="[^"]*"/g, 'fill="black"')
    }
    return iconSvgContent
  }

  // ─── Create / Destroy ───────────────────────────────────

  async function createTray() {
    if (tray || isDisposed) return
    log.info('creating tray')

    const nextIconProvider = createIconProvider(
      svgPath,
      trayAssetDir,
      () => settingsManager.getApp().trayIconColor
    )
    await nextIconProvider.init()
    if (isDisposed) return
    iconProvider = nextIconProvider

    const icon = iconProvider.getIcon(isActive)
    tray =
      process.platform === 'darwin'
        ? new Tray(icon, MACOS_TRAY_GUID)
        : new Tray(icon)

    if (process.platform !== 'darwin') {
      tray.setToolTip('Motrix')
    }

    // macOS: speedometer
    if (process.platform === 'darwin') {
      speedometer = createSpeedometer(() => tray, getIconSvg(), trayAssetDir)
      speedometer.setUnitSystem(
        resolveByteUnitSystem(
          settingsManager.getApp().byteUnitSystem,
          process.platform
        )
      )
      speedometer.setEnabled(settingsManager.getApp().traySpeedometer)
    }

    // Menu
    let currentMenu = menuManager.getTrayMenu()
    if (currentMenu) applyMenuToTray(tray, currentMenu)

    offTrayRebuilt = menuManager.onTrayRebuilt((newMenu) => {
      currentMenu = newMenu
      if (tray) applyMenuToTray(tray, newMenu)
    })

    // Events
    tray.on('click', () => {
      if (process.platform !== 'darwin') {
        toggleMainWindow()
        return
      }

      if (currentMenu) tray?.popUpContextMenu(currentMenu)
    })

    // Windows and Linux delegate context-menu opening to setContextMenu above;
    // macOS opens the menu manually to coexist with custom tray interactions.
    if (process.platform === 'darwin') {
      tray.on('right-click', () => {
        if (currentMenu) tray?.popUpContextMenu(currentMenu)
      })
    }

    // macOS: ignore double-click, enable drop
    if (process.platform === 'darwin') {
      tray.setIgnoreDoubleClickEvents(true)

      tray.on('drop-files', (_event, files) => {
        for (const file of files) {
          if (file.toLowerCase().endsWith('.torrent')) {
            protocolManager.handleTorrentFile(file)
          }
        }
      })

      tray.on('drop-text', (_event, text) => {
        protocolManager.handle(text)
      })
    }

    log.info('tray created')
  }

  function detachTrayBindings() {
    offTrayRebuilt?.()
    offTrayRebuilt = null

    speedometer?.destroy()
    speedometer = null

    tray?.removeAllListeners()
  }

  function destroyTray({ preservePosition = false } = {}) {
    if (!tray) return
    log.info('destroying tray')

    const savedPosition =
      preservePosition && process.platform === 'darwin'
        ? systemPreferences.getUserDefault(MACOS_TRAY_POSITION_KEY, 'double')
        : null

    detachTrayBindings()
    tray.destroy()
    tray = null
    iconProvider = null

    if (savedPosition !== null && Number.isFinite(savedPosition)) {
      // AppKit removes this preference together with the NSStatusItem. Restore
      // it so switching through Dock-only mode does not forget the user's slot.
      systemPreferences.setUserDefault(
        MACOS_TRAY_POSITION_KEY,
        'double',
        savedPosition
      )
    }
  }

  // ─── Dock Visibility (macOS only) ───────────────────────

  function syncDockVisibility(mode: RunMode): void {
    if (process.platform !== 'darwin') return

    if (mode === RunMode.TrayOnly) {
      app.dock?.hide()
    } else {
      app.dock?.show()
    }
  }

  // ─── EventBus Listeners ─────────────────────────────────

  async function refreshTrayIcon() {
    const currentTray = tray
    const currentProvider = iconProvider
    if (!currentTray || !currentProvider) return

    try {
      // Reload both states without clearing icons that other events may still use.
      await currentProvider.init()
      if (tray !== currentTray || iconProvider !== currentProvider) return
      currentTray.setImage(currentProvider.getIcon(isActive))
    } catch (err) {
      log.error({ err }, 'tray icon refresh failed')
    }
  }

  async function onNativeThemeUpdated() {
    if (settingsManager.getApp().trayIconColor !== 'auto') return
    await refreshTrayIcon()
  }

  function onSettingsChanged(payload: unknown) {
    const { old: oldSettings, updated } = payload as {
      old: AppSettings
      updated: AppSettings
    }

    // Run mode and lightweight mode jointly decide whether a tray reopen
    // surface is required.
    if (
      oldSettings.app.runMode !== updated.app.runMode ||
      oldSettings.app.lightweightMode !== updated.app.lightweightMode
    ) {
      const newMode = updated.app.runMode
      const policy = resolveDesktopBackgroundPolicy({
        lightweightMode: updated.app.lightweightMode,
        platform: process.platform,
        runMode: newMode,
      })
      log.info(
        {
          keepTray: policy.keepTray,
          lightweightMode: updated.app.lightweightMode,
          runMode: newMode,
        },
        'desktop background policy changed'
      )

      if (policy.keepTray && !tray) {
        createTray().catch((err) => log.error({ err }, 'tray creation failed'))
      } else if (!policy.keepTray) {
        destroyTray({ preservePosition: true })
      }
      if (oldSettings.app.runMode !== newMode) {
        syncDockVisibility(newMode)
      }
    }

    if (oldSettings.app.byteUnitSystem !== updated.app.byteUnitSystem) {
      speedometer?.setUnitSystem(
        resolveByteUnitSystem(updated.app.byteUnitSystem, process.platform)
      )
    }

    if (
      process.platform === 'linux' &&
      oldSettings.app.trayIconColor !== updated.app.trayIconColor
    ) {
      void refreshTrayIcon()
    }

    // Only macOS renders a speedometer in place of the static icon.
    if (
      process.platform === 'darwin' &&
      oldSettings.app.traySpeedometer !== updated.app.traySpeedometer
    ) {
      speedometer?.setEnabled(updated.app.traySpeedometer)
      if (!updated.app.traySpeedometer && tray && iconProvider) {
        // Revert to static icon
        tray.setImage(iconProvider.getIcon(isActive))
      }
    }
  }

  function onEngineActiveChanged(active: unknown) {
    isActive = active as boolean
    const usesSpeedometer =
      process.platform === 'darwin' && settingsManager.getApp().traySpeedometer
    if (tray && iconProvider && !usesSpeedometer) {
      tray.setImage(iconProvider.getIcon(isActive))
    }
  }

  function onStatsUpdated(stats: unknown) {
    const { totalUploadSpeed, totalDownloadSpeed } = stats as {
      totalUploadSpeed: number
      totalDownloadSpeed: number
    }
    speedometer?.onSpeedChange(totalUploadSpeed, totalDownloadSpeed)
  }

  // ─── Init ───────────────────────────────────────────────

  const appSettings = settingsManager.getApp()
  const runMode = appSettings.runMode
  const policy = resolveDesktopBackgroundPolicy({
    lightweightMode: appSettings.lightweightMode,
    platform: process.platform,
    runMode,
  })

  rebuildDockMenu()
  i18n.on('languageChanged', onLanguageChanged)

  if (policy.keepTray) {
    createTray().catch((err) => log.error({ err }, 'tray creation failed'))
  }
  syncDockVisibility(runMode)

  // Subscribe to events
  eventBus.on(Events.SettingsChanged, onSettingsChanged)
  eventBus.on(Events.EngineActiveChanged, onEngineActiveChanged)
  eventBus.on(Events.StatsUpdated, onStatsUpdated)
  if (process.platform === 'linux') {
    nativeTheme.on('updated', onNativeThemeUpdated)
  }

  log.info({ keepTray: policy.keepTray, runMode }, 'tray setup complete')

  // ─── Handle ─────────────────────────────────────────────

  function unsubscribe() {
    eventBus.off(Events.SettingsChanged, onSettingsChanged)
    eventBus.off(Events.EngineActiveChanged, onEngineActiveChanged)
    eventBus.off(Events.StatsUpdated, onStatsUpdated)
    if (process.platform === 'linux') {
      nativeTheme.off('updated', onNativeThemeUpdated)
    }
    i18n.off('languageChanged', onLanguageChanged)
  }

  return {
    prepareForQuit() {
      isDisposed = true
      unsubscribe()
      if (process.platform === 'darwin') {
        // Removing an NSStatusItem deletes its saved preferred-position entry.
        // Keep the native item alive until AppKit terminates the process.
        detachTrayBindings()
        log.info('tray retained until process exit')
      } else {
        destroyTray()
      }
    },
    destroy() {
      isDisposed = true
      unsubscribe()
      destroyTray()
      log.info('tray destroyed')
    },
  }
}
