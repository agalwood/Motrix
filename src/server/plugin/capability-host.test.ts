// 验证 createServerCapabilityHost 的 Server 宿主特化装配（共享能力由 core 测试覆盖）。

import { createMockSettingsManager } from '@test-utils/core-mocks'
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

  it('wires server runtime with unavailable notify and file-backed secrets', async () => {
    const host = await createServerCapabilityHost({
      appVersion: '2.0.0',
      hostLanguage: 'en-US',
      db,
      userDataDir,
      pluginsDir,
      settingsManager: createMockSettingsManager({
        media: {
          ffmpegBinaryPath: '',
          ffmpegStagingMB: 4096,
          ffmpegOpTimeoutSec: 1800,
        },
      }),
      configReader: () => ({}),
      secretFieldsFor: () => new Set(),
      manifestCommandIdsFor: () => new Set(),
    })

    expect(host.appSnapshot().runtime).toBe('server')
    expect(host.notify.available).toBe(false)
    expect(host.secrets.available()).toBe(true)
  })
})
