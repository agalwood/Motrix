import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MainProcessWorkCoordinator } from './main-process-work-coordinator'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, reject, resolve }
}

describe('MainProcessWorkCoordinator', () => {
  it('queues read-only refreshes without invalidating the power action', async () => {
    const coordinator = new MainProcessWorkCoordinator()
    const lease = coordinator.prepareForPowerAction()
    const read = vi.fn(async () => 'snapshot')
    const query = coordinator.run(read, false)
    await lease.drain()
    expect(lease.hasIncomingWork()).toBe(false)
    expect(read).not.toHaveBeenCalled()
    lease.release()
    await expect(query).resolves.toBe('snapshot')
  })

  it('holds new work, reports the arrival, and resumes it without dropping operations', async () => {
    const coordinator = new MainProcessWorkCoordinator()
    const prior = deferred<void>()
    const original = coordinator.run(() => prior.promise)
    const lease = coordinator.prepareForPowerAction()
    const later = vi.fn(async () => 'accepted')
    const queued = coordinator.run(later)
    expect(lease.hasIncomingWork()).toBe(true)
    let drained = false
    const drain = lease.drain().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    expect(later).not.toHaveBeenCalled()
    prior.resolve()
    await Promise.all([original, drain])
    expect(later).not.toHaveBeenCalled()
    lease.release()
    lease.release()
    await expect(queued).resolves.toBe('accepted')
    expect(later).toHaveBeenCalledOnce()
  })

  it('rejects held work after permanent shutdown rather than reopening admission', async () => {
    const coordinator = new MainProcessWorkCoordinator()
    const lease = coordinator.prepareForPowerAction()
    const operation = vi.fn(async () => {})
    const queued = coordinator.run(operation)
    const rejected = expect(queued).rejects.toThrow('stopped')
    await coordinator.stopAndDrain()
    lease.release()
    await rejected
    expect(operation).not.toHaveBeenCalled()
  })

  it('drains startup restore and a waiting query before Activity and SQLite close', async () => {
    const coordinator = new MainProcessWorkCoordinator()
    const restore = deferred<void>()
    const order: string[] = []

    const startup = coordinator.startStartup(async () => {
      order.push('restore-started')
      await restore.promise
      order.push('anchors-recorded')
    })
    const query = coordinator.run(async () => {
      await coordinator.waitForStartup()
      order.push('query-snapshot')
    })

    const shutdown = (async () => {
      await coordinator.stopAndDrain()
      order.push('activity-disposed')
      order.push('database-closed')
    })()

    await vi.waitFor(() => {
      expect(order).toEqual(['restore-started'])
    })

    restore.resolve()
    await Promise.all([startup, query, shutdown])

    expect(order).toEqual([
      'restore-started',
      'anchors-recorded',
      'query-snapshot',
      'activity-disposed',
      'database-closed',
    ])
  })

  it('settles the startup barrier on failure and rejects work after shutdown', async () => {
    const coordinator = new MainProcessWorkCoordinator()
    const startupError = new Error('restore failed')

    await expect(
      coordinator.startStartup(async () => {
        throw startupError
      })
    ).rejects.toBe(startupError)
    await expect(coordinator.waitForStartup()).resolves.toBeUndefined()
    await coordinator.stopAndDrain()

    await expect(coordinator.run(async () => undefined)).rejects.toThrow(
      'stopped'
    )
  })

  it('aborts a Phase 2 resource install when shutdown wins an await', async () => {
    const coordinator = new MainProcessWorkCoordinator()
    const phaseTwo = deferred<void>()
    const order: string[] = []

    const bootstrap = coordinator.run(async () => {
      order.push('phase-two-started')
      await phaseTwo.promise
      if (!coordinator.isAccepting()) {
        order.push('phase-two-aborted')
        return
      }
      order.push('database-opened')
    })
    const shutdown = (async () => {
      await coordinator.stopAndDrain()
      order.push('activity-disposed')
      order.push('database-closed')
    })()

    await vi.waitFor(() => {
      expect(order).toEqual(['phase-two-started'])
    })
    phaseTwo.resolve()
    await Promise.all([bootstrap, shutdown])

    expect(order).toEqual([
      'phase-two-started',
      'phase-two-aborted',
      'activity-disposed',
      'database-closed',
    ])
  })

  it('lets cancellation teardown release blocked startup before awaiting drain', async () => {
    const coordinator = new MainProcessWorkCoordinator()
    const blocked = deferred<void>()
    const order: string[] = []

    const startup = coordinator.startStartup(async () => {
      order.push('startup-blocked')
      await blocked.promise
      order.push('startup-released')
    })
    const cleanup = (async () => {
      const drain = coordinator.stopAndDrain()
      order.push('work-gated')
      order.push('engine-stop')
      blocked.resolve()
      await drain
      order.push('activity-disposed', 'database-closed')
    })()

    await Promise.all([startup, cleanup])

    expect(order).toEqual([
      'work-gated',
      'engine-stop',
      'startup-blocked',
      'startup-released',
      'activity-disposed',
      'database-closed',
    ])
  })

  it('tracks the production ready bootstrap before any database-backed phase', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const bootstrapDeclaration = source.indexOf(
      'async function initializeMainProcess()'
    )
    const databaseOpen = source.indexOf('motrixDb.init()')
    const trackedBootstrap = source.indexOf(
      'mainProcessWork.run(initializeMainProcess)'
    )
    const ingressClose = source.indexOf(
      "const ingressClose = safely('ipc-ingress'"
    )
    const shutdownGate = source.indexOf(
      'mainProcessWork.stopAndDrain()',
      ingressClose
    )
    const awaitIngressClose = source.indexOf('await ingressClose', shutdownGate)

    expect(bootstrapDeclaration).toBeGreaterThan(-1)
    expect(databaseOpen).toBeGreaterThan(bootstrapDeclaration)
    expect(trackedBootstrap).toBeGreaterThan(databaseOpen)
    expect(ingressClose).toBeGreaterThan(-1)
    expect(shutdownGate).toBeGreaterThan(ingressClose)
    expect(awaitIngressClose).toBeGreaterThan(shutdownGate)
  })

  it('destroys renderers before removing IPC handlers during shutdown', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const performCleanup = source.indexOf('function performCleanup()')
    const removeHandlers = source.indexOf(
      "const ingressClose = safely('ipc-ingress'",
      performCleanup
    )
    const beginShutdown = source.indexOf('function beginShutdown()')
    const prepareEngine = source.indexOf(
      'supervisor?.prepareForShutdown()',
      beginShutdown
    )
    const destroyRenderers = source.indexOf(
      'windowManager?.destroyAll()',
      beginShutdown
    )
    const callCleanup = source.indexOf(
      'void performCleanup()',
      destroyRenderers
    )

    expect(performCleanup).toBeGreaterThan(-1)
    expect(removeHandlers).toBeGreaterThan(performCleanup)
    expect(beginShutdown).toBeGreaterThan(-1)
    expect(prepareEngine).toBeGreaterThan(beginShutdown)
    expect(prepareEngine).toBeLessThan(destroyRenderers)
    expect(destroyRenderers).toBeGreaterThan(beginShutdown)
    expect(callCleanup).toBeGreaterThan(destroyRenderers)
  })

  it('captures durable Activity gap origins before recovery and observes state after recovery', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const captureOrigins = source.indexOf('captureRecoveredAnchorOrigins(')
    const recovery = source.indexOf('recoveryService.recoverOnStartup()')
    const observedAnchors = source.indexOf('recordRecoveredAnchors(')

    expect(captureOrigins).toBeGreaterThan(-1)
    expect(recovery).toBeGreaterThan(captureOrigins)
    expect(observedAnchors).toBeGreaterThan(recovery)
  })

  it('publishes restored tasks after startup recovery', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const restore = source.indexOf('await sessionManager.restore(')
    const recovery = source.indexOf('recoveryService.recoverOnStartup()')
    // The post-recovery snapshot bypasses the coalescing window: the
    // renderer's first paint must not wait 16 ms behind a startup barrier.
    const publish = source.indexOf('publishTaskUpdateNow()', recovery)

    expect(restore).toBeGreaterThan(-1)
    expect(recovery).toBeGreaterThan(restore)
    expect(publish).toBeGreaterThan(recovery)
  })

  it('routes restored and notified HTTP migrations through the drained completion retry owner', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const restore = source.indexOf('await sessionManager.restore(')
    const restoreEnd = source.indexOf(
      'await sessionManager.recoverLegacyTaskLost',
      restore
    )
    const notification = source.indexOf('bindEngineCompletionAndPolling(')
    const autoSave = source.indexOf(
      'sessionManager.startAutoSave(',
      notification
    )
    const polling = source.indexOf('pollingScheduler.start()', autoSave)
    const cleanup = source.indexOf('new CompletedEngineTaskCleanup(')
    const cleanupEnd = source.indexOf('supervisor.setStartupGuard(', cleanup)

    expect(source.slice(restore, restoreEnd)).toContain(
      'completedEngineTaskCleanup.observe(snapshot)'
    )
    expect(source.slice(restore, restoreEnd)).not.toContain('finalizeTask(')
    expect(source.slice(notification, autoSave)).toContain(
      'await completedEngineTaskCleanup.observe('
    )
    expect(autoSave).toBeGreaterThan(restoreEnd)
    expect(polling).toBeGreaterThan(autoSave)
    expect(source.slice(cleanup, cleanupEnd)).toContain('finalizeLegacyHttp:')
    // The queue holds the mutation lock while checking its owner. The verified
    // finalizer must not acquire the same non-reentrant lock a second time.
    expect(source.slice(cleanup, cleanupEnd)).toContain(
      'runTaskMutation: undefined'
    )
    expect(source).toContain('completedEngineTaskCleanup?.stopAndDrain()')
  })

  it('anchors an authoritative reconnect poll before recording its samples', () => {
    const mainSource = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    expect(mainSource).toContain('createPolledTasksHandler({')
    expect(mainSource).toContain('recordAuthoritativeReconnectAnchors(')
    expect(mainSource).toContain('recordSamples(tasks)')

    const source = readFileSync(
      path.resolve(
        process.cwd(),
        'src/core/host/runtime/polled-tasks-reconciler.ts'
      ),
      'utf8'
    )
    const handler = source.indexOf('export function createPolledTasksHandler(')
    const reconnectAnchor = source.indexOf(
      'recordAuthoritativeReconnectAnchors?.(tasks)',
      handler
    )
    const samples = source.indexOf('recordSamples?.(tasks)', reconnectAnchor)

    expect(handler).toBeGreaterThan(-1)
    expect(reconnectAnchor).toBeGreaterThan(handler)
    expect(samples).toBeGreaterThan(reconnectAnchor)
  })

  it('rejects retired engine ownership before orphan adoption', () => {
    const mainSource = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    expect(mainSource).toContain('createPolledTasksHandler({')

    const source = readFileSync(
      path.resolve(
        process.cwd(),
        'src/core/host/runtime/polled-tasks-reconciler.ts'
      ),
      'utf8'
    )
    const handler = source.indexOf('export function createPolledTasksHandler(')
    const retiredGate = source.indexOf(
      'taskManager.isEngineTaskIdRetired(raw.gid)',
      handler
    )
    const orphanId = source.indexOf('const id = newTaskId()', handler)

    expect(handler).toBeGreaterThan(-1)
    expect(retiredGate).toBeGreaterThan(handler)
    expect(orphanId).toBeGreaterThan(retiredGate)
  })

  it('persists an engine-discovered parent before Activity samples and publication', () => {
    const mainSource = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    expect(mainSource).toContain(
      'taskInspectorActivityRuntime.parentTaskCreated('
    )

    const source = readFileSync(
      path.resolve(
        process.cwd(),
        'src/core/host/runtime/polled-tasks-reconciler.ts'
      ),
      'utf8'
    )
    const handler = source.indexOf('export function createPolledTasksHandler(')
    const discoveredTask = source.indexOf(
      'const discoveredTask: DownloadTask =',
      handler
    )
    const parentBarrier = source.indexOf(
      'await createParent(discoveredTask',
      discoveredTask
    )
    const persistParent = source.indexOf(
      'persistTask(discoveredTask)',
      parentBarrier
    )
    const publish = source.indexOf(
      'taskManager.set(id, discoveredTask)',
      persistParent
    )
    const samples = source.indexOf('recordSamples?.(tasks)', publish)

    expect(discoveredTask).toBeGreaterThan(handler)
    expect(parentBarrier).toBeGreaterThan(discoveredTask)
    expect(persistParent).toBeGreaterThan(parentBarrier)
    expect(publish).toBeGreaterThan(persistParent)
    expect(samples).toBeGreaterThan(publish)
  })

  it('starts bridge cancellation and stops the engine before awaiting general shell work', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const cleanup = source.indexOf('function performCleanup()')
    const cancellation = source.indexOf(
      'const cancellationDrain = Promise.all([',
      cleanup
    )
    const bridge = source.indexOf("safely('bridge'", cancellation)
    const media = source.indexOf("safely('media-transfers'", cancellation)
    const drain = source.indexOf('await mediaDrain', cancellation)
    const engine = source.indexOf("safely('engine'", cancellation)
    const shellDrain = source.indexOf(
      "await safely('main-process-work'",
      cleanup
    )

    expect(cancellation).toBeGreaterThan(cleanup)
    expect(bridge).toBeGreaterThan(cancellation)
    expect(media).toBeGreaterThan(cancellation)
    expect(drain).toBeGreaterThan(Math.max(bridge, media))
    expect(engine).toBeGreaterThan(drain)
    expect(source.slice(bridge, engine)).not.toContain(
      'await cancellationDrain'
    )
    expect(shellDrain).toBeGreaterThan(bridge)
    expect(shellDrain).toBeGreaterThan(engine)
  })

  it('drains tracker resume compensation before Session and engine teardown', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const cleanup = source.indexOf('function performCleanup()')
    const trackerDrain = source.indexOf(
      "await safely('tracker', () => trackerManager?.stopAndDrain())",
      cleanup
    )
    const sessionDrain = source.indexOf(
      "safely('session', () => sessionManager?.stopAndDrain())",
      trackerDrain
    )
    const engineStop = source.indexOf(
      "safely('engine', () => supervisor?.stop())",
      trackerDrain
    )

    expect(trackerDrain).toBeGreaterThan(cleanup)
    expect(sessionDrain).toBeGreaterThan(trackerDrain)
    expect(engineStop).toBeGreaterThan(trackerDrain)
  })

  it('shares live ffmpeg detection and command schemas across the Electron plugin runtime', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/main/index.ts'),
      'utf8'
    )
    const detector = source.indexOf('const detectPluginFfmpeg = async () =>')
    const host = source.indexOf('const activePluginHost = new PluginHost({')
    const hostDetector = source.indexOf(
      'ffmpegDetect: detectPluginFfmpeg',
      host
    )
    const commandSystem = source.indexOf(
      'const commandSystem = wireCommandSystem({',
      host
    )
    const installer = source.indexOf(
      'const pluginInstaller = new PluginInstaller({',
      commandSystem
    )
    const schemaCache = source.indexOf(
      'schemaCache: commandSystem.schemas',
      installer
    )
    const installerDetector = source.indexOf(
      'ffmpegDetect: detectPluginFfmpeg',
      installer
    )

    expect(detector).toBeGreaterThan(-1)
    expect(hostDetector).toBeGreaterThan(host)
    expect(commandSystem).toBeGreaterThan(hostDetector)
    expect(installer).toBeGreaterThan(commandSystem)
    expect(schemaCache).toBeGreaterThan(installer)
    expect(installerDetector).toBeGreaterThan(schemaCache)
  })
})
