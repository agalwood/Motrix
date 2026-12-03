import { execFileSync } from 'node:child_process'
import { copyFile, readFile, rename } from 'node:fs/promises'
import path from 'node:path'
import { Queries } from '@shared/protocol/queries'
import enUS from '../src/shared/locales/en-US.json' with { type: 'json' }
import {
  expect,
  findAddTaskWindow,
  launchMotrix,
  test,
  waitForEngineReady,
} from './fixtures/electron-app'

test.describe('media settings', () => {
  test('saves the HLS segment limit across restarts and discards cancelled edits', async ({
    mainWindow,
    electronApp,
    userDataDir,
    rpcPort,
  }, testInfo) => {
    test.setTimeout(120_000)
    await mainWindow
      .getByRole('link', { name: 'Settings', exact: true })
      .click()
    await mainWindow.getByRole('button', { name: /\bDownloads\b/ }).click()
    const input = mainWindow.getByRole('spinbutton', {
      name: 'Max concurrent HLS segments',
    })
    await expect(input).toHaveValue('16')
    const hlsRow = input.locator('xpath=ancestor::*[@data-slot="form-item"]')
    await expect(
      hlsRow.getByRole('button', { name: '16', exact: true })
    ).toHaveAttribute('data-variant', 'default')
    for (const width of [1440, 768, 390]) {
      await mainWindow.setViewportSize({ width, height: 900 })
      await input.scrollIntoViewIfNeeded()
      await expect(input).toBeInViewport()
      const row = input.locator('xpath=ancestor::*[@data-slot="form-item"]')
      expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
        true
      )
      await mainWindow.screenshot({
        path: testInfo.outputPath(`hls-setting-${width}.png`),
      })
    }
    await mainWindow.setViewportSize({ width: 1440, height: 900 })
    await hlsRow.scrollIntoViewIfNeeded()
    await mainWindow.evaluate(() =>
      document.documentElement.classList.add('dark')
    )
    await hlsRow.screenshot({
      path: testInfo.outputPath('hls-presets-dark.png'),
    })
    await mainWindow.evaluate(() =>
      document.documentElement.classList.remove('dark')
    )
    for (const preset of [1, 4, 8, 16, 32, 64]) {
      const chip = hlsRow.getByRole('button', {
        name: String(preset),
        exact: true,
      })
      await chip.click()
      await expect(input).toHaveValue(String(preset))
      await expect(chip).toHaveAttribute('data-variant', 'default')
    }
    await input.fill('129')
    await mainWindow.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(input).toHaveAttribute('aria-invalid', 'true')
    await input.fill('128')
    await expect(hlsRow.locator('button[data-variant="default"]')).toHaveCount(
      0
    )
    await mainWindow.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(input).toBeHidden()
    await expect
      .poll(
        async () =>
          JSON.parse(
            await readFile(path.join(userDataDir, 'settings.json'), 'utf8')
          ).media.hlsMaxConcurrentSegments
      )
      .toBe(128)
    await electronApp.close()
    const restarted = await launchMotrix({ userDataDir, rpcPort })
    try {
      const page = await restarted.firstWindow()
      await page.getByRole('link', { name: 'Settings', exact: true }).click()
      await page.getByRole('button', { name: /\bDownloads\b/ }).click()
      const savedInput = page.getByRole('spinbutton', {
        name: 'Max concurrent HLS segments',
      })
      await expect(savedInput).toHaveValue('128')
      await savedInput.fill('8')
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
      await page.getByRole('button', { name: /\bDownloads\b/ }).click()
      await expect(savedInput).toHaveValue('128')
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
      await page.getByText('Integration', { exact: true }).first().click()
      await expect(
        page.getByRole('spinbutton', { name: 'Max concurrent HLS segments' })
      ).toHaveCount(0)
    } finally {
      await restarted.close()
    }
  })

  test('the media settings shortcut scrolls the dialog body and keeps its scrollbar in place', async ({
    mainWindow,
    electronApp,
  }) => {
    await waitForEngineReady(mainWindow)
    await mainWindow.getByRole('button', { name: 'New task' }).click()
    const addTask = await findAddTaskWindow(electronApp)
    await addTask
      .getByRole('textbox', { name: 'URLs' })
      .fill('https://youtu.be/example')
    await addTask.getByRole('button', { name: 'Open settings' }).click()
    const dialog = mainWindow.getByRole('dialog', { name: 'Integration' })
    const heading = dialog.getByRole('heading', { name: 'Media tools' })
    await expect(heading).toBeInViewport()
    await expect(heading).toBeFocused()
    const body = dialog.locator('[data-slot="scroll-area-viewport"]')
    await expect
      .poll(() => body.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0)
    // The opening zoom animates both edges. Read them in the same frame
    // after it finishes so separate browser calls cannot mix animation frames.
    const gap = await dialog.evaluate(async (el) => {
      await Promise.all(
        el.getAnimations().map((animation) => animation.finished)
      )
      const footer = el.querySelector('[data-slot="dialog-footer"]')
      const scrollbar = el.querySelector('[data-slot="scroll-area-scrollbar"]')
      if (!footer || !scrollbar) throw new Error('Missing dialog scroll layout')
      return Math.abs(
        scrollbar.getBoundingClientRect().bottom -
          footer.getBoundingClientRect().top
      )
    })
    expect(gap).toBeLessThan(2)
  })

  test('downloads, verifies and installs the public FFmpeg release through the desktop UI', async ({
    mainWindow,
    userDataDir,
    electronApp,
  }, testInfo) => {
    test.skip(
      process.env.MOTRIX_FFMPEG_PUBLIC_RELEASE_TEST !== '1' ||
        process.platform !== 'darwin',
      'Explicit macOS-only public Release acceptance'
    )
    test.setTimeout(600_000)
    await mainWindow
      .getByRole('link', { name: 'Settings', exact: true })
      .click()
    await mainWindow.getByText('Integration', { exact: true }).first().click()
    const card = mainWindow.getByRole('region', { name: 'FFmpeg', exact: true })
    const copy = enUS.settings.integration.media.download
    const toolText = (template: string) =>
      template.replaceAll('{{tool}}', 'FFmpeg')
    await card.scrollIntoViewIfNeeded()
    await card.getByRole('button', { name: toolText(copy.action) }).click()
    await expect(
      card.getByText(toolText(copy.projectDisclosure), {
        exact: true,
      })
    ).toBeVisible()
    await expect(
      card.getByRole('link', { name: 'FFmpeg manual' })
    ).toHaveAttribute('href', 'https://motrix.app/manual/ffmpeg/')
    await card.screenshot({
      path: testInfo.outputPath('ffmpeg-install-consent.png'),
    })
    await card
      .getByRole('button', { name: copy.verifyInstall, exact: true })
      .click()
    const installAction = card.getByTestId('ffmpeg-install-action')
    await expect(installAction).toBeDisabled()
    await expect(installAction).toHaveAttribute('aria-busy', 'true')
    await expect(
      card.locator('[data-slot="ffmpeg-download-fill"]')
    ).toBeVisible({
      timeout: 120_000,
    })
    const accessibleProgress = card.getByRole('progressbar', {
      name: toolText(copy.progress),
    })
    await expect(accessibleProgress).toHaveCSS('position', 'absolute')
    await expect(accessibleProgress).toHaveCSS('width', '1px')
    await expect(accessibleProgress).toHaveCSS('height', '1px')
    await card.screenshot({
      path: testInfo.outputPath('ffmpeg-download-button.png'),
    })
    const notifications = mainWindow.getByRole('region', {
      name: enUS.notification.center.toastRegionAria,
    })
    const success = notifications.getByText(toolText(copy.installed), {
      exact: true,
    })
    const failure = notifications.getByText(toolText(copy.failed), {
      exact: true,
    })
    await expect(success.or(failure)).toBeVisible({ timeout: 580_000 })
    if (await failure.isVisible()) {
      await mainWindow.screenshot({
        path: testInfo.outputPath('ffmpeg-failed.png'),
      })
    }
    await expect(success).toBeVisible()
    await expect(card.getByTestId('ffmpeg-install-action')).toHaveCount(0)
    await expect(
      card.getByRole('button', { name: toolText(copy.action) })
    ).toBeVisible()
    await expect(card.getByText(copy.restartPluginHint)).toBeHidden()
    const receipt = JSON.parse(
      await readFile(
        path.join(userDataDir, 'binaries', 'ffmpeg-verified', 'current.json'),
        'utf8'
      )
    )
    await expect(
      card.getByText(`FFmpeg ${receipt.releaseVersion.split('-motrix.')[0]}`, {
        exact: true,
      })
    ).toBeVisible({ timeout: 120_000 })
    const installedDirectory = path.join(
      userDataDir,
      'binaries',
      'ffmpeg-verified',
      'releases',
      `${receipt.manifestHash}-darwin-${process.arch}`
    )
    await expect(card.getByTestId('ffmpeg-installed-directory')).toBeHidden()
    await card
      .getByRole('button', { name: 'Advanced options', exact: true })
      .click()
    await expect(card.getByText(copy.restartPluginHint)).toBeVisible()
    await expect(
      card
        .getByTestId('ffmpeg-installed-directory')
        .getByTitle(installedDirectory, { exact: true })
    ).toBeVisible()
    await mainWindow.screenshot({
      path: testInfo.outputPath('verified-ffmpeg-install.png'),
    })
    const managedRow = card.getByTestId('candidate-row-userData')
    const binaryPath = path.join(installedDirectory, 'ffmpeg')
    const displayedPath = managedRow.getByTitle(binaryPath, { exact: true })
    await expect(displayedPath).toBeVisible()
    await expect(managedRow.getByText('In use', { exact: true })).toBeVisible()
    await managedRow.screenshot({
      path: testInfo.outputPath('ffmpeg-resolved-path.png'),
    })
    await mainWindow.setViewportSize({ width: 600, height: 740 })
    await displayedPath.scrollIntoViewIfNeeded()
    const filenameBounds = await displayedPath.evaluate((element) => {
      const tail = element.querySelector(
        '[aria-hidden="true"]:last-child > span'
      )
      const textNode = tail?.firstChild
      if (!textNode) throw new Error('Path suffix was not rendered')
      const range = document.createRange()
      range.setStart(
        textNode,
        (textNode.textContent?.length ?? 0) - 'ffmpeg'.length
      )
      range.setEnd(textNode, textNode.textContent?.length ?? 0)
      const filename = range.getBoundingClientRect()
      const container = element.getBoundingClientRect()
      return {
        filenameLeft: filename.left,
        filenameRight: filename.right,
        containerLeft: container.left,
        containerRight: container.right,
      }
    })
    expect(filenameBounds.filenameLeft).toBeGreaterThanOrEqual(
      filenameBounds.containerLeft
    )
    expect(filenameBounds.filenameRight).toBeLessThanOrEqual(
      filenameBounds.containerRight + 1
    )
    await managedRow.screenshot({
      path: testInfo.outputPath('ffmpeg-resolved-path-narrow.png'),
    })

    // Reproduce the pre-managed layout from #2494 with only the official
    // ffmpeg binary present, retaining its Internet-origin quarantine value.
    const quarantine = execFileSync(
      '/usr/bin/xattr',
      ['-p', 'com.apple.quarantine', binaryPath],
      { encoding: 'utf8' }
    ).trim()
    const legacyBinary = path.join(userDataDir, 'binaries', 'ffmpeg')
    await copyFile(binaryPath, legacyBinary)
    execFileSync('/usr/bin/xattr', [
      '-w',
      'com.apple.quarantine',
      quarantine,
      legacyBinary,
    ])
    await rename(
      path.join(userDataDir, 'binaries', 'ffmpeg-verified'),
      path.join(userDataDir, 'previous-verified-install')
    )
    await mainWindow.setViewportSize({ width: 1000, height: 740 })
    // A fresh legacy verification without metadata is a retryable error,
    // even though the local executable is a valid official release.
    await electronApp.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest(
        { urls: ['https://api.github.com/repos/motrixapp/ffmpeg-static/*'] },
        (_details, callback) => callback({ cancel: true })
      )
    })
    await card.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(card.getByRole('alert')).toContainText(
      copy.detectionRefreshFailed
    )
    await expect(
      card.getByText(enUS.settings.integration.media.detection.status.blocked, {
        exact: true,
      })
    ).toHaveCount(0)
    await electronApp.evaluate(({ session }) =>
      session.defaultSession.webRequest.onBeforeRequest(null)
    )
    await card.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(
      managedRow.getByTitle(legacyBinary, { exact: true })
    ).toBeVisible({ timeout: 120_000 })
    await expect(managedRow.getByText('In use', { exact: true })).toBeVisible()
    await expect(card.getByRole('alert')).toHaveCount(0)
    expect(
      execFileSync(
        '/usr/bin/xattr',
        ['-p', 'com.apple.quarantine', legacyBinary],
        { encoding: 'utf8' }
      ).trim()
    ).toBe(quarantine)
    await managedRow.screenshot({
      path: testInfo.outputPath('ffmpeg-legacy-verified.png'),
    })
    // Saved signed evidence must support later checks without GitHub, while
    // still running the real macOS signature and notarization checks.
    await electronApp.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest(
        { urls: ['https://api.github.com/repos/motrixapp/ffmpeg-static/*'] },
        (_details, callback) => callback({ cancel: true })
      )
    })
    const cachedDetection = await mainWindow.evaluate(async (channel) => {
      const api = (
        window as unknown as {
          motrix: { invoke: (channel: string) => Promise<unknown> }
        }
      ).motrix
      return api.invoke(channel)
    }, Queries.GetFfmpegDetection)
    expect(cachedDetection).toMatchObject({ active: { path: legacyBinary } })
    await electronApp.evaluate(({ session }) =>
      session.defaultSession.webRequest.onBeforeRequest(null)
    )
  })
  test('shows detection status and saves a manual path', async ({
    mainWindow,
  }, testInfo) => {
    // 1. Open Settings page from the main sidebar.
    await mainWindow
      .getByRole('link', { name: 'Settings', exact: true })
      .click()

    // 2. Media tools live in the Integration card.
    await mainWindow.getByText('Integration', { exact: true }).first().click()

    // 3. The media section is lower in the scrollable Integration dialog.
    const detectionCard = mainWindow.getByRole('region', {
      name: 'FFmpeg',
      exact: true,
    })
    await detectionCard.scrollIntoViewIfNeeded()
    await expect(detectionCard).toBeVisible()

    // 4. Open the manual candidate editor and change the binary path.
    await detectionCard
      .getByRole('button', { name: 'Advanced options', exact: true })
      .click()
    const envRow = detectionCard.getByTestId('candidate-row-env')
    for (const width of [1000, 600]) {
      await mainWindow.setViewportSize({ width, height: 740 })
      await envRow.scrollIntoViewIfNeeded()
      const bounds = await envRow.evaluate((row) => {
        const [source, location, state] = Array.from(row.children)
        const sourceRect = source.getBoundingClientRect()
        const locationRect = location.getBoundingClientRect()
        const stateRect = state.getBoundingClientRect()
        const textRange = document.createRange()
        textRange.selectNodeContents(source)
        const sourceText = textRange.getBoundingClientRect()
        return {
          sourceRight: sourceRect.right,
          sourceTextRight: sourceText.right,
          locationLeft: locationRect.left,
          locationRight: locationRect.right,
          stateLeft: stateRect.left,
          sourceCenter: (sourceRect.top + sourceRect.bottom) / 2,
          locationCenter: (locationRect.top + locationRect.bottom) / 2,
          stateCenter: (stateRect.top + stateRect.bottom) / 2,
        }
      })
      expect(bounds.sourceTextRight).toBeLessThanOrEqual(bounds.sourceRight + 1)
      expect(bounds.locationLeft - bounds.sourceRight).toBeGreaterThanOrEqual(
        11
      )
      expect(bounds.stateLeft - bounds.locationRight).toBeGreaterThanOrEqual(11)
      expect(
        Math.abs(bounds.sourceCenter - bounds.locationCenter)
      ).toBeLessThan(2)
      expect(Math.abs(bounds.sourceCenter - bounds.stateCenter)).toBeLessThan(2)
      await envRow.locator('..').screenshot({
        path: testInfo.outputPath(`ffmpeg-horizontal-columns-${width}.png`),
      })
    }
    await detectionCard
      .getByRole('button', { name: 'Edit custom FFmpeg path' })
      .click()
    const pathInput = mainWindow.locator(
      '[data-testid="media-binary-path-input"]'
    )
    await pathInput.fill('/tmp/custom-ffmpeg')
    await expect(pathInput).toHaveValue('/tmp/custom-ffmpeg')
    await expect(pathInput).toHaveAttribute('title', '/tmp/custom-ffmpeg')

    // 5. Save and verify that the dialog closes.
    await mainWindow.getByRole('button', { name: 'Save' }).click()
    await expect(pathInput).not.toBeVisible()
  })
})
