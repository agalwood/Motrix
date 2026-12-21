import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ErrorCodes } from '@motrix/mdxp'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createPairedDownloadPolicy } from './agent-download'

let root: string
let downloads: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'motrix-agent-')))
  downloads = path.join(root, 'downloads')
  await mkdir(downloads)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('delegates only the current default, including a user-configured alias', async () => {
  const alias = path.join(root, 'alias')
  await symlink(downloads, alias, 'junction')
  let current = alias
  const { prepareSaveDir: prepare, revalidateSaveDir } =
    createPairedDownloadPolicy(() => current)
  expect(await prepare(alias)).toBe(downloads)
  expect(await prepare(downloads)).toBe(downloads)
  const other = path.join(root, 'downloads-other')
  await mkdir(other)
  for (const input of [
    other,
    root,
    'downloads',
    path.join(downloads, 'child'),
  ]) {
    await expect(prepare(input)).rejects.toMatchObject({
      code: ErrorCodes.PermissionDenied,
    })
  }
  current = other
  await expect(revalidateSaveDir(downloads)).rejects.toMatchObject({
    code: ErrorCodes.PermissionDenied,
  })
  await expect(prepare(downloads)).rejects.toMatchObject({
    code: ErrorCodes.PermissionDenied,
  })
  expect(await prepare(other)).toBe(other)
})

it('fails closed without disclosing the path of an unavailable default', async () => {
  const missing = path.join(root, 'missing')
  await expect(
    createPairedDownloadPolicy(() => missing).prepareSaveDir(missing)
  ).rejects.toMatchObject({
    code: ErrorCodes.PermissionDenied,
    message: expect.not.stringContaining(root),
  })
})
