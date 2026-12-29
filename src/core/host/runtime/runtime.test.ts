import { EventBus } from '@core/events/event-bus'
import { getLogger } from '@core/logger'
import { SettingsManager } from '@core/settings/settings-manager'
import { TaskManager } from '@core/task/task-manager'
import { Events } from '@shared/protocol/events'
import { EngineState } from '@shared/types/engine'
import { describe, expect, it, vi } from 'vitest'
import {
  bindEngineCompletionAndPolling,
  registerCoreRuntimeSubscribers,
} from './engine-wiring'
import { createPolledTasksHandler } from './polled-tasks-reconciler'
import { dispatchSettingsChangedEvents } from './settings-change-dispatcher'

describe('core host runtime helpers', () => {
  describe('dispatchSettingsChangedEvents', () => {
    it('refreshes open media drafts when only automatic recognition changes', () => {
      const old = new SettingsManager('/unused-settings.json').get()
      const updated = structuredClone(old)
      updated.media.autoDetectMediaLinks = false
      const eventBus = new EventBus()
      const refresh = vi.fn()
      eventBus.on(Events.MediaToolsChanged, refresh)
      dispatchSettingsChangedEvents(old, updated, {
        eventBus,
        geoipManager: { onSettingsChanged: vi.fn() },
        speedLimitController: { recompute: vi.fn() },
        scheduleGeoipChange: vi.fn(),
      })
      expect(refresh).toHaveBeenCalledOnce()
    })
    it('emits only changed domain events and forwards geoip/speedLimit updates', () => {
      const defaults = new SettingsManager('/unused-settings.json').get()
      const updated = structuredClone(defaults)
      updated.media.ytdlpEnabled = !defaults.media.ytdlpEnabled
      updated.app.reduceMotion = !defaults.app.reduceMotion
      updated.speedLimit.turtle =
        defaults.speedLimit.turtle === 'on' ? 'off' : 'on'
      updated.geoip.enabled = !defaults.geoip.enabled

      const eventBus = new EventBus()
      const emitted: Array<{ event: string; payload: unknown }> = []
      const emitSpy = vi.spyOn(eventBus, 'emit').mockImplementation(((
        event: string,
        payload?: unknown
      ) => {
        emitted.push({ event, payload })
      }) as typeof eventBus.emit)

      const recompute = vi.fn().mockResolvedValue(undefined)
      const onSettingsChanged = vi.fn().mockResolvedValue(undefined)
      const scheduled: Array<() => Promise<void>> = []

      dispatchSettingsChangedEvents(defaults, updated, {
        eventBus,
        geoipManager: { onSettingsChanged },
        speedLimitController: { recompute },
        scheduleGeoipChange: (op) => {
          scheduled.push(op)
          void op()
        },
      })

      expect(emitSpy).toHaveBeenCalledWith(Events.SettingsChanged, {
        old: defaults,
        updated,
      })
      expect(emitted.map((e) => e.event)).toEqual([
        Events.SettingsChanged,
        Events.MediaToolsChanged,
        Events.ReducedMotionChanged,
      ])
      expect(recompute).toHaveBeenCalledOnce()
      expect(scheduled).toHaveLength(1)
      expect(onSettingsChanged).toHaveBeenCalledWith(
        defaults.geoip,
        updated.geoip
      )
    })
  })

  describe('createPolledTasksHandler', () => {
    it('skips reconciliation when engine is not ready and publishes when new task is adopted', async () => {
      const taskManager = new TaskManager()
      const publishTaskUpdate = vi.fn()
      const persistTask = vi.fn().mockResolvedValue(undefined)
      const createParent = vi.fn(async (_t, persist) => {
        await persist()
      })
      const recordSamples = vi.fn()
      const recordAuthoritativeReconnectAnchors = vi
        .fn()
        .mockResolvedValue(undefined)

      let state: EngineState = EngineState.Stopped
      const handler = createPolledTasksHandler({
        supervisor: { getState: () => state },
        rpcClient: { tellStatus: vi.fn() },
        taskManager,
        sessionManager: { requestSave: vi.fn().mockResolvedValue(undefined) },
        occurrenceDispatcher: {
          dispatch: vi.fn(),
        } as unknown as Parameters<
          typeof createPolledTasksHandler
        >[0]['occurrenceDispatcher'],
        persistTask,
        persistTaskWithOccurrence: vi.fn().mockResolvedValue(undefined),
        publishTaskUpdate,
        log: getLogger('test:polled-tasks'),
        retireMetadataGid: vi.fn(),
        shouldSkipRawTask: (raw) => raw.gid === 'skip-me',
        runTaskMutation: async (_ids, op) => op(),
        createParent,
        recordAuthoritativeReconnectAnchors,
        recordSamples,
      })

      await handler([], 'authoritative-poll')
      expect(recordSamples).not.toHaveBeenCalled()

      state = EngineState.Ready
      await handler(
        [
          {
            gid: 'skip-me',
            status: 'active',
            totalLength: '100',
            completedLength: '0',
            uploadLength: '0',
            downloadSpeed: '0',
            uploadSpeed: '0',
            connections: '0',
            numSeeders: '0',
            seeder: 'false',
            pieceLength: '1048576',
            numPieces: '1',
            dir: '/tmp',
            files: [],
          },
          {
            gid: 'gid-1',
            status: 'active',
            totalLength: '1024',
            completedLength: '512',
            uploadLength: '0',
            downloadSpeed: '100',
            uploadSpeed: '0',
            connections: '1',
            numSeeders: '0',
            seeder: 'false',
            pieceLength: '1048576',
            numPieces: '1',
            dir: '/tmp',
            files: [
              {
                index: '1',
                path: '/tmp/a.bin',
                length: '1024',
                completedLength: '512',
                selected: 'true',
                uris: [{ uri: 'https://example.com/a.bin', status: 'used' }],
              },
            ],
          },
        ],
        'authoritative-poll'
      )

      expect(taskManager.getAll()).toHaveLength(1)
      expect(taskManager.getByEngineTaskId('gid-1')).toBeDefined()
      expect(createParent).toHaveBeenCalledOnce()
      expect(persistTask).toHaveBeenCalledOnce()
      expect(recordAuthoritativeReconnectAnchors).toHaveBeenCalledOnce()
      expect(recordSamples).toHaveBeenCalledOnce()
      expect(publishTaskUpdate).toHaveBeenCalledOnce()
    })
  })

  describe('registerCoreRuntimeSubscribers & bindEngineCompletionAndPolling', () => {
    it('registers all four occurrence consumers and forwards all 6 aria2 RPC notifications', () => {
      const registeredNames: string[] = []
      const occurrenceDispatcher = {
        register: vi.fn((name: string) => {
          registeredNames.push(name)
        }),
      }
      const eventBus = new EventBus()
      registerCoreRuntimeSubscribers({
        motrixDb: {
          deleteEngineNotificationLedgerBefore: vi.fn(),
        } as unknown as Parameters<
          typeof registerCoreRuntimeSubscribers
        >[0]['motrixDb'],
        eventBus,
        notificationCenter: {
          notify: vi.fn(),
        } as unknown as Parameters<
          typeof registerCoreRuntimeSubscribers
        >[0]['notificationCenter'],
        occurrenceDispatcher: occurrenceDispatcher as unknown as Parameters<
          typeof registerCoreRuntimeSubscribers
        >[0]['occurrenceDispatcher'],
        taskManager: new TaskManager(),
        log: getLogger('test:runtime-sub'),
        recordInspectorOccurrence: vi.fn(),
        dnsFallbackConsumer: { name: 'dns-fallback', consume: vi.fn() },
      })

      expect(registeredNames).toEqual([
        'task-inspector-activity-timeline',
        'failure-log',
        'notification-center',
        'dns-fallback',
      ])

      const rpcCallbacks: Record<string, (ev: unknown) => void> = {}
      const makeSub = (key: string) =>
        vi.fn((cb: (ev: unknown) => void) => {
          rpcCallbacks[key] = cb
          return vi.fn()
        })
      const handleNotification = vi.fn()
      const unsubs = bindEngineCompletionAndPolling({
        adapter: {
          onBtDownloadComplete: vi.fn(),
          onDownloadComplete: vi.fn(),
        } as unknown as Parameters<
          typeof bindEngineCompletionAndPolling
        >[0]['adapter'],
        rpcClient: {
          onDownloadStart: makeSub('start'),
          onDownloadPause: makeSub('pause'),
          onDownloadComplete: makeSub('complete'),
          onDownloadStop: makeSub('stop'),
          onDownloadError: makeSub('error'),
          onBtDownloadComplete: makeSub('btComplete'),
        } as unknown as Parameters<
          typeof bindEngineCompletionAndPolling
        >[0]['rpcClient'],
        pollingScheduler: {
          handleNotification,
        } as unknown as Parameters<
          typeof bindEngineCompletionAndPolling
        >[0]['pollingScheduler'],
        taskManager: new TaskManager(),
        buildFinalizeDeps: vi.fn(),
        runShellAsyncWork: vi.fn(),
        log: getLogger('test:polling-bind'),
      })

      expect(unsubs).toHaveLength(6)
      rpcCallbacks.start({ gid: '1' })
      rpcCallbacks.btComplete({ gid: '2' })
      expect(handleNotification).toHaveBeenCalledWith('aria2.onDownloadStart', {
        gid: '1',
      })
      expect(handleNotification).toHaveBeenCalledWith(
        'aria2.onBtDownloadComplete',
        { gid: '2' }
      )
    })
  })
})
