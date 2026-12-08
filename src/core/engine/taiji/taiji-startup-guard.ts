import { z } from 'zod'
import { isNotFoundError } from '../aria2/error-utils'
import type {
  EngineStartupGuard,
  PreparedEngineStartup,
} from '../engine-startup-guard'
import type { TaijiRpcClient } from './taiji-rpc-client'

const startupTasks = z.array(
  z.tuple([z.string().regex(/^[0-9a-f]{16}$/), z.boolean()])
)

/** The engine holds all restored queues before any payload work can begin. */
export class TaijiStartupGuard implements EngineStartupGuard {
  constructor(
    private readonly deps: {
      completedGids: () => ReadonlySet<string>
      heldGids?: () => ReadonlySet<string>
      authorizeResume?: (gid: string) => Promise<boolean>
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

  async prepare(args: readonly string[]): Promise<PreparedEngineStartup> {
    return {
      args: [...args],
      reconcile: async (isStopping) => {
        const listing = await this.readStartupTasks(isStopping)
        if (!listing || isStopping()) return
        const { tasks, sessionId } = listing
        const release: string[] = []
        for (const [gid, resume] of tasks) {
          if (isStopping()) return
          if (this.deps.heldGids?.().has(gid)) continue
          if (this.deps.completedGids().has(gid)) {
            if (sessionId) {
              await this.deps.rpc.discardStartupTask(sessionId, gid)
              continue
            }
            let state: string | undefined
            try {
              state = (await this.deps.rpc.tellStatus(gid)).status
            } catch (error) {
              if (!isNotFoundError(error)) throw error
            }
            if (isStopping()) return
            if (
              this.deps.heldGids?.().has(gid) ||
              !this.deps.completedGids().has(gid)
            )
              continue
            if (state && !['complete', 'error', 'removed'].includes(state))
              await this.deps.rpc.forceRemove(gid)
            if (isStopping()) return
            if (!this.deps.heldGids?.().has(gid))
              await this.deps.removeResult(gid)
          } else if (
            resume &&
            (!this.deps.authorizeResume ||
              (await this.deps.authorizeResume(gid)))
          ) {
            release.push(gid)
          }
        }
        if (isStopping()) return
        // Release only after every required cleanup succeeds. Holdings do not
        // rewrite persisted run intent, so a crash during reconciliation is retryable.
        for (let offset = 0; offset < release.length; offset += 1000) {
          if (isStopping()) return
          const current = release
            .slice(offset, offset + 1000)
            .filter(
              (gid) =>
                !this.deps.completedGids().has(gid) &&
                !this.deps.heldGids?.().has(gid)
            )
          if (sessionId) {
            if (current.length)
              await this.deps.rpc.releaseStartupTasks(sessionId, current)
          } else {
            await this.deps.rpc.changeGlobalOption({
              'motrix-release-startup': JSON.stringify(current),
            })
          }
        }
      },
    }
  }
}
