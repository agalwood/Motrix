// 验证 createElectronCapabilityHost 的 Electron 宿主特化装配（共享能力由 core 测试覆盖）。

import { tmpdir } from 'node:os'
import path from 'node:path'
import { SettingsManager } from '@core/settings/settings-manager'
import { withTempDir } from '@test-utils/temp-dir'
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

import { createMockSettingsManager } from '@test-utils/core-mocks'
import BetterSqlite3 from 'better-sqlite3'
import { createElectronCapabilityHost } from './capability-host'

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
      settingsManager: createMockSettingsManager({
        media: {
          ffmpegBinaryPath: '',
          ffmpegStagingMB: 4096,
          ffmpegOpTimeoutSec: 1800,
        },
      }),
      manifestFor: () => undefined,
    }
  }

  it('does not initialize native notification support while wiring capabilities', async () => {
    const host = await createElectronCapabilityHost(baseOpts())
    expect(MockNotification.isSupported).not.toHaveBeenCalled()
    expect(host.appSnapshot().runtime).toBe('electron')
  })

  it('reads saved plugin settings and sees later saves in the same resolver', async () => {
    await withTempDir('motrix-plugin-config-', async (dir) => {
      const pluginId = 'test.folder-categories'
      const schema = {
        type: 'object',
        properties: {
          programsPath: { type: 'string', default: 'Programs' },
          videoPath: { type: 'string', default: 'Video' },
        },
      }
      const file = path.join(dir, 'settings.json')
      await new SettingsManager(file).update({
        plugins: {
          [pluginId]: { programsPath: 'program' },
          'other.plugin': { programsPath: 'other' },
        },
      })
      const settingsManager = new SettingsManager(file)
      await settingsManager.load()
      const host = await createElectronCapabilityHost({
        ...baseOpts(dir),
        settingsManager,
        manifestFor: (id) =>
          id === pluginId
            ? { contributes: { configuration: { schema } } }
            : undefined,
      })
      const config = host.configFor(pluginId)
      expect(await config.get('programsPath')).toBe('program')
      expect(await config.getRaw('programsPath')).toBe('program')
      expect(await config.get('videoPath')).toBe('Video')
      expect(await config.getRaw('videoPath')).toBeUndefined()
      expect(await host.configFor('other.plugin').getAll()).toEqual({
        programsPath: 'other',
      })

      await settingsManager.update({
        plugins: { [pluginId]: { programsPath: 'apps' } },
      })
      expect(await config.get('programsPath')).toBe('apps')
      expect(await config.getAll()).toEqual({
        programsPath: 'apps',
        videoPath: 'Video',
      })
      await settingsManager.removePluginConfig(pluginId)
      expect(await config.get('programsPath')).toBe('Programs')
      expect(await config.getRaw('programsPath')).toBeUndefined()
    })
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
