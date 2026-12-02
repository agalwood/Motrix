import { mkdir } from 'node:fs/promises'
import type { ElectronApplication, Page } from '@playwright/test'
import { Commands } from '../src/shared/protocol/commands'
import { Queries } from '../src/shared/protocol/queries'
import {
  expect,
  findAddTaskWindow,
  launchMotrix,
  test,
  waitForEngineReady,
} from './fixtures/electron-app'
import { type HttpFixture, startHttpFixture } from './fixtures/http-server'
import { getFreePort } from './helpers/free-port'

interface Task {
  id: string
  status: string
  uris: string[]
  engineTaskId: string
  downloadedBytes: number
  finalPath: string
  errorMessage?: string
}

async function openMain(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return page
}

async function readFirstTask(page: Page): Promise<Task | undefined> {
  return (await readTasks(page))[0]
}

async function readTasks(page: Page): Promise<Task[]> {
  return page.evaluate(async (channel) => {
    const api = (
      window as unknown as {
        motrix?: {
          invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
        }
      }
    ).motrix
    return api ? ((await api.invoke(channel)) as Task[]) : []
  }, Queries.ListTasks)
}

async function pauseTaskViaIpc(page: Page, taskId: string): Promise<void> {
  await page.evaluate(
    async ({ id, channel }) => {
      const api = (
        window as unknown as {
          motrix?: {
            invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
          }
        }
      ).motrix
      await api?.invoke(channel, id)
    },
    { id: taskId, channel: Commands.PauseTask }
  )
}

test.describe('task recovery', () => {
  for (const exit of [
    'graceful',
    'hard kill while paused',
    'hard kill while active',
  ]) {
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixture parameter.
    test(`restores an incomplete task after ${exit}`, async ({}, testInfo) => {
      const userDataDir = testInfo.outputPath('profile')
      await mkdir(userDataDir, { recursive: true })
      // Manage rpcPort + electronApp manually because we relaunch the
      // app inside this test. The fixture closes its app at end-of-test
      // which would conflict with us spawning a second instance.
      const rpcPort = await getFreePort()
      let fx: HttpFixture | undefined
      let app: ElectronApplication | undefined

      try {
        // Leave time for the active scenario to cross a native checkpoint.
        fx = await startHttpFixture({
          size: (exit === 'hard kill while active' ? 12 : 2) * 1024 * 1024,
          throttleBytesPerSecond: 512 * 1024,
        })

        // ─── Run 1: add → downloading → pause → SIGKILL ──────────────
        app = await launchMotrix({ userDataDir, rpcPort })
        let main = await openMain(app)
        await waitForEngineReady(main)

        await main.getByRole('button', { name: 'New task' }).click()
        const addTaskPage = await findAddTaskWindow(app)
        await addTaskPage
          .getByRole('textbox', { name: 'URLs' })
          .fill(fx.fileUrl)
        await addTaskPage.getByRole('button', { name: 'Download' }).click()

        await main.getByRole('link', { name: 'Downloads' }).click()
        await expect
          .poll(async () => (await readFirstTask(main))?.downloadedBytes, {
            timeout: 10_000,
          })
          .toBeGreaterThan(128 * 1024)

        const taskBefore = await readFirstTask(main)
        expect(taskBefore?.id).toBeTruthy()

        if (exit === 'hard kill while active') {
          // Cross the default 15-second native checkpoint while staying below
          // the previous SQLite-mode default of 60 seconds.
          await expect
            .poll(async () => (await readFirstTask(main))?.downloadedBytes, {
              timeout: 22_000,
            })
            .toBeGreaterThan(8 * 1024 * 1024)
          expect((await readFirstTask(main))?.status).toBe('downloading')
        } else {
          await pauseTaskViaIpc(main, taskBefore?.id ?? '')
          await expect
            .poll(async () => (await readFirstTask(main))?.status)
            .toBe('paused')
        }

        if (exit === 'graceful') {
          await app.close()
        } else {
          // Playwright can report the Windows Electron bootstrap PID, which does
          // not own the profile lock. Obtain the main PID from this test instance.
          const mainPid = await app.evaluate(() => process.pid)
          await testInfo.attach('killed-process', {
            body: JSON.stringify({ launcherPid: app.process().pid, mainPid }),
            contentType: 'application/json',
          })
          process.kill(mainPid, 'SIGKILL')
          await expect
            .poll(() => {
              try {
                process.kill(mainPid, 0)
                return true
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ESRCH')
                  return false
                throw error
              }
            })
            .toBe(false)
        }
        app = undefined

        // ─── Run 2: relaunch → assert restore ────────────────────────
        // Use the same port/profile as a user restart, including orphan handling.
        const requestMark = fx.requests().length
        app = await launchMotrix({ userDataDir, rpcPort })
        main = await openMain(app)
        await waitForEngineReady(main)

        await main.getByRole('link', { name: 'Downloads' }).click()
        await expect
          .poll(async () => (await readFirstTask(main))?.id, {
            timeout: 15_000,
          })
          .toBe(taskBefore?.id)

        const taskAfter = await readFirstTask(main)
        expect(taskAfter?.uris).toEqual(taskBefore?.uris)
        if (exit !== 'hard kill while active') {
          expect(taskAfter?.status).toBe('paused')
          await main.evaluate(
            ({ channel, id }) => window.motrix.invoke(channel, id),
            {
              channel: Commands.ResumeTask,
              id: taskAfter?.id,
            }
          )
        }
        await expect
          .poll(async () => (await readFirstTask(main))?.status, {
            timeout: 25_000,
          })
          .toBe('completed')
        const tasks = await readTasks(main)
        expect(tasks).toHaveLength(1)
        expect(tasks[0].id).toBe(taskBefore?.id)
        expect(await fx.verifyFile(tasks[0].finalPath)).toBe(true)
        const resumedRanges = fx
          .requests()
          .slice(requestMark)
          .filter(
            (request) =>
              request.method === 'GET' &&
              request.status === 206 &&
              /^bytes=[1-9]\d*-/.test(request.range ?? '')
          )
          .map((request) => request.range)
        await testInfo.attach('recovery-evidence', {
          body: JSON.stringify({
            taskId: tasks[0].id,
            resumedRanges,
            bytes: fx.fileSize,
            sha256: fx.payloadSha256,
          }),
          contentType: 'application/json',
        })
        expect(resumedRanges.length).toBeGreaterThan(0)
      } finally {
        if (app) await app.close().catch(() => {})
        if (fx) await fx.close()
      }
    })
  }
})
