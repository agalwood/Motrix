import type { Plugin } from 'vite'

// The operator-admin catalog belongs to the Server CLI, never to the app UI.
export function appLocaleProjection(
  localeDirectory: string,
  host: 'main' | 'renderer' | 'renderer.web'
): Plugin {
  const prefix = `${localeDirectory.replaceAll('\\', '/')}/`
  return {
    name: `${host}-locale-projection`,
    enforce: 'pre',
    transform(source, id) {
      const file = id.split('?')[0]?.replaceAll('\\', '/')
      if (!file?.startsWith(prefix) || !file.endsWith('.json')) return null
      const catalog = JSON.parse(source) as Record<string, unknown>
      delete catalog.operatorAdmin
      // Setup instructions refer to the machine running the downloader.
      const picker = catalog.mediaPicker as Record<string, unknown> | undefined
      const integrationMedia = (
        catalog.settings as
          | { integration?: { media?: Record<string, unknown> } }
          | undefined
      )?.integration?.media
      // Media settings save feedback describes a different host action in each UI.
      if (host === 'renderer') {
        delete integrationMedia?.restartHint
        // Electron localizes the unavailable media pipeline at the IPC boundary.
        delete integrationMedia?.pipelineUnavailable
      }
      if (host === 'renderer.web') delete integrationMedia?.desktopSavedHint
      if (host === 'renderer') delete picker?.installServerTool
      if (host === 'renderer.web') delete picker?.installTool
      if (host === 'renderer') {
        // The desktop shell sends the localized extraction failure over IPC.
        const errors = catalog.errors as
          | { task?: { create?: Record<string, unknown> } }
          | undefined
        delete errors?.task?.create?.mediaExtractionDisabled
        delete errors?.task?.create?.mediaExtractionFailed
        delete errors?.task?.create?.mediaTaskProxyUnsupported
      }
      if (host === 'renderer')
        return { code: JSON.stringify(catalog), map: null }
      const settings = catalog.settings as Record<string, unknown> | undefined
      const integration = settings?.integration as
        | Record<string, unknown>
        | undefined
      const media = integration?.media as Record<string, unknown> | undefined
      if (host === 'renderer.web') {
        const tool = media?.ytdlp as Record<string, unknown> | undefined
        if (tool)
          for (const key of [
            'description',
            'refresh',
            'pendingPath',
            'binaryPath',
            'binaryPathDesc',
            'binaryPathPlaceholder',
            'manual',
            'pythonUnavailable',
          ])
            delete tool[key]
        return { code: JSON.stringify(catalog), map: null }
      }
      // Tool controls are rendered in the UI; the host retains extraction errors.
      if (media) delete media.ytdlp
      const task = catalog.task as Record<string, unknown> | undefined
      const add = task?.add as Record<string, unknown> | undefined
      // Only the desktop New Task dialog can request page extraction for one task.
      if (add) {
        delete add.parseAsVideo
        delete add.parseAsVideoDesc
      }
      delete catalog.mediaPicker
      // Password settings and their validation are rendered only in the Web UI.
      delete catalog.operatorToken
      const creator = catalog.createTorrent as
        | Record<string, unknown>
        | undefined
      if (creator) catalog.createTorrent = { menuLabel: creator.menuLabel }
      // The renderer owns the recovery settings and the Taiji persistence
      // explanation. Native validation errors live under settings.validation.
      const advanced = settings?.advanced as Record<string, unknown> | undefined
      if (advanced) delete advanced.persistence
      // The Downloads settings dialog renders exclusively in the renderer.
      if (settings) delete settings.downloads
      // Extension settings and pairing prompts are rendered by the shared UI.
      // Native integration prompts and media errors still need their catalogs.
      if (integration) delete integration.browser
      if (add) delete add.duplicate
      const storage = task?.storage as Record<string, unknown> | undefined
      if (task && storage) {
        // Dialogs load their full catalog in the renderer. Keep every key
        // emitted as a host-side error or persisted task diagnostic.
        task.storage = {
          incomplete: storage.incomplete,
          resumeFailed: storage.resumeFailed,
          errors: storage.errors,
        }
      }
      return { code: JSON.stringify(catalog), map: null }
    },
  }
}
