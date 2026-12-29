import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearPartCache, openPartCache } from './segment-cache'
import type { SegmentPlan } from './segment-plan'

let dir: string
const plan: SegmentPlan = {
  isComplete: true,
  container: 'fmp4',
  timeline: 'a',
  segments: [0, 1].map((index) => ({
    index,
    url: `https://v.googlevideo.com/videoplayback?itag=251&source=youtube&range=${index}&lmt=50&clen=6&sig=old`,
    expectedBytes: 3,
  })),
}
const key = 'f'.repeat(64)
const cache = async (input = plan) => openPartCache(dir, 'video', key, input)
async function save() {
  const file = path.join(dir, 'input')
  await writeFile(file, '123')
  const original = await cache()
  await original!.save(0, file)
  await unlink(file)
  const folder = path.join(
    dir,
    (await readdir(dir)).find((name) => name.startsWith('parts-video'))!
  )
  return { folder, file: path.join(folder, (await readdir(folder))[0]) }
}
describe('verified media part reuse', () => {
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'motrix-verified-parts-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  it('reuses unchanged bytes after signed URLs rotate, with no signed URLs on disk', async () => {
    const { file } = await save()
    expect(file).not.toContain('sig=')
    const fresh = {
      ...plan,
      segments: plan.segments.map((p) => ({
        ...p,
        url: p.url.replace('old', 'new'),
      })),
    }
    const out = path.join(dir, 'output')
    const next = await cache(fresh)
    expect(await next?.restore(0, out)).toBe(3)
    expect(await readFile(out, 'utf8')).toBe('123')
    expect(await next?.restore(1, out)).toBeUndefined()
    await clearPartCache(dir)
    expect(await readdir(dir)).toEqual(['output'])
  })
  it('treats modified bytes and changed media identity as misses', async () => {
    const { file } = await save()
    const out = path.join(dir, 'output')
    for (const altered of [
      { ...plan, timeline: 'b' },
      {
        ...plan,
        segments: plan.segments.map((p) => ({
          ...p,
          url: p.url.replace('lmt=50', 'lmt=51'),
        })),
      },
    ]) {
      expect(await (await cache(altered))?.restore(0, out)).toBeUndefined()
    }
    expect(
      await (await openPartCache(dir, 'audio', key, plan))?.restore(0, out)
    ).toBeUndefined()
    expect(
      await (await openPartCache(dir, 'video', 'other', plan))?.restore(0, out)
    ).toBeUndefined()
    await writeFile(file, 'xyz')
    expect(await (await cache())?.restore(0, out)).toBeUndefined()
    await expect(readFile(out)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('does not touch a pre-existing destination, incomplete streams or encrypted segments', async () => {
    await save()
    const out = path.join(dir, 'out')
    await writeFile(out, 'other')
    expect(await (await cache())?.restore(0, out)).toBeUndefined()
    expect(await readFile(out, 'utf8')).toBe('other')
    expect(await cache({ ...plan, isComplete: false })).toBeUndefined()
    expect(
      await cache({
        ...plan,
        init: {
          url: 'https://example.com',
          key: {
            method: 'AES-128',
            uri: 'https://example.com',
            iv: new Uint8Array(16),
          },
        },
      })
    ).toBeUndefined()
  })
  it('prunes expired checkpoints but preserves task metadata', async () => {
    const { folder } = await save()
    const metadata = path.join(dir, 'files.json')
    await writeFile(metadata, '{}')
    await utimes(folder, new Date(0), new Date(0))
    await clearPartCache(dir, true)
    expect(await readdir(dir)).toEqual(['files.json'])
  })
  it.skipIf(process.platform === 'win32')(
    'never follows symlinks in cache directories or cached parts',
    async () => {
      const { file, folder } = await save()
      const victim = path.join(dir, 'victim')
      await writeFile(victim, '123')
      await unlink(file)
      await symlink(victim, file)
      expect(
        await (await cache())?.restore(0, path.join(dir, 'out'))
      ).toBeUndefined()
      await rm(folder, { recursive: true })
      await mkdir(path.join(dir, 'other'))
      await symlink(path.join(dir, 'other'), folder)
      expect(await cache()).toBeUndefined()
      await clearPartCache(dir)
      expect(await readFile(victim, 'utf8')).toBe('123')
    }
  )
})
