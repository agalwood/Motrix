import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from '@playwright/test'
import {
  expect,
  launchMotrix,
  test,
  waitForEngineReady,
} from './fixtures/electron-app'

const name = 'refresh-test.bin'

async function seedCompletedDownload(userDataDir: string) {
  const folder = path.join(userDataDir, 'downloads')
  const file = path.join(folder, name)
  await mkdir(folder, { recursive: true })
  await writeFile(file, 'x')
  const db = new DatabaseSync(path.join(userDataDir, 'motrix.db'))
  try {
    db.prepare(`INSERT INTO tasks (
      motrix_id, name, kind, task_type, created_at, updated_at, save_dir, final_path, final_name,
      total_bytes, downloaded_bytes, size_when_done, file_count, agg_status, finished_at
    ) VALUES ('refresh-test', ?, 'direct', 'http', 1000, 1000, ?, ?, ?, 1, 1, 1, 1, 'completed', 1000)`).run(
      name,
      folder,
      file,
      name
    )
    db.prepare(`INSERT INTO task_instances (
      instance_id, motrix_id, phase, status, progress, total_bytes, downloaded_bytes, disk_path, created_at, updated_at
    ) VALUES ('refresh-instance', 'refresh-test', 'http_download', 'completed', 100, 1, 1, ?, 1000, 1000)`).run(
      file
    )
  } finally {
    db.close()
  }
  return file
}

async function refocus(page: Page) {
  // Chromium automation emulates focus. Drive the renderer event explicitly.
  await page.evaluate(() => window.dispatchEvent(new FocusEvent('focus')))
}

test('completed file checks follow focus, navigation and the saved manual-only preference', async ({
  userDataDir,
  rpcPort,
}, testInfo) => {
  test.setTimeout(150_000)
  let app = await launchMotrix({ userDataDir, rpcPort })
  try {
    await waitForEngineReady(await app.firstWindow())
    await app.close()
    const file = await seedCompletedDownload(userDataDir)
    app = await launchMotrix({ userDataDir, rpcPort })
    let page = await app.firstWindow()
    await waitForEngineReady(page)
    const go = (name: string) =>
      page.getByRole('link', { name, exact: true }).click()
    const status = () =>
      page.getByRole('row', { name }).getByTestId('task-status-pill')
    const refresh = () =>
      page.getByRole('button', { name: 'Refresh file status' }).click()
    const showSettings = async () => {
      await go('Settings')
      await page.getByRole('button', { name: /^downloads Downloads / }).click()
    }
    const manual = () =>
      page.getByRole('switch', {
        name: 'Check downloaded files only on manual refresh',
      })

    await rename(file, `${file}.moved`)
    await go('Downloads')
    await refocus(page)
    await expect(status()).toHaveText('File missing')
    await rename(`${file}.moved`, file)
    await refresh()
    await expect(status()).toHaveText('Completed')
    await rename(file, `${file}.moved`)
    // Wait past the former ten-second polling interval in a focused window.
    await new Promise((resolve) => setTimeout(resolve, 12_000))
    await expect(status()).toHaveText('Completed')
    await refocus(page)
    await expect(status()).toHaveText('File missing')
    await page.screenshot({
      path: testInfo.outputPath('missing-after-focus.png'),
    })
    await go('Settings')
    await rename(`${file}.moved`, file)
    await go('Downloads')
    await expect(status()).toHaveText('Completed')
    await unlink(file)
    await refresh()
    await expect(status()).toHaveText('File missing')

    await showSettings()
    await expect(manual()).not.toBeChecked()
    await manual().click()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await writeFile(file, 'x')
    await go('Downloads')
    await refocus(page)
    await new Promise((resolve) => setTimeout(resolve, 12_000))
    await expect(status()).toHaveText('File missing')
    await refresh()
    await expect(status()).toHaveText('Completed')

    await app.close()
    app = await launchMotrix({ userDataDir, rpcPort })
    page = await app.firstWindow()
    await waitForEngineReady(page)
    await showSettings()
    await expect(manual()).toBeChecked()
    await page.screenshot({
      path: testInfo.outputPath('saved-manual-preference.png'),
    })
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await unlink(file)
    await go('Downloads')
    await refocus(page)
    await expect(status()).toHaveText('Completed')
    await refresh()
    await expect(status()).toHaveText('File missing')
  } finally {
    await app.close().catch(() => {})
  }
})
