import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { CURRENT_SETTINGS_VERSION } from '../src/core/settings/migrations'
import { Commands } from '../src/shared/protocol/commands'
import { Queries } from '../src/shared/protocol/queries'
import type { DownloadTask } from '../src/shared/types/task'
import {
  expect,
  launchMotrix,
  test,
  waitForEngineReady,
} from './fixtures/electron-app'
import { getFreePort } from './helpers/free-port'

const old = 'http://127.0.0.1:9/old'
const fresh = 'http://127.0.0.1:10/new'
const manual = 'http://127.0.0.1:11/manual'
const native = 'http://127.0.0.1:12/native'
const sources = [
  {
    id: 'first',
    label: 'First',
    url: 'http://127.0.0.1:9/first.txt',
    enabled: true,
    builtin: false,
  },
  {
    id: 'second',
    label: 'Second',
    url: 'http://127.0.0.1:9/second.txt',
    enabled: false,
    builtin: false,
  },
]

for (const active of [false, true]) {
  test(`task Tracker preview preserves ownership with active=${active}`, async ({
    userDataDir,
    rpcPort,
  }, testInfo) => {
    test.setTimeout(90000)
    const now = Date.now()
    await writeFile(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        version: CURRENT_SETTINGS_VERSION,
        app: { language: 'en-US', warnBeforeQuit: false },
        engine: {
          dhtEnabled: false,
          listenPort: await getFreePort(),
          btEnableLpd: false,
        },
        tracker: {
          autoSync: false,
          probeEnabled: false,
          blacklistEnabled: false,
          sources,
        },
        onboarding: { disclaimerAccepted: true },
      })
    )
    await writeFile(
      path.join(userDataDir, 'tracker.json'),
      JSON.stringify({
        version: 2,
        effective: [old],
        snapshots: Object.fromEntries(
          sources.map((source, index) => [
            `tracker:${source.id}`,
            {
              ...source,
              kind: 'tracker',
              urls: [index ? fresh : old],
              lastAttemptAt: now,
              lastSuccessAt: now,
              contentChangedAt: now,
              error: null,
              failures: 0,
              nextRetryAt: null,
            },
          ])
        ),
      })
    )
    const app = await launchMotrix({ userDataDir, rpcPort })
    try {
      const page = await app.firstWindow()
      await waitForEngineReady(page)
      const invoke = (
        channel:
          | (typeof Commands)[keyof typeof Commands]
          | (typeof Queries)[keyof typeof Queries],
        value?: unknown
      ) =>
        page.evaluate(
          ({ channel, value }) => window.motrix.invoke(channel, value),
          { channel, value }
        )
      await expect
        .poll(
          async () =>
            ((await invoke(Queries.GetTrackerList)) as { effective: string[] })
              .effective
        )
        .toEqual([old])
      const payload = Buffer.from('0123456789')
      const torrent = Buffer.concat([
        Buffer.from(
          `d8:announce${native.length}:${native}4:infod6:lengthi10e4:name8:test.bin12:piece lengthi16384e6:pieces20:`
        ),
        createHash('sha1').update(payload).digest(),
        Buffer.from('ee'),
      ]).toString('base64')
      await invoke(Commands.CreateTask, {
        type: 'bt',
        payload: { kind: 'torrent-base64', base64: torrent },
        selectedFiles: [0],
        saveDir: path.join(userDataDir, 'downloads'),
      })
      const readTask = async () =>
        ((await invoke(Queries.ListTasks)) as DownloadTask[])[0]!
      await expect
        .poll(async () => (await readTask())?.engineTaskId)
        .toBeTruthy()
      const task = await readTask()
      await invoke(Commands.PauseTask, task.id)
      await invoke(Commands.SetTaskBtTracker, {
        taskId: task.id,
        engineGid: task.engineTaskId,
        trackers: [old, manual],
      })
      if (active) {
        await invoke(Commands.ResumeTask, task.id)
        await expect
          .poll(async () => (await readTask()).status)
          .toBe('downloading')
      }
      await invoke(Commands.UpdateSettings, {
        tracker: {
          sources: sources.map((source) => ({
            ...source,
            enabled: !source.enabled,
          })),
        },
      })
      await expect
        .poll(
          async () =>
            ((await invoke(Queries.GetTrackerList)) as { effective: string[] })
              .effective
        )
        .toEqual([fresh])
      await page.getByRole('link', { name: 'Downloads', exact: true }).click()
      await page.locator(`[data-task-id="${task.id}"]`).dblclick()
      const inspector = page.getByTestId('task-inspector-drawer-content')
      await inspector
        .getByRole('tab', { name: 'Trackers', exact: true })
        .click()
      await inspector.getByRole('button', { name: 'Sync', exact: true }).click()
      const dialog = page.getByRole('dialog').filter({
        has: page.getByRole('heading', { name: 'Update task trackers' }),
      })
      await expect(dialog).toBeVisible()
      const overlay = page.locator('[data-slot="dialog-overlay"]')
      await expect(overlay).toBeVisible()
      await expect(overlay).toHaveCSS('opacity', '1')
      const viewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }))
      expect(await overlay.boundingBox()).toEqual({ x: 0, y: 0, ...viewport })
      await expect(dialog.getByText(old, { exact: true })).toBeVisible()
      await expect(dialog.getByText(fresh, { exact: true })).toBeVisible()
      await expect(dialog.getByText(/briefly pause/)).toHaveCount(
        active ? 1 : 0
      )
      await expect(dialog).toHaveCSS('opacity', '1')
      await page.screenshot({
        path: testInfo.outputPath('tracker-task-diff.png'),
        animations: 'disabled',
      })
      await dialog.getByRole('button', { name: 'Apply update' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(overlay).toHaveCount(0)
      await expect
        .poll(async () => (await readTask()).status)
        .toBe(active ? 'downloading' : 'paused')
      expect(
        await invoke(Queries.GetTaskBtTracker, { engineGid: task.engineTaskId })
      ).toEqual([manual, fresh])
      await expect(inspector.getByText(manual, { exact: true })).toBeVisible()
      const freshRow = inspector.getByText(fresh, { exact: true }).locator('..')
      await freshRow.hover()
      await freshRow.getByRole('button', { name: 'Delete tracker' }).click()
      await expect
        .poll(
          async () =>
            await invoke(Queries.GetTaskBtTracker, {
              engineGid: task.engineTaskId,
            })
        )
        .toEqual([manual])
      await inspector.getByRole('button', { name: 'Sync', exact: true }).click()
      await expect(
        dialog.getByRole('button', { name: 'Apply update' })
      ).toBeDisabled()
      await expect(dialog.getByText(/you removed/)).toBeVisible()
      await page.screenshot({
        path: testInfo.outputPath('tracker-task-exclusion.png'),
        animations: 'disabled',
      })
    } finally {
      await app.close()
    }
  })
}

test('keeps discovery in the open inspector and switches a resolving magnet in place', async ({
  userDataDir,
  rpcPort,
}, testInfo) => {
  const hits: string[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.searchParams.has('info_hash')) hits.push(url.pathname)
    res.end('d8:intervali3600e5:peers0:e')
  })
  const port = await getFreePort()
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(port, '127.0.0.1', resolve)
  )
  try {
    await writeFile(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        version: CURRENT_SETTINGS_VERSION,
        app: {
          language: 'en-US',
          warnBeforeQuit: false,
          magnetFileSelection: true,
        },
        engine: {
          dhtEnabled: false,
          btEnableLpd: false,
          listenPort: await getFreePort(),
        },
        tracker: { autoSync: false, sourcesEnabled: false },
        onboarding: { disclaimerAccepted: true },
      })
    )
    const app = await launchMotrix({ userDataDir, rpcPort })
    try {
      const page = await app.firstWindow()
      await waitForEngineReady(page)
      const base = `http://127.0.0.1:${port}`
      const uri = `magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=discovery.bin&tr=${encodeURIComponent(`${base}/original`)}`
      await page.evaluate(
        ({ channel, uri, saveDir }) =>
          window.motrix.invoke(channel, {
            type: 'bt',
            payload: { kind: 'magnet', uri },
            selectedFiles: [],
            saveDir,
          }),
        {
          channel: Commands.CreateTask,
          uri,
          saveDir: path.join(userDataDir, 'downloads'),
        }
      )
      await expect.poll(() => hits).toContain('/original')
      const read = async () =>
        (
          (await page.evaluate(
            (channel) => window.motrix.invoke(channel),
            Queries.ListTasks
          )) as DownloadTask[]
        )[0]!
      const task = await read()
      await page.getByRole('link', { name: 'Downloads', exact: true }).click()
      const row = page.locator(`[data-task-id="${task.id}"]`)
      await expect(row).not.toContainText('Finding peers')
      await row.dblclick()
      const inspector = page.getByTestId('task-inspector-drawer-content')
      await inspector
        .getByRole('tab', { name: 'Trackers', exact: true })
        .click()
      await expect(
        inspector.getByText(/Finding peers|No candidates found yet/)
      ).toBeVisible()
      await expect(inspector.getByText(/left$/)).toBeVisible()
      const panel = inspector.getByRole('tabpanel', { name: 'Trackers' })
      await expect(panel).not.toContainText(String.fromCodePoint(183))
      const detail = (await page.evaluate(
        ({ channel, taskId, engineGid }) =>
          window.motrix.invoke(channel, { taskId, engineGid }),
        {
          channel: Queries.GetTaskDiscovery,
          taskId: task.id,
          engineGid: task.engineTaskId,
        }
      )) as { editable: boolean }
      await panel.screenshot({
        path: testInfo.outputPath('metadata-inspector.png'),
        animations: 'disabled',
      })
      const button = inspector.getByRole('button', {
        name: 'Edit',
        exact: true,
      })
      expect(detail.editable).toBe(true)
      await expect(panel.locator('dl dd')).toHaveCount(5)
      await button.click()
      await panel.screenshot({
        path: testInfo.outputPath('metadata-edit.png'),
        animations: 'disabled',
      })
      await inspector.getByRole('textbox').fill(`${base}/replacement`)
      await inspector
        .getByRole('button', { name: 'Apply', exact: true })
        .click()
      await expect.poll(() => hits).toContain('/replacement')
      await expect(
        inspector.getByRole('listitem').getByText('Responded', { exact: true })
      ).toBeVisible()
      expect((await read()).engineTaskId).toBe(task.engineTaskId)
      const nativeWindow = await app.browserWindow(page)
      await nativeWindow.evaluate((win) => {
        win.setMinimumSize(420, 400)
        win.setSize(540, 600)
      })
      await expect
        .poll(() => page.evaluate(() => window.innerWidth))
        .toBeLessThanOrEqual(540)
      await expect
        .poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1)
      await panel.screenshot({
        path: testInfo.outputPath('metadata-narrow.png'),
        animations: 'disabled',
      })
    } finally {
      await app.close()
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('retries a failed magnet from its details using an explicitly chosen pinned tracker', async ({
  userDataDir,
  rpcPort,
}, testInfo) => {
  const server = createServer((req, res) => {
    if (req.url?.includes('info_hash=')) requests++
    res.end('d8:intervali3600e5:peers0:e')
  })
  let requests = 0
  const port = await getFreePort()
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(port, '127.0.0.1', resolve)
  )
  try {
    await writeFile(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        version: CURRENT_SETTINGS_VERSION,
        app: {
          language: 'zh-CN',
          warnBeforeQuit: false,
          magnetFileSelection: true,
        },
        engine: {
          dhtEnabled: false,
          btEnableLpd: false,
          listenPort: await getFreePort(),
        },
        tracker: {
          autoSync: false,
          pinned: [`http://127.0.0.1:${port}/announce`],
        },
        onboarding: { disclaimerAccepted: true },
      })
    )
    const app = await launchMotrix({ userDataDir, rpcPort })
    try {
      const page = await app.firstWindow()
      await waitForEngineReady(page)
      await page.evaluate(
        ({ channel, saveDir }) =>
          window.motrix.invoke(channel, {
            type: 'bt',
            payload: {
              kind: 'magnet',
              uri: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb&dn=discovery.bin',
            },
            selectedFiles: [],
            saveDir,
          }),
        {
          channel: Commands.CreateTask,
          saveDir: path.join(userDataDir, 'downloads'),
        }
      )
      const read = async () =>
        (
          (await page.evaluate(
            (channel) => window.motrix.invoke(channel),
            Queries.ListTasks
          )) as DownloadTask[]
        )[0]!
      await expect.poll(async () => (await read())?.status).toBe('error')
      const failed = await read()
      expect(requests).toBe(0)
      await page.getByRole('link', { name: '下载', exact: true }).click()
      await page.locator(`[data-task-id="${failed.id}"]`).dblclick()
      const inspector = page.getByTestId('task-inspector-drawer-content')
      await inspector
        .getByRole('tab', { name: 'Trackers', exact: true })
        .click()
      const detail = (await page.evaluate(
        ({ channel, taskId, engineGid }) =>
          window.motrix.invoke(channel, { taskId, engineGid }),
        {
          channel: Queries.GetTaskDiscovery,
          taskId: failed.id,
          engineGid: failed.engineTaskId,
        }
      )) as { editable: boolean }
      expect(detail.editable).toBe(true)
      await expect(
        inspector.getByText('未配置可用的节点发现方式。')
      ).toBeVisible()
      const panel = inspector.getByRole('tabpanel', { name: 'Trackers' })
      await expect(panel).not.toContainText(String.fromCodePoint(183))
      await panel.screenshot({
        path: testInfo.outputPath('metadata-no-source.png'),
        animations: 'disabled',
      })
      await inspector.getByRole('button', { name: '编辑', exact: true }).click()
      await inspector.getByRole('button', { name: `127.0.0.1:${port}` }).click()
      await panel.screenshot({
        path: testInfo.outputPath('metadata-retry.png'),
        animations: 'disabled',
      })
      await inspector.getByRole('button', { name: '重试', exact: true }).click()
      await expect.poll(() => requests).toBeGreaterThan(0)
      await expect
        .poll(async () => (await read()).engineTaskId)
        .not.toBe(failed.engineTaskId)
      expect((await read()).id).toBe(failed.id)
      await expect(
        inspector.getByRole('listitem').getByText('已响应', { exact: true })
      ).toBeVisible()
      await panel.screenshot({
        path: testInfo.outputPath('metadata-inspector-zh.png'),
        animations: 'disabled',
      })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await panel.screenshot({
        path: testInfo.outputPath('metadata-dark.png'),
        animations: 'disabled',
      })
    } finally {
      await app.close()
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('shows pinned addresses and the blacklist on the Trackers page', async ({
  userDataDir,
  rpcPort,
}, testInfo) => {
  const port = await getFreePort()
  await writeFile(
    path.join(userDataDir, 'settings.json'),
    JSON.stringify({
      version: CURRENT_SETTINGS_VERSION,
      app: { language: 'zh-CN', warnBeforeQuit: false },
      tracker: {
        autoSync: false,
        pinned: [`http://127.0.0.1:${port}/announce`],
      },
      onboarding: { disclaimerAccepted: true },
    })
  )
  const app = await launchMotrix({ userDataDir, rpcPort })
  try {
    const page = await app.firstWindow()
    await waitForEngineReady(page)
    await page.getByRole('link', { name: 'Trackers', exact: true }).click()
    await expect(
      page.getByText(`http://127.0.0.1:${port}/announce`, { exact: true })
    ).toBeVisible()
    await expect(page.getByRole('tabpanel')).not.toContainText(
      String.fromCodePoint(183)
    )
    await page.screenshot({
      path: testInfo.outputPath('tracker-management.png'),
      animations: 'disabled',
    })
    await page.getByRole('button', { name: '自定义 Tracker' }).click()
    await expect(page.getByRole('textbox', { name: '固定地址' })).toHaveValue(
      `http://127.0.0.1:${port}/announce`
    )
    await page.screenshot({
      path: testInfo.outputPath('tracker-editor.png'),
      animations: 'disabled',
    })
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.getByRole('tab', { name: '黑名单' }).click()
    const blacklist = page.getByRole('tabpanel', { name: '黑名单' })
    await expect(
      blacklist.getByRole('switch', { name: '启用黑名单过滤' })
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: '自定义 Tracker' })
    ).toBeHidden()
    await expect(blacklist).not.toContainText(String.fromCodePoint(183))
    await page.screenshot({
      path: testInfo.outputPath('tracker-blacklist.png'),
      animations: 'disabled',
    })
  } finally {
    await app.close()
  }
})
