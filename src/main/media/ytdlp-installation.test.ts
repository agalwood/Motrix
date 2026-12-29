import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findMacDenoFallback } from './ytdlp-installation'

describe('macOS yt-dlp runtime lookup', () => {
  let home: string
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'motrix-runtime-'))
  })
  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })
  async function install(dir: string, mode = 0o755) {
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'deno')
    await writeFile(file, 'test fixture', { mode })
    return file
  }
  it('locates a Homebrew runtime outside the Finder path without changing PATH', async () => {
    const env = process.env.PATH
    const bin = path.join(home, 'brew', 'bin')
    const file = await install(bin)
    expect(await findMacDenoFallback('', home, [bin])).toBe(file)
    expect(await findMacDenoFallback(bin, home, [bin])).toBeNull()
    expect(process.env.PATH).toBe(env)
  })
  it('discovers Deno installed after a failed lookup and skips directories', async () => {
    const bin = path.join(home, 'bin')
    await mkdir(path.join(bin, 'deno'), { recursive: true })
    expect(await findMacDenoFallback('', home, [bin])).toBeNull()
    const file = await install(path.join(home, '.deno', 'bin'))
    expect(await findMacDenoFallback('', home, [bin])).toBe(file)
  })
  it.skipIf(process.platform === 'win32')(
    'ignores non-executable candidates',
    async () => {
      await install(path.join(home, '.deno', 'bin'), 0o644)
      expect(await findMacDenoFallback('', home, [])).toBeNull()
    }
  )
  it('stops when the inspection is cancelled', async () => {
    await expect(
      findMacDenoFallback('', home, [], AbortSignal.abort())
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
