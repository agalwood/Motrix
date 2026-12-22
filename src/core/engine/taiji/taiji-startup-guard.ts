import { isDeepStrictEqual } from 'node:util'
import { getLogger } from '@core/logger'
import type { TaskWithInstances } from '@core/session/motrix-database'
import type { StartupTaskIndex } from '@core/session/startup-task-index'
import { TaskInstancePhase } from '@shared/types/task'
import { z } from 'zod'
import { isNotFoundError } from '../aria2/error-utils'
import type {
  EngineStartupGuard,
  PreparedEngineStartup,
} from '../engine-startup-guard'
import type { TaijiRpcClient } from './taiji-rpc-client'

const log = getLogger('taiji-startup')
const AUTHORIZATION_CONCURRENCY = 4
const RELEASE_BATCH_SIZE = 1000
const startupTasks = z.array(
  z.tuple([z.string().regex(/^[0-9a-f]{16}$/), z.boolean()])
)

/** The engine holds all restored queues before any payload work can begin. */
export class TaijiStartupGuard implements EngineStartupGuard {
  constructor(
    private readonly deps: {
      createTaskReader: () => () => StartupTaskIndex
      countPending?: () => number
      authorizeResume?: (
        gid: string,
        owner: TaskWithInstances | undefined
      ) => Promise<boolean>
      rpc: Pick<
        TaijiRpcClient,
        | 'getGlobalOption'
        | 'tellStatus'
        | 'forceRemove'
        | 'changeGlobalOption'
        | 'getNativeCapabilities'
        | 'listStartupTasks'
        | 'releaseStartupTasks'
        | 'discardStartupTask'
      >
      removeResult: (gid: string) => Promise<void>
    }
  ) {}

  private async readStartupTasks(
    isStopping: () => boolean
  ): Promise<{ sessionId?: string; tasks: [string, boolean][] } | undefined> {
    const rpc = this.deps.rpc
    const { rpcExtensions } = await rpc.getNativeCapabilities()
    const methods = [
      'taiji.listStartupTasks',
      'taiji.releaseStartupTasks',
      'taiji.discardStartupTask',
    ]
    if (!methods.some((method) => rpcExtensions.includes(method))) {
      const options = await rpc.getGlobalOption()
      return {
        tasks: startupTasks.parse(
          JSON.parse(options['motrix-startup-tasks'] ?? 'null')
        ),
      }
    }
    if (!methods.every((method) => rpcExtensions.includes(method)))
      throw new Error('Incomplete Taiji startup authorization capability')
    let sessionId: string | undefined
    let after: string | undefined
    const tasks: [string, boolean][] = []
    while (!isStopping()) {
      const page = await rpc.listStartupTasks(after)
      if (!page.holdEnabled || (sessionId && sessionId !== page.sessionId))
        throw new Error('Taiji startup hold or session changed')
      sessionId = page.sessionId
      let last = after
      for (const task of page.tasks) {
        if (last && task.gid <= last)
          throw new Error('Invalid Taiji startup task order')
        tasks.push([task.gid, task.resume])
        last = task.gid
      }
      if (page.nextAfter === null) return { sessionId, tasks }
      if (!page.tasks.length || page.nextAfter !== last)
        throw new Error('Invalid Taiji startup cursor')
      after = page.nextAfter
    }
    return undefined
  }

  // A task ID may be reused after deletion. Never release someone else's
  // payload using the old owner's path authorization.
  private async authorizeRelease(
    gid: string,
    owner: TaskWithInstances | undefined
  ) {
    if (
      owner?.instances.some(
        (item) =>
          item.gid === gid && item.phase === TaskInstancePhase.BtDownload
      )
    ) {
      if (!owner.task.infoHash) return false
      try {
        const current = await this.deps.rpc.tellStatus(gid, ['gid', 'infoHash'])
        if (
          current.gid !== gid ||
          current.infoHash?.toLowerCase() !== owner.task.infoHash.toLowerCase()
        )
          return false
      } catch (error) {
        log.warn({ error, gid }, 'BT startup owner could not be confirmed')
        return false
      }
    }
    return this.deps.authorizeResume
      ? this.deps.authorizeResume(gid, owner)
      : true
  }

  // Only disposal is serial. The durable state may change while we await
  // the daemon, so check it again before each destructive operation.
  private async discard(
    gid: string,
    sessionId: string | undefined,
    read: () => StartupTaskIndex,
    isStopping: () => boolean
  ) {
    if (sessionId) {
      await this.deps.rpc.discardStartupTask(sessionId, gid)
      return
    }
    let state: string | undefined
    try {
      state = (await this.deps.rpc.tellStatus(gid)).status
    } catch (error) {
      if (!isNotFoundError(error)) throw error
    }
    if (isStopping()) return
    const current = read()
    if (current.held.has(gid) || !current.completed.has(gid)) return
    if (state && !['complete', 'error', 'removed'].includes(state))
      await this.deps.rpc.forceRemove(gid)
    if (isStopping()) return
    const latest = read()
    if (latest.held.has(gid) || !latest.completed.has(gid)) return
    await this.deps.removeResult(gid)
  }

  async prepare(args: readonly string[]): Promise<PreparedEngineStartup> {
    return {
      args: [...args],
      pendingTasks: this.deps.countPending?.(),
      reconcile: async (isStopping) => {
        const start = performance.now()
        const listing = await this.readStartupTasks(isStopping)
        if (!listing || isStopping()) return
        const listed = performance.now()
        const { tasks, sessionId } = listing
        if (!tasks.length) return
        const read = this.deps.createTaskReader()
        let policy = read()
        const release: string[] = []
        for (const [gid, resume] of tasks) {
          if (isStopping()) return
          if (policy.held.has(gid)) continue
          if (policy.completed.has(gid)) {
            await this.discard(gid, sessionId, read, isStopping)
            if (isStopping()) return
            policy = read()
          } else if (resume) release.push(gid)
        }
        const cleaned = performance.now()
        // Keep the hold until every mandatory cleanup has succeeded. NAS
        // checks are independent, but release order must match the inventory.
        let released = 0
        for (
          let offset = 0;
          offset < release.length;
          offset += RELEASE_BATCH_SIZE
        ) {
          if (isStopping()) return
          const before = read()
          const batch = release
            .slice(offset, offset + RELEASE_BATCH_SIZE)
            .filter(
              (gid) => !before.completed.has(gid) && !before.held.has(gid)
            )
          const approved: string[] = []
          const needsAuthorization =
            this.deps.authorizeResume ||
            batch.some((gid) =>
              before.owners
                .get(gid)
                ?.instances.some(
                  (item) => item.phase === TaskInstancePhase.BtDownload
                )
            )
          if (needsAuthorization) {
            for (let i = 0; i < batch.length; i += AUTHORIZATION_CONCURRENCY) {
              if (isStopping()) return
              const group = batch.slice(i, i + AUTHORIZATION_CONCURRENCY)
              const allowed = await Promise.all(
                group.map((gid) =>
                  this.authorizeRelease(
                    gid,
                    before.owners.get(gid) ?? undefined
                  )
                )
              )
              for (const [index, gid] of group.entries())
                if (allowed[index]) approved.push(gid)
            }
          }
          if (isStopping()) return
          const latest = read()
          const current = (needsAuthorization ? approved : batch).filter(
            (gid) =>
              !latest.completed.has(gid) &&
              !latest.held.has(gid) &&
              (before === latest ||
                isDeepStrictEqual(
                  before.owners.get(gid),
                  latest.owners.get(gid)
                ))
          )
          if (sessionId) {
            if (current.length)
              await this.deps.rpc.releaseStartupTasks(sessionId, current)
          } else {
            await this.deps.rpc.changeGlobalOption({
              'motrix-release-startup': JSON.stringify(current),
            })
          }
          released += current.length
        }
        log.info(
          {
            tasks: tasks.length,
            released,
            inventoryMs: Math.round(listed - start),
            cleanupMs: Math.round(cleaned - listed),
            authorizationMs: Math.round(performance.now() - cleaned),
          },
          'Taiji startup reconciliation complete'
        )
      },
    }
  }
}
