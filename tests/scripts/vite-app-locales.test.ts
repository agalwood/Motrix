import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { appLocaleProjection } from '../../scripts/vite-app-locales'

describe('desktop main locale projection', () => {
  const root = path.resolve(import.meta.dirname, '../../src/shared/locales')
  const plugin = appLocaleProjection(root, 'main')
  const transform = plugin.transform as (
    source: string,
    id: string
  ) => { code: string } | null

  it('omits non-main UI catalogs while preserving host errors in every locale', () => {
    for (const file of readdirSync(root).filter((name) =>
      name.endsWith('.json')
    )) {
      const source = readFileSync(path.join(root, file), 'utf8')
      const original = JSON.parse(source)
      expect(original.operatorAdmin).toBeDefined()
      expect(original.errors.task.create.mediaExtractionFailed).toBeTruthy()
      const result = JSON.parse(transform(source, path.join(root, file))!.code)
      expect(result.operatorAdmin).toBeUndefined()
      expect(result.operatorToken).toBeUndefined()
      expect(result.settings.integration.browser).toBeUndefined()
      expect(result.settings.integration.fnos).toBeUndefined()
      expect(result.settings.integration.media.ytdlp).toBeUndefined()
      expect(result.settings.downloads).toBeUndefined()
      expect(result.task.add.duplicate).toBeUndefined()
      expect(result.task.storage).toEqual({
        incomplete: original.task.storage.incomplete,
        resumeFailed: original.task.storage.resumeFailed,
        errors: original.task.storage.errors,
      })
      delete original.operatorAdmin
      delete original.mediaPicker
      delete original.operatorToken
      original.createTorrent = { menuLabel: original.createTorrent.menuLabel }
      delete original.settings.integration.browser
      delete original.settings.integration.fnos
      delete original.settings.integration.media.ytdlp
      delete original.settings.downloads
      delete original.task.add.duplicate
      delete original.task.add.parseAsVideo
      delete original.task.add.parseAsVideoDesc
      original.task.storage = {
        incomplete: original.task.storage.incomplete,
        resumeFailed: original.task.storage.resumeFailed,
        errors: original.task.storage.errors,
      }
      expect(result).toEqual(original)
      // The source catalogs, consumed by renderer and Server, stay complete.
      expect(
        JSON.parse(source).settings.integration.browser.profile
      ).toBeDefined()
      expect(
        JSON.parse(source).settings.integration.browser.pairToast
      ).toBeDefined()
      expect(JSON.parse(source).task.storage.move).toBeDefined()
      expect(JSON.parse(source).task.add.duplicate).toBeDefined()
    }
  })

  it.each(['renderer', 'renderer.web'] as const)(
    'keeps the full creator UI and ships only applicable media settings to %s',
    (host) => {
      const renderer = appLocaleProjection(root, host)
        .transform as typeof transform
      const file = path.join(root, 'en-US.json')
      const source = readFileSync(file, 'utf8')
      const projected = JSON.parse(renderer(source, file)!.code)
      const original = JSON.parse(source)
      delete original.operatorAdmin
      delete original.settings.integration.media[
        host === 'renderer' ? 'restartHint' : 'desktopSavedHint'
      ]
      delete original.mediaPicker[
        host === 'renderer' ? 'installServerTool' : 'installTool'
      ]
      if (host === 'renderer') {
        delete original.settings.integration.fnos
        delete original.settings.integration.media.pipelineUnavailable
        delete original.errors.task.create.mediaExtractionDisabled
        delete original.errors.task.create.mediaExtractionFailed
        delete original.errors.task.create.mediaTaskProxyUnsupported
      }
      expect(original.settings.integration.media.ytdlp.title).toBeTruthy()
      expect(original.task.add.parseAsVideo).toBeTruthy()
      expect(original.task.add.parseAsVideoDesc).toBeTruthy()
      if (host === 'renderer.web') {
        expect(projected.settings.integration.fnos.setup).toBeTruthy()
        const controls = original.settings.integration.media.ytdlp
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
          delete controls[key]
      }
      expect(projected).toEqual(original)
      expect(projected.createTorrent.seedAfter).toBeTruthy()
      expect(projected.settings.downloads.openingView).toBeTruthy()
      expect(projected.operatorToken).toEqual(original.operatorToken)
    }
  )

  it('leaves unrelated JSON and scripts unchanged', () => {
    expect(transform('{}', path.join(root, '../schemas/test.json'))).toBeNull()
    expect(
      transform('export default {}', path.join(root, 'test.ts'))
    ).toBeNull()
  })

  it('recognizes Windows module paths with Vite query suffixes', () => {
    const windowsPlugin = appLocaleProjection(
      'C:\\app\\src\\shared\\locales',
      'main'
    )
    const windowsTransform = windowsPlugin.transform as typeof transform
    expect(
      JSON.parse(
        windowsTransform(
          '{"operatorAdmin":{},"settings":{"x":"y"}}',
          'C:\\app\\src\\shared\\locales\\en-US.json?import'
        )!.code
      )
    ).toEqual({ settings: { x: 'y' } })
  })
})
