import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DIRECT_RESOURCE_METADATA_PROFILE } from '@core/engine/engine-adapter'
import { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import { MotrixDatabase } from '@core/session/motrix-database'
import { SessionManager } from '@core/session/session-manager'
import { ErrorCode } from '@shared/errors'
import { DEFAULT_ENGINE_SETTINGS } from '@shared/schemas/engine-settings'
import { DEFAULT_PROXY_SETTINGS } from '@shared/schemas/proxy-settings'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import {
  bundledAria2Exists,
  canBindLoopbackTcp,
  connectAdapter,
  spawnAria2ForTest,
} from '@test-utils/aria2'
import { directTaskUpdatePublication } from '@test-utils/task-update'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { clearStoppedTasks } from './actions/clear-stopped-tasks'
import { type ReAddTaskDeps, reAddTask } from './actions/re-add-task'
import { type RemoveTaskDeps, removeTask } from './actions/remove-task'
import { handleCreateTask } from './create-task-handler'
import { createGetTaskHttpRetryAvailabilityHandler } from './direct-task-retry'
import { FileCleanupServiceImpl } from './file-cleanup-service'
import { mergeEngineTask } from './merge-engine-task'
import { shouldEvictFromEngine } from './should-evict-from-engine'
import { TaskManager } from './task-manager'

const requireNativeHttpRetry =
  process.env.MOTRIX_REQUIRE_HTTP_RETRY_TEST === '1'
const nativeRetryEnvironmentAvailable =
  bundledAria2Exists() && canBindLoopbackTcp()

describe.skipIf(!requireNativeHttpRetry && !nativeRetryEnvironmentAvailable)(
  'native authenticated HTTP continuation',
  () => {
    beforeAll(() => {
      if (!nativeRetryEnvironmentAvailable)
        throw new Error(
          'Native HTTP retry tests require the target engine and loopback TCP access'
        )
    })
    it.for([
      { empty: false, restart: false },
      { empty: true, restart: false, route: 'switch' },
      { empty: true, restart: true, route: 'switch' },
      { empty: true, restart: true, route: 'explicit' },
      { empty: true, restart: false, route: 'proxy-header' },
      { empty: true, restart: true, route: 'proxy-header' },
      { empty: true, restart: true, route: 'blocked-header' },
      { empty: true, restart: false },
      { empty: false, restart: true },
      { empty: true, restart: true },
      { empty: false, restart: false, removal: 'keep' },
      { empty: false, restart: true, removal: 'keep' },
      { empty: false, restart: true, removal: 'delete' },
      { empty: false, restart: true, removal: 'changed-source' },
      { empty: true, restart: true, removal: 'clear' },
    ])(
      'retries or removes a failed transfer: %j',
      { timeout: 30000 },
      async ({ empty, restart, removal, route }, context) => {
        const root = await mkdtemp(
          path.join(tmpdir(), 'motrix-http-continuation-')
        )
        const saveDir = path.join(root, 'downloads')
        await mkdir(saveDir)
        const payload = Buffer.alloc(4 * 1024 * 1024, 0x6d)
        let interrupted = true
        const requests: Array<{
          range?: string
          cookie?: string
          viaProxy: boolean
          customProxyAuth: boolean
        }> = []
        const server = createServer((req, res) => {
          requests.push({
            range: req.headers.range,
            cookie: req.headers.cookie,
            viaProxy: req.url?.startsWith('http://') === true,
            customProxyAuth:
              req.headers['proxy-authorization'] === 'Basic synthetic-test',
          })
          const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
          const offset = Number(range?.[1] ?? 0)
          const end = range?.[2] ? Number(range[2]) : payload.length - 1
          const body = payload.subarray(offset, end + 1)
          res.writeHead(range ? 206 : 200, {
            'content-length': body.length,
            'accept-ranges': 'bytes',
            etag: '"unchanged-fixture"',
            ...(range
              ? { 'content-range': `bytes ${offset}-${end}/${payload.length}` }
              : {}),
          })
          if (interrupted) {
            res.write(body.subarray(0, 512 * 1024))
            setTimeout(() => res.destroy(), 100)
          } else res.end(body)
        })
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve)
        )
        const address = server.address()
        if (!address || typeof address === 'string')
          throw new Error('missing address')
        const originalProxy = `http://127.0.0.1:${address.port}`
        const uri = `${originalProxy}/fixture.bin`
        const proxyHeader =
          route === 'proxy-header' || route === 'blocked-header'
        let switched = 0
        // Count the second proxy independently from the common payload fixture.
        const replacement = createServer((req, res) => {
          switched++
          server.emit('request', req, res)
        })
        let nextProxy = originalProxy
        if (route && route !== 'proxy-header') {
          await new Promise<void>((resolve) =>
            replacement.listen(0, '127.0.0.1', resolve)
          )
          const next = replacement.address()
          if (!next || typeof next === 'string')
            throw new Error('missing proxy address')
          nextProxy = `http://127.0.0.1:${next.port}`
        }
        const extraArgs = [
          '--enable-sqlite3-persistence=true',
          `--sqlite3-db-path=${path.join(root, 'aria2.db')}`,
          '--force-save=true',
          '--max-tries=1',
          '--file-allocation=none',
          '--split=1',
          '--max-connection-per-server=1',
          ...(route
            ? [
                `--all-proxy=${originalProxy}`,
                '--all-proxy-user=',
                '--all-proxy-passwd=',
                '--http-proxy=',
                '--http-proxy-user=',
                '--http-proxy-passwd=',
                '--https-proxy=',
                '--https-proxy-user=',
                '--https-proxy-passwd=',
                '--no-proxy=',
                '--proxy-method=get',
              ]
            : []),
        ]
        let handle = await spawnAria2ForTest({ baseDir: root, extraArgs })
        let wired = await connectAdapter(handle)
        let database: MotrixDatabase | undefined
        try {
          if (
            !(await wired.rpc.listMethods()).includes(
              'aria2.retryHttpDownloadV1'
            )
          ) {
            if (requireNativeHttpRetry)
              throw new Error('Native HTTP retry engine required')
            context.skip()
            return
          }
          let tasks = new TaskManager()
          database = new MotrixDatabase(path.join(root, 'motrix.db'))
          database.init()
          let session = new SessionManager(
            tasks,
            wired.rpc,
            database,
            wired.adapter
          )
          const deps = {
            adapter: wired.adapter,
            settingsManager: {
              getApp: () => ({ defaultSaveDir: saveDir }),
              getEngine: () => DEFAULT_ENGINE_SETTINGS,
              getProxy: () => DEFAULT_PROXY_SETTINGS,
            },
            finalNamePicker: {
              pick: async (_dir: string, name: string) => name,
            },
            torrentMetaStore: {},
            taskManager: tasks,
            activityRecorder: { recordSubmitted: vi.fn() },
            eventBus: { emit: vi.fn() },
            publishTaskUpdate: vi.fn(),
            persistTask: (task: DownloadTask) => session.persistTask(task),
          } as unknown as Parameters<typeof handleCreateTask>[1]
          if (route)
            wired.adapter.setDirectResourceMetadataProfile(
              DIRECT_RESOURCE_METADATA_PROFILE
            )
          const created = await handleCreateTask(
            {
              type: 'http',
              uris: [uri],
              saveDir,
              filename: 'fixture.bin',
              headers: proxyHeader
                ? [
                    {
                      name: 'pRoXy-Authorization',
                      value: 'Basic synthetic-test',
                    },
                  ]
                : [{ name: 'Referer', value: uri }],
              ...(route === 'explicit' ? { proxy: originalProxy } : {}),
            },
            deps,
            {
              source: 'bridge',
              cookies: empty
                ? []
                : [
                    {
                      name: 'sid',
                      value: 'synthetic-session',
                      domain: '127.0.0.1',
                      path: '/',
                    },
                  ],
            }
          )
          await vi.waitFor(
            async () =>
              expect((await wired.rpc.tellStatus(created.gid)).status).toBe(
                'error'
              ),
            { timeout: 10000, interval: 30 }
          )
          const original = tasks.getById(created.taskId)!
          const failed = await wired.rpc.tellStatus(created.gid)
          expect(Number(failed.completedLength)).toBeGreaterThan(0)
          tasks.set(original.id, {
            ...original,
            status: TaskStatus.Error,
            downloadedBytes: Number(failed.completedLength),
            totalBytes: Number(failed.totalLength),
            instances: original.instances.map((instance) => ({
              ...instance,
              status: TaskStatus.Error,
            })),
          })
          await session.persistTask(tasks.getById(original.id)!)
          // Exercise the same terminal cleanup policy as the desktop poll loop.
          if (
            shouldEvictFromEngine(
              original.status,
              TaskStatus.Error,
              original.type,
              original
            )
          ) {
            await wired.adapter.removeDownloadResult(created.gid)
          }
          const before = await readFile(original.diskPath)
          const mark = requests.length
          if (restart) {
            wired.disconnect()
            await handle.kill()
            // Restore under the new route when the user switched before restart.
            const startupArgs =
              route === 'switch'
                ? extraArgs.map((arg) =>
                    arg.startsWith('--all-proxy=')
                      ? `--all-proxy=${nextProxy}`
                      : arg
                  )
                : extraArgs
            handle = await spawnAria2ForTest({
              baseDir: root,
              extraArgs: startupArgs,
            })
            wired = await connectAdapter(handle)
            tasks = new TaskManager()
            session = new SessionManager(
              tasks,
              wired.rpc,
              database,
              wired.adapter
            )
            await session.restore()
            expect((await wired.rpc.tellStatus(created.gid)).status).toBe(
              'paused'
            )
            const restored = tasks.getById(original.id)!
            expect(restored.status).toBe(TaskStatus.Error)
            const engineTask = await wired.adapter.getTaskStatus(created.gid)
            expect(engineTask).not.toBeNull()
            expect(mergeEngineTask(restored, engineTask!)).toBe(restored)
            expect(requests.length).toBe(mark)
          }
          interrupted = false
          const persisted = vi.fn((task: DownloadTask) =>
            session.persistTask(task)
          )
          if (route) {
            expect(switched).toBe(0)
            if (!restart || route !== 'switch')
              await wired.rpc.changeGlobalOption({ 'all-proxy': nextProxy })
          }
          const policy = new AppliedDownloadProxyPolicy(
            route ? { proxy: nextProxy, noProxy: '' } : { noProxy: '' }
          )
          const retryDeps = {
            directResourceProxyPolicy: policy,
            adapter: wired.adapter,
            taskManager: tasks,
            eventBus: deps.eventBus,
            torrentMetaStore: deps.torrentMetaStore,
            persistTask: persisted,
            runTaskMutation: async <T>(
              _ids: readonly string[],
              operation: () => Promise<T>
            ) => operation(),
            log: {
              info: vi.fn(),
              warn: vi.fn(),
              error: vi.fn(),
              debug: vi.fn(),
            },
            ...directTaskUpdatePublication({
              taskManager: tasks,
              eventBus: deps.eventBus,
            }),
          } as unknown as ReAddTaskDeps
          const available = await createGetTaskHttpRetryAvailabilityHandler(
            tasks,
            wired.adapter,
            policy
          )([original.id])
          if (route === 'blocked-header') {
            expect(available).toEqual([])
            await expect(
              reAddTask(original.id, retryDeps)
            ).rejects.toMatchObject({ code: ErrorCode.TaskNotRetryable })
            expect(requests).toHaveLength(mark)
            expect(switched).toBe(0)
            expect((await readFile(original.diskPath)).equals(before)).toBe(
              true
            )
            expect(tasks.getById(original.id)?.engineTaskId).toBe(created.gid)
            expect(persisted).not.toHaveBeenCalled()
            return
          }
          expect(available).toEqual([original.id])
          if (removal) {
            const removeDeps: RemoveTaskDeps = {
              ...retryDeps,
              db: database,
              taskPersistence: session,
              fileCleanupService: new FileCleanupServiceImpl({
                removePathRecursive: (file) => rm(file, { force: true }),
              }),
              magnetTracker: {} as RemoveTaskDeps['magnetTracker'],
            }
            if (removal === 'changed-source') {
              const retained = tasks.getById(original.id)!
              retained.instances[0].uris = [`${uri}?different`]
              await expect(
                removeTask(original.id, { deleteWithFiles: true }, removeDeps)
              ).rejects.toMatchObject({
                code: ErrorCode.TaskRecoveryAria2Mismatch,
              })
              expect(tasks.getById(original.id)).toBe(retained)
              expect(database.getTask(original.id)).not.toBeNull()
              expect((await wired.rpc.tellStatus(created.gid)).status).toBe(
                'paused'
              )
              expect((await readFile(original.diskPath)).equals(before)).toBe(
                true
              )
              return
            }
            if (removal === 'clear') {
              const result = await clearStoppedTasks({
                ...removeDeps,
                db: database,
              })
              expect(result.succeeded).toEqual([original.id])
            } else {
              await removeTask(
                original.id,
                { deleteWithFiles: removal === 'delete' },
                removeDeps
              )
            }
            expect(tasks.getById(original.id)).toBeUndefined()
            expect(database.getTask(original.id)).toBeNull()
            expect(await wired.adapter.getTaskStatus(created.gid)).toBeNull()
            await session.save()
            wired.disconnect()
            await handle.kill()
            handle = await spawnAria2ForTest({ baseDir: root, extraArgs })
            wired = await connectAdapter(handle)
            const fresh = new TaskManager()
            await new SessionManager(
              fresh,
              wired.rpc,
              database,
              wired.adapter
            ).restore()
            expect(fresh.getAll()).toEqual([])
            expect(requests.length).toBe(mark)
            if (removal === 'delete') {
              await expect(readFile(original.diskPath)).rejects.toMatchObject({
                code: 'ENOENT',
              })
            } else {
              expect((await readFile(original.diskPath)).equals(before)).toBe(
                true
              )
            }
            return
          }
          await reAddTask(original.id, retryDeps)
          await vi.waitFor(
            async () =>
              expect((await wired.rpc.tellStatus(created.gid)).status).toBe(
                'complete'
              ),
            { timeout: 10000, interval: 30 }
          )
          expect(tasks.getAll()).toHaveLength(1)
          expect(tasks.getById(original.id)).toMatchObject({
            id: original.id,
            engineTaskId: created.gid,
            diskPath: original.diskPath,
            downloadedBytes: Number(failed.completedLength),
          })
          expect(persisted).toHaveBeenCalled()
          if (route) {
            expect(
              requests
                .slice(mark)
                .every(
                  (req) => req.viaProxy && req.customProxyAuth === proxyHeader
                )
            ).toBe(true)
          }
          if (route === 'switch') {
            expect(switched).toBeGreaterThan(0)
            expect(switched).toBe(requests.length - mark)
          } else {
            expect(switched).toBe(0)
          }
          expect(JSON.stringify(tasks.getAll())).not.toContain('synthetic-test')
          const downloaded = await readFile(original.diskPath)
          // Compare every byte natively. Deep object equality walks millions of
          // Buffer properties and can exhaust the test deadline on Intel CI.
          expect(downloaded.equals(payload)).toBe(true)
          expect(downloaded.subarray(0, before.length).equals(before)).toBe(
            true
          )
          expect(
            requests
              .slice(mark)
              .some((request) => /^bytes=[1-9]\d*-/.test(request.range ?? ''))
          ).toBe(true)
          expect(
            requests
              .slice(mark)
              .every((request) =>
                empty
                  ? request.cookie === undefined
                  : request.cookie === 'sid=synthetic-session;'
              )
          ).toBe(true)
          expect(JSON.stringify(tasks.getAll())).not.toContain(
            'synthetic-session'
          )
        } finally {
          wired.disconnect()
          await handle.kill()
          database?.close()
          replacement.closeAllConnections()
          if (replacement.listening)
            await new Promise<void>((resolve) =>
              replacement.close(() => resolve())
            )
          server.closeAllConnections()
          await new Promise<void>((resolve) => server.close(() => resolve()))
          await rm(root, { recursive: true, force: true })
        }
      }
    )
  }
)
