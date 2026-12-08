// 验证 createElectronCapabilityHost 的 Electron 宿主特化装配（共享能力由 core 测试覆盖）。

import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { MockNotification, mockLocateFfmpeg, mockVersionDetectorFactory } =
  vi.hoisted(() => {
    class MockNotification {
      static isSupported = vi.fn(() => true)
      on(_ev: string, _fn: () => void): void {}
      show(): void {}
      close(): void {}
    }

    return {
      MockNotification,
      mockLocateFfmpeg: vi.fn(async () => ({
        available: false,
        binaryPath: null as string | null,
        version: null,
      })),
      mockVersionDetectorFactory: vi.fn(() => async () => ({
        active: null,
        candidates: [],
      })),
    }
  })

vi.mock('electron', () => ({
  Notification: MockNotification,
  app: {
    getPath: vi.fn((_name: string) => tmpdir()),
    getVersion: vi.fn(() => '2.0.0'),
  },
}))

vi.mock('@core/ffmpeg/ffmpeg-locator', () => ({
  locateFfmpeg: mockLocateFfmpeg,
}))

vi.mock('./ffmpeg-detect-electron', () => ({
  makeElectronFfmpegDetect: mockVersionDetectorFactory,
  resolveElectronFfmpegEnvPath: vi.fn(() => null),
}))

import BetterSqlite3 from 'better-sqlite3'
import type { SettingsManager } from '../../core/settings/settings-manager'
import { createElectronCapabilityHost } from './capability-host'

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

describe('createElectronCapabilityHost', () => {
  let db: BetterSqlite3.Database

  beforeEach(() => {
    db = new BetterSqlite3(':memory:')
    MockNotification.isSupported.mockClear()
    mockLocateFfmpeg.mockClear()
    mockVersionDetectorFactory.mockClear()
  })

  afterEach(() => {
    db.close()
  })

  function baseOpts(userDataDir = tmpdir()) {
    return {
      appVersion: '2.0.0',
      hostLanguage: 'en-US' as const,
      db,
      userDataDir,
      pluginsDir: path.join(tmpdir(), 'plugins'),
      settingsManager: makeSettingsManager(),
      configReader: () => ({}),
      secretFieldsFor: () => new Set<string>(),
      manifestCommandIdsFor: () => new Set<string>(),
    }
  }

  it('does not initialize native notification support while wiring capabilities', async () => {
    const host = await createElectronCapabilityHost(baseOpts())
    expect(MockNotification.isSupported).not.toHaveBeenCalled()
    expect(host.appSnapshot().runtime).toBe('electron')
  })

  it('locates FFmpeg without running the version detector at startup', async () => {
    mockLocateFfmpeg.mockResolvedValueOnce({
      available: true,
      binaryPath: '/user-data/binaries/ffmpeg',
      version: null,
    })

    const host = await createElectronCapabilityHost(baseOpts('/user-data'))

    expect(mockLocateFfmpeg).toHaveBeenCalledOnce()
    expect(mockVersionDetectorFactory).not.toHaveBeenCalled()
    expect(host.ffmpeg.available).toBe(true)
    expect(host.ffmpeg.version).toBeUndefined()
  })
})
