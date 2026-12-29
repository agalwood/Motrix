// 验证 createServerCapabilityHost 的 Server 宿主特化装配（共享能力由 core 测试覆盖）。

import path from 'node:path'
import { SettingsManager } from '@core/settings/settings-manager'
import { createTempDirTracker } from '@test-utils/temp-dir'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./ffmpeg-detect-server', () => ({
  makeServerFfmpegDetect: vi.fn(() => async () => ({
    active: null,
    candidates: [],
  })),
}))

import BetterSqlite3 from 'better-sqlite3'
import { createServerCapabilityHost } from './capability-host'

const TEST_SEED = 'a'.repeat(64)

describe('createServerCapabilityHost', () => {
  const tempDirs = createTempDirTracker('motrix-cap-host-server-test-')
  let db: BetterSqlite3.Database
  let userDataDir: string
  let pluginsDir: string

  beforeEach(async () => {
    db = new BetterSqlite3(':memory:')
    userDataDir = await tempDirs.create()
    pluginsDir = await tempDirs.create()
    process.env.MOTRIX_SECRETS_SEED = TEST_SEED
  })

  afterEach(async () => {
    db.close()
    await tempDirs.cleanup()
    delete process.env.MOTRIX_SECRETS_SEED
  })

  function baseOpts() {
    return {
      appVersion: '2.0.0',
      hostLanguage: 'en-US' as const,
      db,
      userDataDir,
      pluginsDir,
      settingsManager: new SettingsManager(
        path.join(userDataDir, 'settings.json')
      ),
      manifestFor: () => undefined,
    }
  }

  it('wires server runtime with unavailable notify and file-backed secrets', async () => {
    const host = await createServerCapabilityHost(baseOpts())
    expect(host.appSnapshot().runtime).toBe('server')
    expect(host.notify.available).toBe(false)
    expect(host.secrets.available()).toBe(true)
  })

  it('decrypts only stored secrets and leaves raw values and defaults intact', async () => {
    const opts = baseOpts()
    const schema = {
      type: 'object',
      properties: {
        token: { type: 'string', secret: true, default: '' },
        enabled: { type: 'boolean', default: false },
      },
    }
    const host = await createServerCapabilityHost({
      ...opts,
      manifestFor: () => ({ contributes: { configuration: { schema } } }),
    })
    const config = host.configFor('test.plugin')
    expect(await config.get('token')).toBe('')
    expect(await config.getAll()).toEqual({ token: '', enabled: false })
    const encrypted = await host.secrets.encrypt('example')
    await opts.settingsManager.update({
      plugins: { 'test.plugin': { token: encrypted } },
    })
    expect(await config.get('token')).toBe('example')
    expect(await config.getAll()).toEqual({ token: 'example', enabled: false })
    expect(await config.getRaw('token')).toBe(encrypted)
  })
})
