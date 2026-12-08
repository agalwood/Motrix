import { getFfmpegInstallStatus } from '@core/ffmpeg/verified-install'
import { NotificationCenter } from '@core/notifications/notification-center'
import { FfmpegCapabilityHost } from '@core/plugin/capabilities/ffmpeg'
import { MotrixDatabase } from '@core/session/motrix-database'
import { Queries } from '@shared/protocol/queries'
import { generalSettingsSnapshot } from '@test-utils/general-settings'
import { makeDownloadTask } from '@test-utils/task'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeServerFfmpegDetect } from '../plugin/ffmpeg-detect-server'
import { buildServerQueryHandlers, type ServerQueryContext } from './queries'

vi.mock('../plugin/ffmpeg-detect-server', () => ({
  makeServerFfmpegDetect: vi.fn(() => async () => ({
    active: null,
    candidates: [],
  })),
}))

vi.mock('@core/ffmpeg/verified-install', () => ({
  getFfmpegInstallStatus: vi.fn(),
}))

function makeCtx(over: Record<string, unknown> = {}) {
  return {
    taskManager: { getAll: vi.fn(() => []), getById: vi.fn() },
    statsAggregator: { getStats: vi.fn() },
    speedHistoryStore: { snapshot: vi.fn(() => []) },
    transferStats: { snapshot: vi.fn() },
    taskActivityService: { snapshot: vi.fn() },
    taskSpeedHistoryStore: { snapshot: vi.fn(() => []) },
    taskInspectorActivityRuntime: { snapshot: vi.fn() },
    supervisor: { getState: vi.fn(), getFeatureReport: vi.fn() },
    settingsManager: {
      get: vi.fn(() => ({ tracker: { sources: [] } })),
      getApp: vi.fn(() => ({ defaultSaveDir: '' })),
    },
    trackerManager: {
      getCuratedList: vi.fn(() => []),
      getSyncStatus: vi.fn(() => 'probing'),
    },
    engineAdapter: { getTaskBtTracker: vi.fn(), getTaskPeers: vi.fn() },
    geoipManager: {
      getStatus: vi.fn(() => ({
        enabled: false,
        hasDatabase: false,
        loaded: false,
        lastUpdatedAt: 0,
        databaseVersion: '',
        sizeBytes: 0,
        isDownloading: false,
        lastError: null,
      })),
      isEnabled: vi.fn(() => false),
      lookupCountry: vi.fn(() => null),
    },
    notificationCenter: {
      list: vi.fn(() => []),
      unreadCount: vi.fn(() => 0),
    },
    pluginRegistry: { list: vi.fn(() => []), entries: vi.fn(() => []) },
    capabilityHost: { getTail: vi.fn(() => []) },
    pluginGrants: {
      getGrants: vi.fn(async () => ({})),
      listAllGrants: vi.fn(async () => ({})),
    },
    pluginsDir: '',
    hostVersion: '2.0',
    motrixDatabase: { getMetadata: vi.fn() },
    userDataDir: '',
    speedLimitController: { getState: vi.fn() },
    downloadPathPolicy: {
      allowedSaveDirs: [],
      prepareSaveDir: vi.fn(),
      authorizeDirectory: vi.fn(),
    },
    serverDirectoryService: { list: vi.fn(), validate: vi.fn() },
    environment: {},
    getResolvedLanguage: () => 'en-US',
    ...over,
  }
}

describe('buildServerQueryHandlers — allowed save directories', () => {
  it('returns the Server update snapshot', async () => {
    const state = {
      phase: 'available',
      currentVersion: '2.2.0',
      availableVersion: '2.3.0',
      updateAuthority: 'administrator',
    }
    const updateService = { getState: vi.fn(() => state) }
    const handlers = buildServerQueryHandlers(
      makeCtx({ updateService }) as unknown as ServerQueryContext
    )
    await expect(handlers[Queries.GetUpdateState]?.()).resolves.toEqual(state)
  })
  it('returns the server settings path for custom profiles', async () => {
    const handlers = buildServerQueryHandlers(
      makeCtx({
        userDataDir: '/data',
        settingsManager: { getFilePath: () => '/config/settings.json' },
      }) as unknown as ServerQueryContext
    )
    await expect(
      handlers[Queries.GetSettingsFileLocation]?.()
    ).resolves.toEqual({
      path: '/config/settings.json',
    })
  })

  it('returns the same committed system locale for settings and onboarding', async () => {
    const settings = { app: { language: 'system' } }
    const handlers = buildServerQueryHandlers(
      makeCtx({
        settingsManager: { get: () => settings, getApp: () => settings.app },
        getResolvedLanguage: () => 'fr',
      }) as unknown as ServerQueryContext
    )
    await expect(handlers[Queries.GetSettings]?.()).resolves.toEqual({
      ...settings,
      resolvedLanguage: 'fr',
    })
    await expect(handlers[Queries.GetDisclaimerState]?.()).resolves.toEqual({
      language: 'system',
      resolvedLanguage: 'fr',
    })
  })

  it('exposes the current tracker sync status to remote clients', async () => {
    const ctx = makeCtx()
    const handlers = buildServerQueryHandlers(ctx as never)
    await expect(handlers[Queries.GetTrackerSyncStatus]?.()).resolves.toBe(
      'probing'
    )
    expect(ctx.trackerManager.getSyncStatus).toHaveBeenCalledOnce()
  })

  it('delegates readonly directory requests to the service', async () => {
    const service = {
      list: vi
        .fn()
        .mockResolvedValue({ ok: false, error: { code: 'outsideRoots' } }),
      validate: vi
        .fn()
        .mockResolvedValue({ ok: true, value: { path: '/downloads' } }),
    }
    const handlers = buildServerQueryHandlers(
      makeCtx({ serverDirectoryService: service }) as never
    )
    const request = { path: '/downloads' }
    expect(await handlers[Queries.ListServerDirectories]?.(request)).toEqual({
      ok: false,
      error: { code: 'outsideRoots' },
    })
    expect(await handlers[Queries.ValidateServerDirectory]?.(request)).toEqual({
      ok: true,
      value: { path: '/downloads' },
    })
    expect(service.list).toHaveBeenCalledExactlyOnceWith(request)
    expect(service.validate).toHaveBeenCalledExactlyOnceWith(request)
  })
  it('reports the proxy inherited by the Server process', async () => {
    const handlers = buildServerQueryHandlers(
      makeCtx({
        environment: {
          HTTPS_PROXY: 'http://proxy.internal:3128',
          NO_PROXY: 'localhost,.lan',
        },
      }) as never
    )

    await expect(handlers[Queries.GetSystemProxy]?.()).resolves.toEqual({
      protocol: 'http',
      host: 'proxy.internal',
      port: 3128,
      bypass: ['localhost', '.lan'],
    })
  })

  it('reports Linux associations as unsupported on the web server', async () => {
    const handlers = buildServerQueryHandlers(makeCtx() as never)

    await expect(
      handlers[Queries.GetLinuxDefaultAssociations]?.()
    ).resolves.toEqual({
      supported: false,
      packageKind: null,
      registered: false,
      canSetTorrentDefault: false,
      torrent: null,
      magnet: null,
    })
  })

  it('reports Windows associations as unsupported on the web server', async () => {
    const handlers = buildServerQueryHandlers(makeCtx() as never)

    await expect(
      handlers[Queries.GetWindowsDefaultAssociations]?.()
    ).resolves.toEqual({
      supported: false,
      registered: false,
      scope: null,
      torrent: false,
      magnet: false,
    })
  })

  it('publishes the validated path policy instead of reparsing the environment', async () => {
    const handlers = buildServerQueryHandlers(
      makeCtx({
        settingsManager: {
          get: vi.fn(() => ({ tracker: { sources: [] } })),
          getApp: vi.fn(() => ({ defaultSaveDir: '/downloads' })),
        },
        downloadPathPolicy: {
          allowedSaveDirs: ['/downloads', '/media'],
          prepareSaveDir: vi.fn(),
        },
      }) as never
    )

    await expect(handlers[Queries.ListAllowedSaveDirs]?.()).resolves.toEqual({
      paths: [{ path: '/downloads' }, { path: '/media' }],
      defaultPath: '/downloads',
      allowCustom: false,
    })
  })
})

describe('buildServerQueryHandlers — GetTransferStats parity', () => {
  it('exposes CLI installation as an unsupported web query', async () => {
    const handlers = buildServerQueryHandlers(makeCtx() as never)

    await expect(handlers[Queries.GetCliToolStatus]?.()).resolves.toEqual({
      phase: 'manual-only',
      capability: 'manual-only',
      installCommand: 'npm install -g @motrix/cli@latest',
      packageManager: 'unknown',
      managerOptions: [
        {
          manager: 'npm',
          installCommand: 'npm install -g @motrix/cli@latest',
          available: false,
        },
        {
          manager: 'pnpm',
          installCommand: 'pnpm add -g @motrix/cli@latest',
          available: false,
        },
        {
          manager: 'yarn',
          installCommand: 'yarn global add @motrix/cli@latest',
          available: false,
        },
        {
          manager: 'bun',
          installCommand: 'bun add -g @motrix/cli@latest',
          available: false,
        },
        {
          manager: 'volta',
          installCommand: 'volta install @motrix/cli@latest',
          available: false,
        },
      ],
      version: null,
      executablePath: null,
      nodeVersion: null,
      reason: 'unsupported-web',
      detail: null,
    })
  })
})

describe('buildServerQueryHandlers — GetTaskPieces parity', () => {
  it('uses the shared piece query handler in web mode', async () => {
    const task = makeDownloadTask({ id: 'task-http', engineTaskId: 'gid-http' })
    const getTaskPieces = vi.fn().mockResolvedValue({
      pieceLength: 1_048_576,
      numPieces: 8,
      bitfield: 'c0',
    })
    const handlers = buildServerQueryHandlers(
      makeCtx({
        taskManager: {
          getAll: vi.fn(() => [task]),
          getById: vi.fn(() => task),
        },
        engineAdapter: {
          getTaskBtTracker: vi.fn(),
          getTaskPieces,
        },
      }) as unknown as ServerQueryContext
    )

    await expect(
      handlers[Queries.GetTaskPieces]?.({ taskId: 'task-http' })
    ).resolves.toEqual({
      pieceLength: 1_048_576,
      numPieces: 8,
      bitfield: 'c0',
    })
    expect(getTaskPieces).toHaveBeenCalledWith('gid-http')
  })
})

describe('buildServerQueryHandlers — GeoIP parity', () => {
  it('exposes the manager status through the web transport', async () => {
    const status = {
      enabled: true,
      hasDatabase: true,
      loaded: true,
      lastUpdatedAt: 1_800_000_000_000,
      databaseVersion: 'v1',
      sizeBytes: 9_000_000,
      isDownloading: false,
      lastError: null,
    }
    const getStatus = vi.fn(() => status)
    const handlers = buildServerQueryHandlers(
      makeCtx({
        geoipManager: {
          getStatus,
          isEnabled: vi.fn(() => true),
          lookupCountry: vi.fn(() => null),
        },
      }) as unknown as ServerQueryContext
    )

    await expect(handlers[Queries.GetGeoIPStatus]?.()).resolves.toBe(status)
    expect(getStatus).toHaveBeenCalledOnce()
  })

  it('enriches task peers with countries in web mode', async () => {
    const task = makeDownloadTask({ id: 'task-bt', engineTaskId: 'gid-bt' })
    const getTaskPeers = vi.fn().mockResolvedValue([
      {
        id: '1.2.3.4:6881',
        ip: '1.2.3.4',
        port: 6881,
        client: null,
        clientVersion: null,
        progress: 0.5,
        downSpeed: 1024,
        upSpeed: 0,
        seeder: false,
        amChoking: false,
        peerChoking: true,
      },
    ])
    const lookupCountry = vi.fn(() => ({
      code: 'US',
      name: 'United States',
    }))
    const handlers = buildServerQueryHandlers(
      makeCtx({
        taskManager: {
          getAll: vi.fn(() => [task]),
          getById: vi.fn(() => task),
        },
        engineAdapter: {
          getTaskBtTracker: vi.fn(),
          getTaskPeers,
        },
        geoipManager: {
          getStatus: vi.fn(),
          isEnabled: vi.fn(() => true),
          lookupCountry,
        },
      }) as unknown as ServerQueryContext
    )

    await expect(
      handlers[Queries.GetTaskPeers]?.({ taskId: 'task-bt' })
    ).resolves.toEqual([
      expect.objectContaining({
        ip: '1.2.3.4',
        country: { code: 'US', name: 'United States' },
      }),
    ])
    expect(getTaskPeers).toHaveBeenCalledWith('gid-bt')
    expect(lookupCountry).toHaveBeenCalledWith('1.2.3.4')
  })
})

describe('buildServerQueryHandlers — notification center', () => {
  let db: MotrixDatabase
  let notificationCenter: NotificationCenter

  beforeEach(() => {
    db = new MotrixDatabase(':memory:')
    db.init()
    notificationCenter = new NotificationCenter({
      store: db,
      emit: vi.fn(),
      log: { warn: vi.fn(), error: vi.fn() },
    })
  })

  afterEach(() => {
    db.close()
  })

  it('ListNotifications and GetUnreadNotificationCount round-trip against a real center', async () => {
    notificationCenter.notify({
      sourceKey: 'src-1',
      kind: 'task-error',
      severity: 'error',
      titleKey: 'notification.title',
    })
    const handlers = buildServerQueryHandlers(
      makeCtx({ notificationCenter }) as unknown as ServerQueryContext
    )

    await expect(handlers[Queries.ListNotifications]?.()).resolves.toHaveLength(
      1
    )
    await expect(
      handlers[Queries.GetUnreadNotificationCount]?.()
    ).resolves.toBe(1)
  })
})

describe('buildServerQueryHandlers — plugin grants', () => {
  it('exposes persisted grants through both query shapes', async () => {
    const pluginGrants = {
      getGrants: vi.fn(async () => ({ notify: 'granted' })),
      listAllGrants: vi.fn(async () => ({
        'test.plugin': { notify: 'granted' },
      })),
    }
    const handlers = buildServerQueryHandlers(
      makeCtx({ pluginGrants }) as unknown as ServerQueryContext
    )

    await expect(
      handlers[Queries.GetPluginGrants]?.('test.plugin')
    ).resolves.toEqual({ notify: 'granted' })
    await expect(handlers[Queries.ListPluginGrants]?.()).resolves.toEqual({
      'test.plugin': { notify: 'granted' },
    })
  })
})

describe('directory location query validation', () => {
  it('returns one General draft snapshot and validates before reading it', async () => {
    const snapshot = generalSettingsSnapshot({
      favorites: ['/saved'],
      recent: [],
    })
    const getGeneralSettingsSnapshot = vi.fn(() => snapshot)
    const handlers = buildServerQueryHandlers({
      settingsManager: { getGeneralSettingsSnapshot },
    } as unknown as ServerQueryContext)
    expect(
      await handlers[Queries.GetGeneralSettingsDraft]?.({ extra: true })
    ).toEqual({
      ok: false,
      error: { code: 'invalidPath' },
    })
    expect(getGeneralSettingsSnapshot).not.toHaveBeenCalled()
    expect(await handlers[Queries.GetGeneralSettingsDraft]?.({})).toEqual({
      ok: true,
      value: snapshot,
    })
    expect(getGeneralSettingsSnapshot).toHaveBeenCalledOnce()
  })

  it('rejects invalid requests before reading settings or discovering filesystem locations', async () => {
    const getApp = vi.fn()
    const locations = vi.fn()
    const handlers = buildServerQueryHandlers({
      settingsManager: { getApp },
      serverDirectoryService: { locations },
    } as unknown as ServerQueryContext)
    expect(
      await handlers[Queries.ListServerDirectoryLocations]?.({
        favorites: ['/outside'],
      })
    ).toEqual({ ok: false, error: { code: 'invalidPath' } })
    expect(
      await handlers[Queries.GetDirectoryPreferences]?.({ path: '/outside' })
    ).toEqual({ ok: false, error: { code: 'invalidPath' } })
    expect(getApp).not.toHaveBeenCalled()
    expect(locations).not.toHaveBeenCalled()
  })
})

describe('server FFmpeg detection refresh', () => {
  it('returns the live installation snapshot and rejects unexpected payloads', async () => {
    const status = {
      phase: 'downloading',
      bytesReceived: 50,
      bytesTotal: 100,
      percent: 0.5,
      releaseVersion: null,
      directory: null,
      error: null,
    }
    vi.mocked(getFfmpegInstallStatus).mockReturnValue(
      status as ReturnType<typeof getFfmpegInstallStatus>
    )
    const handlers = buildServerQueryHandlers(
      makeCtx({ userDataDir: '/data' }) as unknown as ServerQueryContext
    )
    await expect(handlers[Queries.GetFfmpegInstallStatus]?.()).resolves.toEqual(
      status
    )
    expect(getFfmpegInstallStatus).toHaveBeenCalledWith('/data')
    await expect(
      handlers[Queries.GetFfmpegInstallStatus]?.({ path: '/other' })
    ).rejects.toThrow()
  })
  it('updates the operation capability after explicit detection and when FFmpeg disappears', async () => {
    const ffmpeg = new FfmpegCapabilityHost({ detect: { available: false } })
    const detected = {
      active: { path: '/media/ffmpeg', version: '8.0' },
      candidates: [],
    }
    vi.mocked(makeServerFfmpegDetect).mockReturnValueOnce(async () => detected)
    const handlers = buildServerQueryHandlers(
      makeCtx({
        capabilityHost: { ffmpeg },
      }) as unknown as ServerQueryContext
    )
    await expect(handlers[Queries.GetFfmpegDetection]?.()).resolves.toEqual(
      detected
    )
    expect(ffmpeg.available).toBe(true)
    expect(ffmpeg.version).toBe('8.0')
    vi.mocked(makeServerFfmpegDetect).mockReturnValueOnce(async () => ({
      active: null,
      candidates: [],
    }))
    const missing = buildServerQueryHandlers(
      makeCtx({
        capabilityHost: { ffmpeg },
      }) as unknown as ServerQueryContext
    )
    await missing[Queries.GetFfmpegDetection]?.()
    expect(ffmpeg.available).toBe(false)
  })
})
