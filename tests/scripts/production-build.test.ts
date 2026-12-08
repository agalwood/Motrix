import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { SUPPORTED_LOCALE_CODES } from '@shared/constants/locales'
import { beforeAll, describe, expect, it } from 'vitest'

const MIB = 1024 * 1024
const ROOT = path.resolve(import.meta.dirname, '../..')
const TARGETS = [
  // Keep the 2 MiB startup ceiling and bound the complete lazy-loaded output.
  // The desktop handoff journal and recovery handlers add 13 KiB of JS.
  { name: 'main', initial: 2 * MIB, total: 5.5 * MIB + 28 * 1024 },
  { name: 'preload', initial: 80 * 1024, total: 80 * 1024 },
  { name: 'worker', initial: 48 * 1024, total: 48 * 1024 },
  // Native NAS strings in all 26 catalogs add ~60 KiB; the Web-only settings
  // dialog stays lazy and is excluded from Electron. Startup ceilings are unchanged.
  // React Flow 13's compiled call graph adds ~65 KiB (~26 KiB gzip), entirely
  // in lazy chunks. Reserve a further 64 KiB; retain the startup ceiling.
  // 依赖升级（recharts、i18next、react-router、elkjs 等）使懒加载总包增加约 25 KiB，启动体积上限保持不变。
  // Desktop yt-dlp controls and extraction diagnostics in 26 locales add 43 KiB.
  // The inline media preview and tool setup guidance share the existing budgets across 26 locales.
  // The Swedish catalog adds 149 KiB to each renderer, all loaded on demand.
  { name: 'renderer', initial: 2.75 * MIB, total: 8 * MIB + 400 * 1024 },
  // The lazy DSM storage recovery page and its localized controls add 9 KiB.
  // Server shares the picker and format settings (8.67 MB total); retain the startup ceiling.
  { name: 'renderer.web', initial: 2.75 * MIB, total: 8 * MIB + 440 * 1024 },
  // The shared operation runtime brings total server JS to ~5.01 MiB.
  { name: 'server', initial: 2 * MIB, total: 5.25 * MIB },
]

interface BundleMetrics {
  copiesPublicAssets: boolean
  totalBytes: number
  initialBytes: number
  initialChunks: number
  sourceMaps: number
  initialLocales: string[]
  bundledLocales: string[]
  bundledOperatorAdmin: boolean
  initialElk: boolean
  bundledElk: boolean
  javascriptAssetBytes: number
  javascriptAssetCount: number
}

let report: Record<string, BundleMetrics>
beforeAll(() => {
  // Vite respects an inherited NODE_ENV=test even in production mode. Build in
  // a separate process so these assertions exercise shipped React, not dev React.
  report = JSON.parse(
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts/measure-production-bundles.mjs')],
      {
        cwd: ROOT,
        env: { ...process.env, NODE_ENV: 'production' },
        encoding: 'utf8',
        maxBuffer: MIB,
        timeout: 60_000,
      }
    )
  )
}, 65_000)

describe('production bundle loading and size contracts', () => {
  it.each(TARGETS)(
    '$name keeps deferred resources out of startup and fits its JS budgets',
    (target) => {
      const result = report[target.name]
      expect(result.copiesPublicAssets).toBe(target.name.startsWith('renderer'))
      expect(result.initialChunks).toBeGreaterThan(0)
      expect(result.initialBytes).toBeLessThanOrEqual(target.initial)
      expect(result.totalBytes).toBeLessThanOrEqual(target.total)
      expect(result.sourceMaps).toBe(0)
      if (target.name === 'main')
        expect(result.bundledOperatorAdmin).toBe(false)
      if (
        ['main', 'server', 'renderer', 'renderer.web'].includes(target.name)
      ) {
        expect(result.initialLocales).toEqual(['en-US', 'zh-CN'])
        expect(result.bundledLocales).toEqual(
          [...SUPPORTED_LOCALE_CODES].sort()
        )
      }
      if (target.name.startsWith('renderer')) {
        expect(result.initialElk).toBe(false)
        expect(result.bundledElk).toBe(true)
        expect(result.javascriptAssetCount).toBe(1)
        expect(result.javascriptAssetBytes).toBeGreaterThan(MIB)
        expect(result.totalBytes).toBeGreaterThan(
          result.initialBytes + result.javascriptAssetBytes
        )
      }
    }
  )
})
