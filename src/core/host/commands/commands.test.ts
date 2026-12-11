import { realpath } from 'node:fs/promises'
import { getLogger } from '@core/logger'
import type { CapabilityHost } from '@core/plugin/capabilities/interface'
import { PluginEngineVersionTooOld } from '@core/plugin/manifest/errors'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import type { ProxySettings } from '@shared/types/settings'
import {
  TaskInstancePhase,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import { makeAppSettings } from '@test-utils/settings'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import { buildCoreCommandHandlers, type CoreCommandContext } from './index'

const PROXY_OFF: ProxySettings = {
  enabled: false,
  protocol: 'http',
  host: '',
  port: 8080,
  user: '',
  password: '',
  bypass: [],
  scopes: {
    download: true,
    updateApp: true,
    updateTrackers: true,
    plugins: true,
  },
}

const PROXY_ON: ProxySettings = {
  ...PROXY_OFF,
  enabled: true,
  host: 'p.example',
  port: 80,
}

function makeSettings(
  proxy: ProxySettings,
  overrides: {
    tracker?: Record<string, unknown>
    engine?: Record<string, unknown>
    app?: Record<string, unknown>
    bridge?: Record<string, unknown>
    plugins?: Record<string, Record<string, unknown>>
  } = {}
) {
  return makeAppSettings({
    app: {
      defaultSaveDir: '/tmp',
      language: 'en-US',
      browserBridgeEnabled: false,
      magnetFileSelection: true,
      protocols: { magnet: false },
      ...overrides.app,
    },
    engine: { userAgent: 'Motrix', ...overrides.engine },
    proxy,
    tracker: {
      sources: [],
      blacklistSources: [],
      autoSync: false,
      syncIntervalHours: 24,
      ...overrides.tracker,
    },
    bridge: { fixedPort: 'auto', ...overrides.bridge },
    media: { ytdlpEnabled: false },
    plugins: overrides.plugins ?? {},
  })
}

function makeCoreCtx(overrides: Record<string, unknown> = {}) {
  const pluginStateStore = {
    get: vi.fn((id: string) => ({
      id,
      status: 'active',
      enabled: true,
    })),
    setEnabled: vi.fn(),
  }
  const pluginRegistry = {
    get: vi.fn(),
    list: vi.fn(() => []),
    refreshState: vi.fn(),
  }
  const pluginHost = {
    enable: vi.fn(async (id: string) => {
      pluginStateStore.setEnabled(id, true)
      pluginRegistry.refreshState(id)
    }),
    disable: vi.fn(async (id: string) => {
      pluginStateStore.setEnabled(id, false)
      pluginRegistry.refreshState(id)
    }),
  }

  return {
    log: getLogger('test:core-commands'),
    userDataDir: '/tmp/user-data',
    supervisor: {
      stop: vi.fn(),
      start: vi.fn(),
      restart: vi.fn(),
      recover: vi.fn(),
      waitUntilReady: vi.fn().mockResolvedValue(undefined),
      assertReady: vi.fn(),
      applyDefaultSaveDir: vi.fn().mockResolvedValue(undefined),
      applyEngineSettings: vi.fn().mockResolvedValue(undefined),
      applyAsyncDns: vi.fn().mockResolvedValue(undefined),
    },
    settingsManager: {
      get: vi.fn(() => makeSettings(PROXY_OFF)),
      getApp: vi.fn(() => makeSettings(PROXY_OFF).app),
      getEngine: vi.fn(() => makeSettings(PROXY_OFF).engine),
      getMedia: vi.fn(() => makeSettings(PROXY_OFF).media),
      update: vi.fn().mockResolvedValue({
        ok: true,
        requiresRestart: false,
        changedRestartKeys: [],
      }),
      mutateDirectoryPreferences: vi
        .fn()
        .mockResolvedValue({ ok: true, value: { favorites: [], recent: [] } }),
      removePluginConfig: vi.fn().mockResolvedValue(undefined),
    },
    dnsFallback: { reset: vi.fn() },
    geoipManager: { triggerUpdate: vi.fn() },
    adapter: {
      pause: vi.fn(),
      resume: vi.fn(),
      remove: vi.fn(),
    },
    trackerManager: {
      applySourcesChange: vi.fn().mockResolvedValue(undefined),
      applyBlacklistChange: vi.fn().mockResolvedValue(undefined),
      applySelectionChange: vi.fn().mockResolvedValue(undefined),
      applySyncScheduleChange: vi.fn(),
      syncAndCurate: vi.fn().mockResolvedValue({
        totalFetched: 0,
        totalHealthy: 0,
        totalCurated: 0,
      }),
      applyTaskTrackerPlan: vi.fn(),
      setBtTracker: vi.fn(),
      syncBtTracker: vi.fn(),
    },
    bridgeControl: {
      setEnabled: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(undefined),
    },
    setUpdateChannel: vi.fn(),
    finalNamePicker: { pick: vi.fn() },
    mediaMetaStore: {},
    torrentMetaStore: {},
    taskManager: {
      getAll: vi.fn(() => []),
      getById: vi.fn(),
      getByEngineTaskId: vi.fn(),
    },
    fileCleanupService: {},
    eventBus: { emit: vi.fn() },
    notificationCenter: { notify: vi.fn() },
    proxyApplier: {
      apply: vi.fn(),
      applyAll: vi.fn().mockResolvedValue({ downloadProxy: 'unchanged' }),
    },
    appliedDownloadProxyPolicy: new AppliedDownloadProxyPolicy({ noProxy: '' }),
    motrixDatabase: { database: {}, deleteTask: vi.fn(), getTask: vi.fn() },
    taskPersistence: {
      runExclusivePersistence: vi.fn(async (op: () => unknown) => op()),
    },
    pluginRegistry,
    registryClient: {
      list: vi.fn().mockResolvedValue([]),
      refresh: vi.fn(),
    },
    hostVersion: '2.0.0',
    pluginStateStore,
    pluginHost,
    pluginInstaller: {
      commit: vi.fn(),
      cancel: vi.fn(),
      uninstall: vi.fn(),
    },
    pluginGrants: { updateGrants: vi.fn() },
    capabilityHost: {
      secrets: { available: vi.fn(() => true), encrypt: vi.fn() },
      configFor: vi.fn(() => ({ applyExternalChange: vi.fn() })),
      clearLog: vi.fn(),
      setLogVerbose: vi.fn(),
      getLogState: vi.fn(),
    },
    pluginActivation: { dispatch: vi.fn().mockResolvedValue(undefined) },
    magnetTracker: {
      submit: vi.fn().mockResolvedValue(''),
      retryMetadata: vi.fn(),
    },
    activityRecorder: { recordSubmitted: vi.fn() },
    runTaskMutation: vi.fn(
      async (_ids: readonly string[], op: () => Promise<unknown>) => op()
    ),
    publishTaskUpdate: vi.fn(),
    publishTaskUpdateNow: vi.fn(),
    prepareSaveDir: vi.fn(async (dir: string) => dir),
    authorizeBtDirectory: vi.fn(async (dir: string) => dir),
    stagePluginInstall: vi.fn(),
    ...overrides,
  }
}

describe('buildCoreCommandHandlers', () => {
  describe('Commands.UpdateSettings', () => {
    it('does not invoke proxyApplier when proxy unchanged', async () => {
      const ctx = makeCoreCtx()
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )
      await handlers[Commands.UpdateSettings]?.({})
      expect(ctx.proxyApplier.apply).not.toHaveBeenCalled()
      expect(ctx.proxyApplier.applyAll).not.toHaveBeenCalled()
      expect(ctx.supervisor.stop).not.toHaveBeenCalled()
    })

    it('reasserts every proxy scope when proxy fields changed', async () => {
      const ctx = makeCoreCtx()
      ctx.settingsManager.get
        .mockReturnValueOnce(makeSettings(PROXY_OFF))
        .mockReturnValue(makeSettings(PROXY_ON))
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )
      await handlers[Commands.UpdateSettings]?.({ proxy: PROXY_ON })
      expect(ctx.proxyApplier.applyAll).toHaveBeenCalledWith(PROXY_ON)
      expect(ctx.proxyApplier.apply).not.toHaveBeenCalled()
    })

    it('commits the exact route returned by a successful proxy hot-apply', async () => {
      const policy = new AppliedDownloadProxyPolicy({ noProxy: '' })
      const ctx = makeCoreCtx({ appliedDownloadProxyPolicy: policy })
      ctx.settingsManager.get
        .mockReturnValueOnce(makeSettings(PROXY_OFF))
        .mockReturnValue(makeSettings(PROXY_ON))
      ctx.proxyApplier.applyAll.mockResolvedValue({
        downloadProxy: 'applied',
        appliedProxy: {
          allProxy: 'http://bridge-user:bridge-pass@127.0.0.1:43123',
          noProxy: 'localhost',
        },
      })
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await handlers[Commands.UpdateSettings]?.({ proxy: PROXY_ON })

      expect(policy.snapshot()).toEqual({
        proxy: 'http://bridge-user:bridge-pass@127.0.0.1:43123',
        noProxy: 'localhost',
      })
    })

    it('leaves the route unavailable when proxy hot-apply throws', async () => {
      const policy = new AppliedDownloadProxyPolicy({ noProxy: '' })
      const ctx = makeCoreCtx({ appliedDownloadProxyPolicy: policy })
      ctx.settingsManager.get
        .mockReturnValueOnce(makeSettings(PROXY_OFF))
        .mockReturnValue(makeSettings(PROXY_ON))
      ctx.proxyApplier.applyAll.mockRejectedValue(new Error('RPC failed'))
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await expect(
        handlers[Commands.UpdateSettings]?.({ proxy: PROXY_ON })
      ).resolves.toMatchObject({ applicationFailed: true })
      expect(policy.snapshot()).toBeNull()
    })

    it('force-reapplies the same proxy after a failed hot apply', async () => {
      const policy = new AppliedDownloadProxyPolicy({ noProxy: '' })
      const ctx = makeCoreCtx({ appliedDownloadProxyPolicy: policy })
      const before = makeSettings(PROXY_OFF)
      const after = makeSettings(PROXY_ON)
      let current = before
      ctx.settingsManager.get.mockImplementation(() => current)
      ctx.settingsManager.update.mockImplementation(async () => {
        current = after
        return { ok: true, requiresRestart: false, changedRestartKeys: [] }
      })
      ctx.proxyApplier.applyAll
        .mockRejectedValueOnce(new Error('RPC failed'))
        .mockResolvedValueOnce({
          downloadProxy: 'applied',
          appliedProxy: { allProxy: 'http://p.example:80', noProxy: '' },
        })
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await expect(
        handlers[Commands.UpdateSettings]?.({ proxy: PROXY_ON })
      ).resolves.toMatchObject({ applicationFailed: true })
      expect(policy.snapshot()).toBeNull()

      await expect(
        handlers[Commands.UpdateSettings]?.({ proxy: PROXY_ON })
      ).resolves.toBeDefined()
      expect(ctx.proxyApplier.applyAll).toHaveBeenCalledTimes(2)
      expect(ctx.proxyApplier.applyAll).toHaveBeenLastCalledWith(PROXY_ON)
      expect(policy.snapshot()).toEqual({
        proxy: 'http://p.example:80',
        noProxy: '',
      })
    })

    it('does not lose a download proxy when concurrent updates change different scopes', async () => {
      const policy = new AppliedDownloadProxyPolicy({ noProxy: '' })
      const ctx = makeCoreCtx({ appliedDownloadProxyPolicy: policy })
      const proxyA = {
        ...PROXY_ON,
        scopes: {
          download: true,
          updateApp: false,
          updateTrackers: false,
          plugins: false,
        },
      }
      const proxyB = {
        ...proxyA,
        scopes: {
          download: true,
          updateApp: true,
          updateTrackers: false,
          plugins: false,
        },
      }
      const before = makeSettings(PROXY_OFF)
      const afterA = makeSettings(proxyA)
      const afterB = makeSettings(proxyB)
      let current = before
      let releaseReader!: () => void
      let readerStarted = false
      const readerGate = new Promise<void>((resolve) => {
        releaseReader = resolve
      })
      const reader = policy.runWithSnapshot(async () => {
        readerStarted = true
        await readerGate
      })
      await vi.waitFor(() => expect(readerStarted).toBe(true))

      ctx.settingsManager.get.mockImplementation(() => current)
      ctx.settingsManager.update.mockImplementation(
        async (partial: { proxy?: { scopes?: object } }) => {
          current = partial.proxy?.scopes === proxyA.scopes ? afterA : afterB
          return { ok: true, requiresRestart: false, changedRestartKeys: [] }
        }
      )
      ctx.proxyApplier.applyAll.mockImplementation(
        async (next: ProxySettings) => ({
          downloadProxy: 'applied',
          appliedProxy: {
            allProxy: `http://${next.host}:${next.port}`,
            noProxy: '',
          },
        })
      )
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      const first = handlers[Commands.UpdateSettings]?.({ proxy: proxyA })
      await vi.waitFor(() => expect(current).toBe(afterA))
      const second = handlers[Commands.UpdateSettings]?.({ proxy: proxyB })
      await vi.waitFor(() => expect(current).toBe(afterB))
      releaseReader()
      await Promise.all([reader, first, second])

      expect(ctx.proxyApplier.apply).not.toHaveBeenCalled()
      expect(ctx.proxyApplier.applyAll).toHaveBeenCalledExactlyOnceWith(proxyB)
      expect(policy.snapshot()).toEqual({
        proxy: 'http://p.example:80',
        noProxy: '',
      })
    })

    it('applies proxy state before a later bridge side effect can fail', async () => {
      const policy = new AppliedDownloadProxyPolicy({ noProxy: '' })
      const ctx = makeCoreCtx({ appliedDownloadProxyPolicy: policy })
      const proxy = {
        ...PROXY_ON,
        scopes: {
          download: true,
          updateApp: false,
          updateTrackers: false,
          plugins: false,
        },
      }
      ctx.settingsManager.get
        .mockReturnValueOnce(
          makeSettings(PROXY_OFF, { app: { browserBridgeEnabled: false } })
        )
        .mockReturnValue(
          makeSettings(proxy, { app: { browserBridgeEnabled: true } })
        )
      ctx.proxyApplier.applyAll.mockResolvedValue({
        downloadProxy: 'applied',
        appliedProxy: { allProxy: 'http://p.example:80', noProxy: '' },
      })
      ctx.bridgeControl.setEnabled.mockRejectedValueOnce(
        new Error('bridge failed')
      )
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await expect(
        handlers[Commands.UpdateSettings]?.({
          proxy,
          app: { browserBridgeEnabled: true },
        })
      ).resolves.toMatchObject({ applicationFailed: true })

      expect(ctx.proxyApplier.applyAll).toHaveBeenCalledWith(proxy)
      expect(policy.snapshot()).toEqual({
        proxy: 'http://p.example:80',
        noProxy: '',
      })
    })

    it('hot-applies default save dir, bridge controls, dnsMode, engine settings, update channel, and tracker flags', async () => {
      const ctx = makeCoreCtx()
      const before = makeSettings(PROXY_OFF, {
        app: {
          defaultSaveDir: '/downloads/old',
          browserBridgeEnabled: true,
          updateChannel: 'stable',
        },
        bridge: { fixedPort: 'auto' },
        engine: { dnsMode: 'auto', split: 16 },
        tracker: {
          maxTrackerCount: 50,
          sourcesEnabled: true,
          blacklistEnabled: true,
          autoSync: true,
          syncIntervalHours: 24,
        },
      })
      const after = makeSettings(PROXY_OFF, {
        app: {
          defaultSaveDir: '/downloads/new',
          browserBridgeEnabled: false,
          updateChannel: 'beta',
        },
        bridge: { fixedPort: 18080 },
        engine: { dnsMode: 'system', split: 32 },
        tracker: {
          maxTrackerCount: 10,
          sourcesEnabled: false,
          blacklistEnabled: false,
          autoSync: false,
          syncIntervalHours: 12,
        },
      })
      ctx.settingsManager.get
        .mockReturnValueOnce(before)
        .mockReturnValueOnce(after)
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await handlers[Commands.UpdateSettings]?.({})

      expect(
        ctx.supervisor.applyDefaultSaveDir
      ).toHaveBeenCalledExactlyOnceWith('/downloads/new')
      expect(ctx.setUpdateChannel).toHaveBeenCalledExactlyOnceWith('beta')
      expect(ctx.bridgeControl.setEnabled).toHaveBeenCalledExactlyOnceWith(
        false
      )
      expect(ctx.bridgeControl.restart).toHaveBeenCalledOnce()
      expect(ctx.supervisor.applyEngineSettings).toHaveBeenCalledWith(
        before.engine,
        after.engine
      )
      expect(ctx.supervisor.applyAsyncDns).toHaveBeenCalledExactlyOnceWith(
        false
      )
      expect(ctx.dnsFallback.reset).toHaveBeenCalledOnce()
      expect(ctx.trackerManager.applySourcesChange).toHaveBeenCalledWith(false)
      expect(ctx.trackerManager.applyBlacklistChange).toHaveBeenCalledWith(
        false
      )
      expect(ctx.trackerManager.applySelectionChange).toHaveBeenCalledOnce()
      expect(ctx.trackerManager.applySyncScheduleChange).toHaveBeenCalledOnce()
      expect(ctx.trackerManager.syncAndCurate).not.toHaveBeenCalled()
      expect(ctx.notificationCenter.notify).not.toHaveBeenCalled()
    })

    it('leaves bridge, dns, and tracker unchanged when settings did not change', async () => {
      const ctx = makeCoreCtx()
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )
      await handlers[Commands.UpdateSettings]?.({})
      expect(ctx.bridgeControl.restart).not.toHaveBeenCalled()
      expect(ctx.bridgeControl.setEnabled).not.toHaveBeenCalled()
      expect(ctx.supervisor.applyAsyncDns).not.toHaveBeenCalled()
      expect(ctx.dnsFallback.reset).not.toHaveBeenCalled()
      expect(ctx.trackerManager.applySourcesChange).not.toHaveBeenCalled()
      expect(ctx.trackerManager.applyBlacklistChange).not.toHaveBeenCalled()
      expect(ctx.trackerManager.applySyncScheduleChange).not.toHaveBeenCalled()
    })

    it('publishes a restart reminder without stopping the engine', async () => {
      const ctx = makeCoreCtx()
      ctx.settingsManager.update.mockResolvedValue({
        ok: true,
        requiresRestart: true,
        changedRestartKeys: ['rpcPort'],
      })
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await handlers[Commands.UpdateSettings]?.({ engine: { rpcPort: 9000 } })

      expect(ctx.supervisor.stop).not.toHaveBeenCalled()
      expect(ctx.supervisor.start).not.toHaveBeenCalled()
      expect(ctx.notificationCenter.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'engine-restart-required',
          severity: 'warning',
        })
      )
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(
        Events.EngineRestartRequired,
        { changedKeys: ['rpcPort'] }
      )
    })
  })

  describe('Commands.UpdatePluginConfig', () => {
    function makePluginCtx(
      opts: {
        secretFields?: string[]
        priorConfig?: Record<string, unknown>
      } = {}
    ) {
      const { secretFields = [], priorConfig = {} } = opts
      const properties: Record<string, { secret?: boolean }> = {}
      for (const key of secretFields) {
        properties[key] = { secret: true }
      }
      const manifest = {
        id: 'test-plugin',
        contributes: { configuration: { schema: { properties } } },
      }
      const applyExternalChange = vi.fn()
      const encrypt = vi.fn(async (v: string) => `cipher:${v}`)
      const ctx = makeCoreCtx({
        pluginRegistry: {
          get: vi.fn((id: string) =>
            id === 'test-plugin' ? { manifest } : undefined
          ),
        } as unknown as PluginRegistry,
        capabilityHost: {
          secrets: { available: vi.fn(() => true), encrypt },
          configFor: vi.fn(() => ({ applyExternalChange })),
        } as unknown as CapabilityHost,
      })
      ctx.settingsManager.get.mockReturnValue(
        makeSettings(PROXY_OFF, { plugins: { 'test-plugin': priorConfig } })
      )
      return { ctx, applyExternalChange, encrypt }
    }

    it('persists config and emits PluginConfigChanged', async () => {
      const { ctx, applyExternalChange } = makePluginCtx()
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      const result = await handlers[Commands.UpdatePluginConfig]?.({
        pluginId: 'test-plugin',
        patch: { timeout: 60 },
      })

      expect(result).toEqual({ ok: true })
      expect(ctx.settingsManager.update).toHaveBeenCalledWith({
        plugins: { 'test-plugin': { timeout: 60 } },
      })
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(
        Events.PluginConfigChanged,
        expect.objectContaining({ pluginId: 'test-plugin' })
      )
      expect(applyExternalChange).toHaveBeenCalledWith([
        { key: 'timeout', value: 60, previous: undefined },
      ])
    })

    it('encrypts secret-flagged string fields before persisting', async () => {
      const { ctx, encrypt } = makePluginCtx({ secretFields: ['apiKey'] })
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await handlers[Commands.UpdatePluginConfig]?.({
        pluginId: 'test-plugin',
        patch: { apiKey: 'plaintext', timeout: 60 },
      })

      expect(encrypt).toHaveBeenCalledWith('plaintext')
      expect(ctx.settingsManager.update).toHaveBeenCalledWith({
        plugins: {
          'test-plugin': { apiKey: 'cipher:plaintext', timeout: 60 },
        },
      })
    })

    it('throws when plugin not found in registry', async () => {
      const { ctx } = makePluginCtx()
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await expect(
        handlers[Commands.UpdatePluginConfig]?.({
          pluginId: 'no-such-plugin',
          patch: {},
        })
      ).rejects.toMatchObject({ code: 'PLUGIN_MANIFEST_INVALID' })
    })
  })

  describe('plugin enable/disable and diagnostic commands', () => {
    it('keeps a plugin disabled when runtime dependency fails, then enables and refreshes registry', async () => {
      const ctx = makeCoreCtx()
      ctx.pluginHost.enable.mockRejectedValueOnce(
        new Error('plugin.runtime.ffmpegUnavailable')
      )
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await expect(
        handlers[Commands.EnablePlugin]?.('test-plugin')
      ).rejects.toThrow('plugin.runtime.ffmpegUnavailable')
      expect(ctx.pluginStateStore.setEnabled).not.toHaveBeenCalled()
      expect(ctx.eventBus.emit).not.toHaveBeenCalled()

      await handlers[Commands.EnablePlugin]?.('test-plugin')
      expect(ctx.pluginStateStore.setEnabled).toHaveBeenCalledWith(
        'test-plugin',
        true
      )
      expect(ctx.pluginRegistry.refreshState).toHaveBeenCalledWith(
        'test-plugin'
      )
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(
        Events.PluginStatusChanged,
        expect.objectContaining({ id: 'test-plugin', enabled: true })
      )
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(
        Events.ContributionIndexChanged
      )
    })

    it('disables a plugin, refreshes registry state, and emits contribution index change', async () => {
      const ctx = makeCoreCtx()
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await handlers[Commands.DisablePlugin]?.('test-plugin')

      expect(ctx.pluginHost.disable).toHaveBeenCalledWith(
        'test-plugin',
        'plugin.user_disabled',
        'disabled',
        { recordError: false }
      )
      expect(ctx.pluginStateStore.setEnabled).toHaveBeenCalledWith(
        'test-plugin',
        false
      )
      expect(ctx.pluginRegistry.refreshState).toHaveBeenCalledWith(
        'test-plugin'
      )
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(
        Events.PluginStatusChanged,
        expect.objectContaining({ id: 'test-plugin', enabled: false })
      )
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(
        Events.ContributionIndexChanged
      )
    })

    it.each([true, false])(
      'returns authoritative state after setting verbose=%s and rejects invalid payloads',
      async (verbose) => {
        const state = { verbose, expiresAt: verbose ? 3_610_000 : null }
        const setLogVerbose = vi.fn()
        const getLogState = vi.fn(() => state)
        const ctx = makeCoreCtx({
          capabilityHost: { setLogVerbose, getLogState },
        })
        const { handlers } = buildCoreCommandHandlers(
          ctx as unknown as CoreCommandContext
        )

        await expect(
          handlers[Commands.SetPluginLogVerbose]?.({
            pluginId: 'alice.demo',
            verbose,
          })
        ).resolves.toEqual(state)
        expect(setLogVerbose).toHaveBeenCalledWith('alice.demo', verbose)
        expect(getLogState).toHaveBeenCalledWith('alice.demo')

        setLogVerbose.mockClear()
        for (const payload of [
          null,
          {},
          { pluginId: 'alice.demo', verbose: 'true' },
        ]) {
          await expect(
            handlers[Commands.SetPluginLogVerbose]?.(payload)
          ).rejects.toThrow()
        }
        expect(setLogVerbose).not.toHaveBeenCalled()
      }
    )
  })

  describe('finalize retry wiring and directory history', () => {
    it.each([Commands.ReAddTask, Commands.RetryTasks])(
      'routes %s to recovery for an interrupted finalize',
      async (command) => {
        const task = makeDownloadTask({
          id: 'interrupted-finalize',
          type: TaskType.Bt,
          status: TaskStatus.Error,
          transitionPhase: TransitionPhase.Renaming,
        })
        const recoverFinalization = vi.fn().mockResolvedValue(undefined)
        const ctx = makeCoreCtx({ recoverFinalization })
        ctx.taskManager.getById.mockReturnValue(task)
        const { handlers } = buildCoreCommandHandlers(
          ctx as unknown as CoreCommandContext
        )

        await handlers[command]?.(
          command === Commands.ReAddTask ? task.id : [task.id]
        )
        expect(recoverFinalization).toHaveBeenCalledExactlyOnceWith(task.id)
      }
    )

    it('returns an accepted magnet while the directory write is pending', async () => {
      const ctx = makeCoreCtx()
      let finish!: (value: unknown) => void
      const record = vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      ctx.settingsManager.mutateDirectoryPreferences = record as never
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      const request = {
        type: 'bt',
        payload: {
          kind: 'magnet',
          uri: 'magnet:?xt=urn:btih:a03e3f9a05341aa336e9d9d3f06b33cddafe0bdc',
        },
        selectedFiles: [],
        saveDir: '/tmp',
      }
      await expect(handlers[Commands.CreateTask]?.(request)).resolves.toEqual({
        ok: true,
      })
      const canonical = await realpath('/tmp')
      await vi.waitFor(() =>
        expect(record).toHaveBeenCalledExactlyOnceWith({
          action: 'recordRecent',
          path: canonical,
        })
      )
      finish({ ok: true, value: { favorites: [], recent: [] } })
    })
  })

  describe('shared system, plugin lifecycle, and task commands', () => {
    it('accepts CancelFfmpegInstall only without arguments and delegates UpdateGeoIPDatabase', async () => {
      const ctx = makeCoreCtx()
      const geoStatus = { enabled: true, loaded: true }
      ctx.geoipManager.triggerUpdate.mockResolvedValue(geoStatus)
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await expect(
        handlers[Commands.CancelFfmpegInstall]?.({ path: '/other' })
      ).rejects.toThrow()
      await expect(
        handlers[Commands.CancelFfmpegInstall]?.()
      ).resolves.toBeUndefined()
      await expect(handlers[Commands.UpdateGeoIPDatabase]?.()).resolves.toBe(
        geoStatus
      )
      expect(ctx.geoipManager.triggerUpdate).toHaveBeenCalledOnce()
    })

    it.each(['zh-CN', 'system'])(
      'awaits locale application and permits retrying saved %s',
      async (language) => {
        const base = makeSettings(PROXY_OFF, { app: { language } })
        let rejectLocale!: (error: Error) => void
        const applyLocale = vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise<void>((_, reject) => {
                rejectLocale = reject
              })
          )
          .mockResolvedValue(undefined)
        const ctx = makeCoreCtx({ applyLocale })
        ctx.settingsManager.get.mockReturnValue(base as never)
        ctx.settingsManager.update.mockResolvedValue({
          saved: true,
          requiresRestart: false,
          changedRestartKeys: [],
          requiresAppRestart: false,
          changedAppRestartKeys: [],
        } as never)
        const { handlers } = buildCoreCommandHandlers(
          ctx as unknown as CoreCommandContext
        )

        let settled = false
        const pending = handlers[Commands.UpdateSettings]!({
          app: { language },
        }).then((value) => {
          settled = true
          return value
        })
        await vi.waitFor(() =>
          expect(applyLocale).toHaveBeenCalledWith(language)
        )
        expect(settled).toBe(false)
        rejectLocale(new Error('locale apply failed'))
        await expect(pending).resolves.toMatchObject({
          saved: true,
          applicationFailed: true,
        })
        await expect(
          handlers[Commands.UpdateSettings]!({ app: { language } })
        ).resolves.toMatchObject({ saved: true })
        expect(applyLocale).toHaveBeenCalledTimes(2)
      }
    )

    it('SetTaskBtTracker validates engineGid ownership before mutating trackers', async () => {
      const ctx = makeCoreCtx()
      ctx.trackerManager.setBtTracker.mockResolvedValue(undefined)
      ctx.taskManager.getByEngineTaskId
        .mockReturnValueOnce({ id: 'task-1' })
        .mockReturnValueOnce(undefined)
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await handlers[Commands.SetTaskBtTracker]?.({
        taskId: 'task-1',
        engineGid: 'gid-1',
        trackers: ['http://a'],
      })
      expect(ctx.trackerManager.setBtTracker).toHaveBeenCalledWith(
        'task-1',
        'gid-1',
        ['http://a']
      )

      ctx.trackerManager.setBtTracker.mockClear()
      await expect(
        handlers[Commands.SetTaskBtTracker]?.({
          taskId: 'task-1',
          engineGid: 'gid-x',
          trackers: [],
        })
      ).rejects.toThrow('Tracker task changed')
      expect(ctx.trackerManager.setBtTracker).not.toHaveBeenCalled()
    })

    it('handles InstallPlugin incompatibility, confirm, cancel, grants, and uninstall', async () => {
      const ctx = makeCoreCtx()
      ctx.stagePluginInstall.mockRejectedValueOnce(
        new PluginEngineVersionTooOld('>=2.0.0-beta.47 <3.0.0', '2.0.0-beta.46')
      )
      ctx.pluginInstaller.commit.mockResolvedValue({ pluginId: 'test.plugin' })
      ctx.pluginInstaller.uninstall.mockResolvedValue(undefined)
      ctx.pluginGrants.updateGrants.mockResolvedValue({ notify: 'granted' })
      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      await expect(
        handlers[Commands.InstallPlugin]?.({
          sourceType: 'local',
          absPath: '/tmp/fixture.moext',
          fileHash: 'a'.repeat(64),
        })
      ).resolves.toEqual({
        incompatible: {
          required: '>=2.0.0-beta.47 <3.0.0',
          hostVersion: '2.0.0-beta.46',
        },
      })
      expect(ctx.eventBus.emit).not.toHaveBeenCalled()

      await expect(
        handlers[Commands.ConfirmPluginInstall]?.({
          stagingId: 's1',
          grants: { notify: 'denied' },
        })
      ).resolves.toEqual({ ok: true, pluginId: 'test.plugin' })
      expect(ctx.pluginInstaller.commit).toHaveBeenCalledWith(
        's1',
        { notify: 'denied' },
        ctx.pluginHost
      )
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(Events.PluginInstalled, {
        pluginId: 'test.plugin',
      })

      await handlers[Commands.CancelPluginInstall]?.({ stagingId: 's1' })
      expect(ctx.pluginInstaller.cancel).toHaveBeenCalledWith('s1')

      await expect(
        handlers[Commands.UpdatePluginGrants]?.({
          pluginId: 'test.plugin',
          patch: { notify: 'granted' },
        })
      ).resolves.toEqual({ ok: true, grants: { notify: 'granted' } })

      await expect(
        handlers[Commands.UninstallPlugin]?.({ pluginId: 'test.plugin' })
      ).resolves.toEqual({ ok: true })
      expect(ctx.pluginInstaller.uninstall).toHaveBeenCalledWith(
        'test.plugin',
        ctx.pluginHost
      )
      expect(ctx.settingsManager.removePluginConfig).toHaveBeenCalledWith(
        'test.plugin'
      )
      expect(ctx.eventBus.emit).toHaveBeenCalledWith(Events.PluginUninstalled, {
        pluginId: 'test.plugin',
      })
    })

    it('handles MoveTasks, PauseTasks, RetryTasks, RemoveTask/RemoveTasks, StopSeedingTask, and BT storage contract', async () => {
      const queue = ['first', 'second']
      const persistTask = vi.fn(async () => {})
      const ctx = makeCoreCtx({
        persistTask,
        fileCleanupService: { cleanup: vi.fn().mockResolvedValue(undefined) },
        torrentMetaStore: { remove: vi.fn().mockResolvedValue(undefined) },
      })
      Object.assign(ctx.adapter, {
        listWaitingTaskIds: vi.fn(async () => [...queue]),
        changePosition: vi.fn(async () => {
          queue.reverse()
          return 0
        }),
        pauseTask: vi.fn(async (gid: string) => {
          if (gid === 'gid-2') throw new Error('engine rejected')
        }),
        getTaskStatus: vi.fn().mockResolvedValue(null),
        forceRemoveTask: vi.fn().mockResolvedValue(undefined),
        removeDownloadResult: vi.fn().mockResolvedValue(undefined),
      })
      ;(ctx.taskManager as Record<string, unknown>).set = vi.fn()
      ;(ctx.taskManager as Record<string, unknown>).remove = vi.fn()
      const taskMap = new Map<string, Record<string, unknown>>([
        [
          'task-second',
          {
            id: 'task-second',
            engineTaskId: 'second',
            status: TaskStatus.Paused,
          },
        ],
        [
          't-1',
          {
            id: 't-1',
            engineTaskId: 'gid-1',
            status: TaskStatus.Downloading,
            instances: [],
          },
        ],
        [
          't-2',
          {
            id: 't-2',
            engineTaskId: 'gid-2',
            status: TaskStatus.Downloading,
            instances: [],
          },
        ],
        [
          'magnet-timeout',
          {
            id: 'magnet-timeout',
            status: TaskStatus.Error,
            type: TaskType.Magnet,
            torrentMetaPath: null,
            instances: [
              {
                phase: TaskInstancePhase.MagnetMetadataResolution,
                uris: ['magnet:?xt=urn:btih:timeout'],
              },
            ],
          },
        ],
        [
          'remove-me',
          {
            id: 'remove-me',
            engineTaskId: 'gid-remove',
            diskPath: '/downloads/remove-me',
            type: TaskType.Http,
            status: TaskStatus.Completed,
            torrentMetaPath: null,
            instances: [],
          },
        ],
        [
          'm-seeding',
          {
            id: 'm-seeding',
            engineTaskId: 'g-seeding',
            status: TaskStatus.Seeding,
            finishedAt: null,
            errorMessage: null,
            errorCode: null,
            instances: [],
          },
        ],
      ])
      ctx.taskManager.getById.mockImplementation((id: string) =>
        taskMap.get(id)
      )
      ctx.motrixDatabase.getTask.mockReturnValue(null)
      ;(ctx.motrixDatabase as Record<string, unknown>).saveTaskWithInstances =
        vi.fn()

      const { handlers } = buildCoreCommandHandlers(
        ctx as unknown as CoreCommandContext
      )

      // MoveTasks
      await expect(
        handlers[Commands.MoveTasks]?.({
          taskIds: ['task-second'],
          direction: 'up',
        })
      ).resolves.toEqual({ moved: ['task-second'], unchanged: [], failed: [] })
      expect(queue).toEqual(['second', 'first'])
      await expect(
        handlers[Commands.MoveTasks]?.({ taskIds: [], direction: 'up' })
      ).rejects.toThrow()
      await expect(
        handlers[Commands.MoveTasks]?.({
          taskIds: ['task-second'],
          direction: 'sideways',
        })
      ).rejects.toThrow()

      // PauseTasks
      await expect(
        handlers[Commands.PauseTasks]?.(['t-1', 't-2'])
      ).resolves.toEqual({
        succeeded: ['t-1'],
        failed: [{ taskId: 't-2', reason: 'engine rejected' }],
      })
      await expect(handlers[Commands.PauseTasks]?.([])).rejects.toThrow()
      await expect(handlers[Commands.PauseTasks]?.('t-1')).rejects.toThrow()

      // RetryTasks (unresolved magnet)
      await expect(
        handlers[Commands.RetryTasks]?.(['magnet-timeout'])
      ).resolves.toEqual({ succeeded: ['magnet-timeout'], failed: [] })
      expect(ctx.magnetTracker.retryMetadata).toHaveBeenCalledWith(
        'magnet-timeout'
      )

      // StopSeedingTask
      await expect(
        handlers[Commands.StopSeedingTask]?.('m-seeding')
      ).resolves.toEqual({
        ok: true,
      })
      expect(persistTask).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'm-seeding',
          status: TaskStatus.Completed,
        })
      )

      // RemoveTask + RemoveTasks
      await expect(
        handlers[Commands.RemoveTask]?.({
          taskId: 'remove-me',
          deleteWithFiles: false,
        })
      ).resolves.toEqual({ ok: true })
      expect(ctx.runTaskMutation).toHaveBeenCalledWith(
        ['remove-me'],
        expect.any(Function)
      )
      expect(ctx.taskPersistence.runExclusivePersistence).toHaveBeenCalled()
      await expect(
        handlers[Commands.RemoveTasks]?.({
          taskIds: ['remove-me'],
          deleteWithFiles: false,
        })
      ).resolves.toEqual({ succeeded: ['remove-me'], failed: [] })

      // CreateTask magnet selection swap lock
      await expect(
        handlers[Commands.CreateTask]?.({
          type: 'bt',
          payload: { kind: 'torrent-base64', base64: 'AAAA' },
          selectedFiles: [0],
          saveDir: '/downloads',
          existingTaskId: 'metadata-task',
        })
      ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' })
      expect(ctx.runTaskMutation).toHaveBeenCalledWith(
        ['metadata-task'],
        expect.any(Function)
      )

      // BT storage contract
      await expect(
        handlers[Commands.ChangeBtStorage]?.({ taskId: 'bt', mode: 'move' })
      ).rejects.toThrow()
      await expect(
        handlers[Commands.ChangeBtStorage]?.({ taskId: 'bt', mode: 'recheck' })
      ).resolves.toEqual({ error: 'unavailable' })
      await expect(handlers[Commands.CancelBtStorage]?.('bt')).resolves.toEqual(
        {
          ok: true,
        }
      )
    })
  })
})
