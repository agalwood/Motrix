import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { encode, parseTorrent } from '@motrix/torrent'
import { expect, test } from '@playwright/test'
import { CURRENT_SETTINGS_VERSION } from '../../src/core/settings/migrations'
import {
  ADD_TASK_COLLAPSED_HEIGHT,
  TASK_FORM_WIDTH,
} from '../../src/shared/constants/add-task'
import { Commands } from '../../src/shared/protocol/commands'
import { Queries } from '../../src/shared/protocol/queries'
import { discoveryDetailSchema } from '../../src/shared/schemas/magnet-resolution'
import type { DownloadTask } from '../../src/shared/types/task'
import { startV2MetadataPeer } from '../../src/test-utils/v2-metadata-peer'
import { getFreePort } from '../helpers/free-port'

test('create on the server, download in the browser, and seed the original folder', async ({
  page,
}, info) => {
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'motrix-web-creator-'))
  )
  const data = path.join(root, 'data'),
    allowed = path.join(root, 'downloads'),
    content = path.join(allowed, 'collection')
  await mkdir(data, { recursive: true })
  await mkdir(content, { recursive: true })
  const payload = Buffer.alloc(65540, 77)
  await writeFile(path.join(content, 'disc.bin'), payload)
  await writeFile(path.join(allowed, 'single.bin'), 'local server data')
  await writeFile(
    path.join(data, 'settings.json'),
    JSON.stringify({
      version: CURRENT_SETTINGS_VERSION,
      app: { language: 'en-US', defaultSaveDir: allowed },
      onboarding: { disclaimerAccepted: true },
      tracker: { autoSync: false },
      engine: {
        rpcPort: await getFreePort(),
        seedRatio: 0,
        seedTime: 0,
        dhtEnabled: false,
        btEnableLpd: false,
      },
    })
  )
  const port = await getFreePort(),
    token = randomUUID()
  const origin = `http://127.0.0.1:${port}`,
    base = `${origin}/motrix`
  const trackerPort = await getFreePort()
  const trackerBase = `http://127.0.0.1:${trackerPort}`
  const trusted = `${trackerBase}/announce`
  const server = spawn(
    process.execPath,
    [path.join(repo, 'dist/server/index.mjs')],
    {
      cwd: repo,
      env: {
        ...process.env,
        PORT: String(port),
        MOTRIX_DATA_DIR: data,
        MOTRIX_DEFAULT_SAVE_DIR: allowed,
        MOTRIX_ALLOWED_SAVE_DIRS: allowed,
        MOTRIX_MDXP_PORT: '0',
        MOTRIX_MDXP_HOST: '127.0.0.1',
        MOTRIX_REMOTE_EXTENSION_ENABLED: 'false',
        MOTRIX_PUBLIC_URL: origin,
        MOTRIX_WEB_BASE_PATH: '/motrix',
        MOTRIX_OPERATOR_TOKEN: token,
        MOTRIX_MAGNET_TRACKERS: trusted,
        MOTRIX_TAIJI_BIN: path.join(
          repo,
          'extra',
          process.platform,
          process.arch,
          process.platform === 'win32' ? 'taiji.exe' : 'taiji'
        ),
        MOTRIX_RENDERER_DIR: path.join(repo, 'dist/renderer-web'),
        MOTRIX_BUILTIN_PLUGIN_DIR: path.join(repo, 'dist/builtin-plugins'),
        NODE_ENV: 'production',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  let logs = ''
  const append = (chunk: Buffer) => {
    logs = (logs + chunk.toString()).slice(-24000)
  }
  server.stdout.on('data', append)
  server.stderr.on('data', append)
  const exited = new Promise<void>((resolve) =>
    server.once('exit', () => resolve())
  )
  try {
    await expect
      .poll(
        async () => {
          if (server.exitCode !== null) throw Error(logs)
          try {
            return (await page.request.get(`${base}/healthz`)).ok()
          } catch {
            return false
          }
        },
        { timeout: 25000 }
      )
      .toBe(true)
    expect(
      (
        await page.request.post(`${base}/rpc/auth/login`, {
          data: { token },
          headers: { origin },
        })
      ).ok()
    ).toBe(true)
    await page.goto(`${base}/`)
    const openFileMenu = async (label: string) => {
      await page.getByRole('button', { name: 'Motrix', exact: true }).click()
      await page.getByRole('menuitem', { name: 'File', exact: true }).hover()
      await page.getByRole('menuitem', { name: label, exact: true }).click()
    }
    await openFileMenu('New Task…')
    const add = page.getByRole('dialog', { name: 'New Task' })
    await expect(add).toBeVisible()
    const size = () => add.boundingBox()
    await expect
      .poll(async () => Math.round((await size())?.height ?? 0))
      .toBe(ADD_TASK_COLLAPSED_HEIGHT)
    await expect
      .poll(async () => Math.round((await size())?.width ?? 0))
      .toBe(TASK_FORM_WIDTH)
    const addAdvanced = await add
      .getByRole('button', { name: 'Advanced', exact: true })
      .boundingBox()
    const addFooter = await add
      .locator('[data-slot="add-task-form-footer"]')
      .boundingBox()
    await add.getByRole('button', { name: 'Cancel', exact: true }).click()
    await openFileMenu('Create Torrent File…')
    const maker = page.getByRole('dialog', { name: 'Create torrent' })
    await expect
      .poll(async () => Math.round((await maker.boundingBox())?.height ?? 0))
      .toBe(ADD_TASK_COLLAPSED_HEIGHT)
    await expect
      .poll(async () => Math.round((await maker.boundingBox())?.width ?? 0))
      .toBe(TASK_FORM_WIDTH)
    expect(
      (
        await maker
          .getByRole('button', { name: 'Advanced', exact: true })
          .boundingBox()
      )?.height
    ).toBe(addAdvanced?.height)
    expect((await maker.locator('footer').boundingBox())?.height).toBe(
      addFooter?.height
    )
    await maker.screenshot({ path: info.outputPath('server-creator.png') })
    await maker.getByRole('button', { name: 'Advanced', exact: true }).click()
    await expect(maker.getByLabel('Comment', { exact: true })).toBeVisible()
    await maker.getByRole('button', { name: 'Advanced', exact: true }).click()
    await maker
      .getByRole('button', { name: 'Select folder', exact: true })
      .click()
    const picker = page.getByTestId('web-directory-picker')
    await picker.getByRole('option', { name: /collection/ }).click()
    await picker
      .getByRole('button', { name: 'Select folder', exact: true })
      .click()
    await maker
      .getByRole('textbox', { name: 'Trackers', exact: true })
      .fill('http://127.0.0.1:1/announce')
    await maker.getByRole('switch', { name: 'Private torrent' }).click()
    await maker
      .getByRole('switch', { name: 'Start seeding after saving' })
      .click()
    await maker.getByRole('button', { name: 'Create', exact: true }).click()
    const download = page.waitForEvent('download')
    await maker
      .getByRole('button', { name: 'Save .torrent', exact: true })
      .click()
    const file = await download
    expect(file.suggestedFilename()).toBe('collection.torrent')
    const downloaded = await file.path()
    if (!downloaded) throw new Error('Torrent download has no local artifact')
    const parsed = parseTorrent(new Uint8Array(await readFile(downloaded)))
    expect(parsed.v1?.multiFile).toBe(true)
    expect(parsed.v1?.pieces.length).toBe(3)
    expect(parsed.private).toBe(true)
    await expect(maker.getByRole('status')).toContainText(
      'The seeding task was submitted.'
    )
    const tasks = async (): Promise<DownloadTask[]> =>
      (
        await page.request.post(`${base}/rpc/query/query%3AlistTasks`, {
          data: { args: [] },
        })
      ).json()
    await expect
      .poll(
        async () =>
          (await tasks()).find(
            (t: { finalPath: string }) => t.finalPath === content
          )?.status,
        { timeout: 30000 }
      )
      .toBe('seeding')
    expect(await readFile(path.join(content, 'disc.bin'))).toEqual(payload)
    await maker
      .getByRole('button', { name: 'Close', exact: true })
      .last()
      .click()
    // Seed independent original paths so the v1, v2 and hybrid jobs coexist.
    for (const format of ['v2', 'hybrid'] as const) {
      const name = `share-${format}`
      const folder = path.join(allowed, name)
      await mkdir(path.join(folder, 'nested'), { recursive: true })
      await writeFile(path.join(folder, 'nested', 'video.bin'), payload)
      await writeFile(path.join(folder, 'cover.txt'), 'art')
      await openFileMenu('Create Torrent File…')
      await maker
        .getByRole('radio', {
          name: format === 'v2' ? 'v2' : 'Hybrid (v1 + v2)',
          exact: true,
        })
        .click()
      await maker
        .getByRole('button', { name: 'Select folder', exact: true })
        .click()
      await picker.getByRole('option', { name: new RegExp(name) }).click()
      await picker
        .getByRole('button', { name: 'Select folder', exact: true })
        .click()
      await maker
        .getByRole('switch', { name: 'Start seeding after saving' })
        .click()
      await maker.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(maker.locator('code')).toHaveCount(
        format === 'hybrid' ? 2 : 1
      )
      const hashes = await maker.locator('code').allTextContents()
      const waiting = page.waitForEvent('download')
      await maker
        .getByRole('button', { name: 'Save .torrent', exact: true })
        .click()
      const saved = await waiting
      expect(saved.suggestedFilename()).toBe(`${name}.torrent`)
      const filePath = await saved.path()
      if (!filePath) throw new Error('Missing downloaded torrent')
      const result = parseTorrent(new Uint8Array(await readFile(filePath)))
      expect(result.identity.kind).toBe(format)
      if (result.identity.kind === 'v1') throw new Error('Missing v2 metadata')
      expect(hashes).toEqual(
        result.identity.kind === 'v2'
          ? [result.identity.sha256]
          : [result.identity.sha1, result.identity.sha256]
      )
      await expect(maker.getByRole('status')).toContainText(
        'The seeding task was submitted.'
      )
      await expect
        .poll(
          async () =>
            (await tasks()).find((task) => task.infoHash === hashes[0]),
          { timeout: 30000 }
        )
        .toMatchObject({ status: 'seeding', finalPath: folder })
      expect(await readFile(path.join(folder, 'nested', 'video.bin'))).toEqual(
        payload
      )
      await maker
        .getByRole('button', { name: 'Close', exact: true })
        .last()
        .click()
    }
    const nativePeer = await startV2MetadataPeer({
      pieceLength: 32768,
      pieces: 2,
    })
    const magnetPayload = nativePeer.payload
    const peer = {
      ...nativePeer,
      hash: nativePeer.infoHash,
      payloadRequests: () => nativePeer.payloadRequests,
    }
    const compact = Buffer.from([127, 0, 0, 1, peer.port >> 8, peer.port & 255])
    let payloadPhase = false
    const hits: string[] = []
    const tracker = createServer((request, response) => {
      const url = new URL(request.url ?? '/', trackerBase)
      if (url.searchParams.get('event') !== 'stopped') hits.push(url.pathname)
      response.end(
        encode({
          interval: 3600,
          peers:
            url.pathname === (payloadPhase ? '/original' : '/announce')
              ? compact
              : Buffer.alloc(0),
        })
      )
    })
    try {
      tracker.listen(trackerPort, '127.0.0.1')
      await once(tracker, 'listening')
      await openFileMenu('New Task…')
      const magnetDialog = page.getByRole('dialog', { name: 'New Task' })
      await magnetDialog
        .getByRole('textbox', { name: 'URLs' })
        .fill(
          `${peer.magnet}&tr=${encodeURIComponent(`${trackerBase}/original`)}`
        )
      await magnetDialog
        .getByRole('button', { name: 'Download', exact: true })
        .click()
      await expect.poll(() => hits).toContain('/original')
      const pending = (await tasks()).find(
        (task) => task.infoHash === peer.hash
      )
      if (!pending) throw new Error('Missing resolving magnet task')
      const owner = { taskId: pending.id, engineGid: pending.engineTaskId }
      const rpc = (channel: string, value: unknown) =>
        page.request.post(
          `${base}/rpc/${channel.startsWith('command:') ? 'command' : 'query'}/${encodeURIComponent(channel)}`,
          {
            data: { args: [value] },
            headers: { origin },
          }
        )
      const detail = discoveryDetailSchema.parse(
        await (await rpc(Queries.GetTaskDiscovery, owner)).json()
      )
      expect(detail.editable).toBe(true)
      const edit = {
        ...owner,
        attemptId: detail.resolution?.attemptId,
        trackerRevision: detail.resolution?.trackerRevision,
      }
      const blocked = `${trackerBase}/untrusted`
      expect(
        (
          await rpc(Commands.SetMagnetTrackers, {
            ...edit,
            trackers: [blocked],
          })
        ).ok()
      ).toBe(false)
      expect(
        (
          await rpc(Commands.UpdateSettings, { tracker: { pinned: [blocked] } })
        ).ok()
      ).toBe(false)
      expect(
        (
          await rpc(Commands.SetMagnetTrackers, {
            ...edit,
            trackers: [trusted],
          })
        ).ok()
      ).toBe(true)
      await expect.poll(() => hits).toContain('/announce')
      expect(hits).not.toContain('/untrusted')
      await expect
        .poll(
          async () =>
            (await tasks()).find((task) => task.infoHash === peer.hash)?.status,
          { timeout: 12000 }
        )
        .toBe('metadata_ready')
      const before = (await tasks()).find((task) => task.infoHash === peer.hash)
      if (!before) throw new Error('Missing resolved magnet task')
      expect(before.id).toBe(pending.id)
      expect(before.engineTaskId).toBe(pending.engineTaskId)
      expect(before.engineTaskId).toMatch(/^[a-f0-9]{16}$/)
      expect(peer.payloadRequests()).toEqual([])
      // The replacement is for discovery only. After selection, only the
      // original announce URL supplies a payload peer.
      hits.length = 0
      payloadPhase = true
      await expect(
        magnetDialog.getByText('payload.bin', { exact: true }).first()
      ).toBeVisible()
      await magnetDialog
        .getByRole('button', { name: 'Download', exact: true })
        .click()
      await expect
        .poll(
          async () =>
            (await tasks()).find((task) => task.id === before.id)
              ?.downloadedBytes,
          { timeout: 15000 }
        )
        .toBe(magnetPayload.length)
      const after = (await tasks()).find((task) => task.id === before.id)
      if (!after) throw new Error('Missing completed magnet task')
      expect(after.engineTaskId).toBe(before.engineTaskId)
      expect(hits).toContain('/original')
      expect(hits).not.toContain('/announce')
      expect(await readFile(after.finalPath)).toEqual(magnetPayload)
    } finally {
      tracker.closeAllConnections()
      await new Promise<void>((resolve) => tracker.close(() => resolve()))
      await peer.close()
    }
    const taskIdsAfterMagnet = (await tasks()).map((task) => task.id).sort()
    await openFileMenu('Create Torrent File…')
    await maker
      .getByRole('button', { name: 'Select file', exact: true })
      .click()
    await picker.getByRole('option', { name: /single.bin/ }).click()
    await picker
      .getByRole('button', { name: 'Select file', exact: true })
      .click()
    await maker.getByRole('button', { name: 'Create', exact: true }).click()
    const download2 = page.waitForEvent('download')
    await maker
      .getByRole('button', { name: 'Save .torrent', exact: true })
      .click()
    expect((await download2).suggestedFilename()).toBe('single.bin.torrent')
    await expect(maker.getByRole('status')).toContainText('Download requested')
    expect((await tasks()).map((task) => task.id).sort()).toEqual(
      taskIdsAfterMagnet
    )
    await maker
      .getByRole('button', { name: 'Close', exact: true })
      .last()
      .click()
    await page.setViewportSize({ width: 390, height: 600 })
    await page.getByRole('button', { name: 'Motrix', exact: true }).click()
    await page.getByRole('menuitem', { name: 'File', exact: true }).click()
    await page
      .getByRole('menuitem', { name: 'Create Torrent File…', exact: true })
      .click()
    await expect
      .poll(async () => Math.round((await maker.boundingBox())?.width ?? 0))
      .toBe(358)
    await maker.getByRole('button', { name: 'Advanced', exact: true }).click()
    await expect(
      maker.getByRole('button', { name: 'Create', exact: true })
    ).toBeInViewport()
    await page.request.post(`${base}/rpc/command/command%3AupdateSettings`, {
      data: { args: [{ app: { language: 'zh-CN' } }] },
      headers: { origin },
    })
    const localized = page.getByRole('dialog', { name: '创建种子' })
    await localized.getByRole('button', { name: '高级', exact: true }).waitFor()
    await localized.screenshot({
      path: info.outputPath('server-narrow-zh.png'),
    })
    await page.setViewportSize({ width: 1024, height: 768 })
    await localized.getByRole('button', { name: '高级', exact: true }).click()
    await expect
      .poll(async () =>
        Math.round((await localized.boundingBox())?.height ?? 0)
      )
      .toBe(ADD_TASK_COLLAPSED_HEIGHT)
    await localized.screenshot({
      path: info.outputPath('server-creator-zh.png'),
    })
  } catch (error) {
    {
      await info.attach('server-log', { body: logs, contentType: 'text/plain' })
      const settings = JSON.parse(
        await readFile(path.join(data, 'settings.json'), 'utf8')
      )
      const response = await fetch(
        `http://127.0.0.1:${settings.engine.rpcPort}/jsonrpc`,
        {
          method: 'POST',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'diagnostics',
            method: 'system.multicall',
            params: [
              [
                ...['tellActive', 'tellWaiting', 'tellStopped'].map(
                  (method) => ({
                    methodName: `taiji.${method}`,
                    params: [
                      `token:${settings.engine.rpcSecret}`,
                      ...(method === 'tellActive' ? [] : [0, 100]),
                    ],
                  })
                ),
              ],
            ],
          }),
        }
      ).catch(() => null)
      if (response)
        await info.attach('engine-status', {
          body: await response.text(),
          contentType: 'application/json',
        })
    }
    throw error
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM')
      const timeout = setTimeout(() => server.kill('SIGKILL'), 5000)
      await exited
      clearTimeout(timeout)
    }
    await rm(root, { recursive: true, force: true })
  }
})
