// Child process for the publication crash test. The parent keeps the engine
// and origin alive while replacing this host at each durable boundary.
import { readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { NOOP_TASK_ACTIVITY_RECORDER } from '@core/activity'
import { JsonRpcProtocol } from '@core/engine/aria2/json-rpc-protocol'
import { WebSocketTransport } from '@core/engine/aria2/web-socket-transport'
import { TaijiAdapter } from '@core/engine/taiji/taiji-adapter'
import { TaijiRpcClient } from '@core/engine/taiji/taiji-rpc-client'
import { MotrixDatabase } from '@core/session/motrix-database'
import { SessionManager } from '@core/session/session-manager'
import {
  type FinalizeTaskDeps,
  finalizeTask,
} from '@core/task/actions/finalize-task'
import { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import { reconcileHttpOutputs } from '@core/task/reconcile-http-outputs'
import { TaskManager } from '@core/task/task-manager'
import { TaskStatus, TransitionPhase } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'

async function run() {
  const [phase, directory, rawPort, gid, url] = process.argv.slice(2)
  const db = new MotrixDatabase(path.join(directory, 'motrix.db'))
  db.init()
  const transport = new WebSocketTransport()
  const rpc = new TaijiRpcClient(
    transport,
    new JsonRpcProtocol(transport),
    'integration-secret'
  )
  const adapter = new TaijiAdapter(rpc)
  const tasks = new TaskManager()
  const session = new SessionManager(tasks, rpc, db, adapter)
  const id = 'publication-recovery'
  const log = { info() {}, warn() {}, error() {} }
  const observed: string[] = []
  const dispatcher = new OccurrenceDispatcher({
    listUndispatched: () => db.listUndispatchedOccurrences(),
    markDispatched: (key) => db.markOccurrenceDispatched(key),
    log,
  })
  dispatcher.register('test-observer', (occ) => {
    observed.push(occ.occurrenceId)
  })
  async function barrier(name: string): Promise<never> {
    process.send?.({ name })
    // IPC and the RPC connection keep the process alive until SIGKILL.
    return new Promise(() => {})
  }
  try {
    await rpc.connect(Number(rawPort), {
      timeoutMs: 3000,
      retryIntervalMs: 100,
    })
    await adapter.connect()
    if (phase === 'publish') {
      const pending = makeDownloadTask({
        id,
        engineTaskId: gid,
        status: TaskStatus.Finalizing,
        transitionPhase: TransitionPhase.Renaming,
        saveDir: directory,
        filename: 'file.bin',
        name: 'file.bin',
        finalName: 'file.bin',
        diskPath: path.join(directory, 'file.bin.motrix'),
        finalPath: path.join(directory, 'file.bin'),
        uris: [url],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      await session.persistTask(pending)
    }
    await session.restore()
    if (!tasks.getById(id)) throw new Error('missing restored host task')
    const deps: FinalizeTaskDeps = {
      taskManager: {
        getById: (key) => tasks.getById(key),
        getAll: () => tasks.getAll(),
        set: (key, t) => tasks.set(key, t),
        setReservedEngineTaskOwner: (key, t, owner) =>
          tasks.setReservedEngineTaskOwner(key, t, owner),
        reserveEngineTaskId: (g) => tasks.reserveEngineTaskId(g),
        releaseEngineTaskIdReservation: (g) =>
          tasks.releaseEngineTaskIdReservation(g),
        retireEngineTaskIdReservation: (g) =>
          tasks.retireEngineTaskIdReservation(g),
        persist: (t) => session.persistTask(t),
      },
      adapter,
      fs: {
        renameAtomic: rename,
        removePathRecursive: (p) => rm(p, { recursive: true, force: true }),
      },
      torrentMetaStore: { read: readFile },
      settings: { get: () => ({ bt: { seedTime: 0, seedRatio: 0 } }) },
      eventBus: { emit() {} },
      activityRecorder: NOOP_TASK_ACTIVITY_RECORDER,
      log,
      publishTaskUpdate() {},
      publishTaskUpdateNow() {},
      occurrenceDispatcher: dispatcher,
      persistTaskWithOccurrence: (task, occ) =>
        session.persistTaskWithOccurrence(task, occ),
      commitFinalizedArtifact: async (input) => {
        if (!input.enginePublished || !input.occurrence)
          throw new Error('expected a native publication receipt')
        await session.persistTerminalHookBoundary(
          input.task,
          input.occurrence,
          {
            files: [
              {
                fileIndex: 0,
                path: input.targetPath,
                size: input.task.totalBytes,
                selected: true,
              },
            ],
            fileRebase: input.fileRebase,
            metadataOps: input.metadataOps,
            postDeliveries: [],
          }
        )
        if (phase === 'commit') await barrier('committed')
      },
    }
    // No completion or output-ready subscription: recovery reads receipts.
    await reconcileHttpOutputs(
      tasks.getAll(),
      adapter,
      (key) => finalizeTask(key, deps),
      log
    )
    if (phase === 'publish') {
      for (let n = 0; n < 200; n++) {
        if ((await adapter.getHttpOutput(gid)).state === 'published')
          await barrier('published')
        await delay(10)
      }
      throw new Error('publication did not finish')
    }
    if (phase !== 'replay') throw new Error('host missed its crash boundary')
    await dispatcher.drainAtStartup()
    await dispatcher.drainAtStartup()
    process.send?.({
      name: 'replayed',
      observed,
      status: db.getTask(id)?.task.aggStatus,
      files: db.getTaskFiles(id).map((file) => file.path),
    })
  } finally {
    adapter.dispose()
    rpc.disconnect()
    db.close()
  }
}
run()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => {
    process.disconnect?.()
  })
