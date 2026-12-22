import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { FileCleanupServiceImpl } from './file-cleanup-service'

it.each([
  'movie.iso',
  'download.motrix',
  'name.motrix.motrix',
  'archive.aria2',
])(
  'removes only the owned payload %s and preserves every neighbor',
  async (name) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'motrix-owned-output-'))
    const file = path.join(dir, name)
    const neighbor = `${file}.aria2`
    try {
      await writeFile(file, 'payload')
      await writeFile(neighbor, 'other task')
      const cleanup = new FileCleanupServiceImpl({
        removePathRecursive: (candidate) =>
          rm(candidate, { recursive: true, force: true }),
      })
      await cleanup.cleanup(file)
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(neighbor, 'utf8')).toBe('other task')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
)
