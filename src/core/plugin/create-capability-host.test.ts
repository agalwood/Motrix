// 验证 createBaseCapabilityHost 装配的共享能力面。

import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettingsManager } from '../settings/settings-manager'
import { FsStorageCapabilityHost } from './capabilities/fs-storage'
import { HttpCapabilityHost } from './capabilities/http'
import { CookieJar } from './capabilities/http-cookies'
import { UnavailableNotifyHost } from './capabilities/notify'
import { createBaseCapabilityHost } from './create-capability-host'

const TEST_SEED = 'a'.repeat(64)

function makeSettingsManager(): SettingsManager {
  return {
    get: () => ({
      media: {
        ffmpegBinaryPath: '',
        ffmpegStagingMB: 4096,
        ffmpegOpTimeoutSec: 1800,
      },
    }),
  } as unknown as SettingsManager
}

function makeTmpDir(): string {
  const dir = path.join(
    tmpdir(),
    `motrix-base-cap-host-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
  )
  mkdirSync(dir, { recursive: true })
  return dir
}

const stubNotify = new UnavailableNotifyHost()

describe('createBaseCapabilityHost', () => {
  let db: BetterSqlite3.Database
  let userDataDir: string
  let pluginsDir: string

  beforeEach(() => {
    db = new BetterSqlite3(':memory:')
    userDataDir = makeTmpDir()
    pluginsDir = makeTmpDir()
    process.env.MOTRIX_SECRETS_SEED = TEST_SEED
  })

  afterEach(() => {
    db.close()
    rmSync(userDataDir, { recursive: true, force: true })
    rmSync(pluginsDir, { recursive: true, force: true })
    delete process.env.MOTRIX_SECRETS_SEED
  })

  function buildHost(
    overrides: Partial<Parameters<typeof createBaseCapabilityHost>[0]> = {}
  ) {
    return createBaseCapabilityHost({
      appVersion: '2.0.0',
      hostLanguage: 'en-US',
      db,
      userDataDir,
      pluginsDir,
      settingsManager: makeSettingsManager(),
      configReader: () => ({}),
      secretFieldsFor: () => new Set(),
      manifestCommandIdsFor: () => new Set(),
      runtime: 'server',
      notify: stubNotify,
      ffmpegDetect: { available: false },
      ...overrides,
    })
  }

  it('wires all Plan A and Plan B shared capabilities', async () => {
    const host = await buildHost()

    expect(host.http).toBeInstanceOf(HttpCapabilityHost)
    expect(host.storage).toBeDefined()
    expect(host.fsStorageFor('a')).toBeInstanceOf(FsStorageCapabilityHost)
    expect(host.cookieJarFor('a')).toBeInstanceOf(CookieJar)
    expect(host.secrets.available()).toBe(true)

    const bytes = host.crypto.randomBytes(8)
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(bytes.byteLength).toBe(8)

    expect(host.createLog).toBeTypeOf('function')
    expect(host.getTail).toBeTypeOf('function')
    expect(host.releaseLog).toBeTypeOf('function')
    expect(host.closeLogs).toBeTypeOf('function')
    expect(host.appSnapshot).toBeTypeOf('function')
    expect(host.i18nSnapshot).toBeTypeOf('function')
    expect(host.setLocale).toBeTypeOf('function')
    expect(host.onLocaleChange).toBeTypeOf('function')
    expect(host.flush).toBeTypeOf('function')
  })

  it('keeps app and plugin i18n snapshots synced with live locale changes', async () => {
    const host = await buildHost({
      runtime: 'electron',
      localeSnapshotFor: () => ({
        currentDict: { greeting: '你好' },
        fallbackDict: { greeting: 'Hello' },
      }),
    })
    const changed = vi.fn()
    const unsubscribe = host.onLocaleChange(changed)

    host.setLocale('zh-CN')

    expect(changed).toHaveBeenCalledWith('zh-CN')
    expect(host.appSnapshot()).toMatchObject({
      runtime: 'electron',
      platform: process.platform,
      arch: process.arch,
      locale: 'zh-CN',
    })
    expect(host.i18nSnapshot('alice.demo')).toEqual({
      language: 'zh-CN',
      dir: 'ltr',
      currentDict: { greeting: '你好' },
      fallbackDict: { greeting: 'Hello' },
    })
    unsubscribe()
  })
})
