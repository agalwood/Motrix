// 验证 createServerCapabilityHost 的 Server 宿主特化装配（共享能力由 core 测试覆盖）。

import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./ffmpeg-detect-server', () => ({
  makeServerFfmpegDetect: vi.fn(() => async () => ({
    active: null,
    candidates: [],
  })),
}))

import BetterSqlite3 from 'better-sqlite3'
import type { SettingsManager } from '../../core/settings/settings-manager'
import { createServerCapabilityHost } from './capability-host'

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
    `motrix-cap-host-server-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
  )
  mkdirSync(dir, { recursive: true })
  return dir
}

describe('createServerCapabilityHost', () => {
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

  it('wires server runtime with unavailable notify and file-backed secrets', async () => {
    const host = await createServerCapabilityHost({
      appVersion: '2.0.0',
      hostLanguage: 'en-US',
      db,
      userDataDir,
      pluginsDir,
      settingsManager: makeSettingsManager(),
      configReader: () => ({}),
      secretFieldsFor: () => new Set(),
      manifestCommandIdsFor: () => new Set(),
    })

    expect(host.appSnapshot().runtime).toBe('server')
    expect(host.notify.available).toBe(false)
    expect(host.secrets.available()).toBe(true)
  })
})
