import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createBtDirectStoragePlan,
  parseBtFileLayout,
} from '@core/task/bt-storage-layout'
import { confirmStorageMapping } from '@core/task/native-bt-storage'
import { storageTorrent } from '@test-utils/bt-storage'
import { bundled, start } from '@test-utils/taiji'
import { expect, it, vi } from 'vitest'

it
  .skipIf(!process.env.MOTRIX_TAIJI_BIN && !existsSync(bundled))
  .each([false, true])(
  'binds a moved BT payload, restores its GID, and rechecks real pieces (multiFile=%s)',
  async (multiFile) => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'taiji-storage-'))
    )
    let engine: Awaited<ReturnType<typeof start>> | undefined
    try {
      const source = path.join(root, 'chosen')
      const target = path.join(root, 'moved')
      const metadataPath = path.join(root, 'source.torrent')
      const files = [{ name: 'file', data: Buffer.alloc(16384, 31) }]
      if (multiFile)
        files.push({ name: 'nested/custom.bin', data: Buffer.alloc(16384, 13) })
      const metadata = storageTorrent(files, multiFile, 16384)
      const layout = await parseBtFileLayout(metadata)
      const { infoHash } = layout
      await writeFile(metadataPath, metadata)
      const plan = createBtDirectStoragePlan(source, layout, metadataPath)
      engine = await start(root)
      const gid = await engine.adapter.addTorrent({
        metadata,
        ...plan,
        pause: true,
      })
      for (const file of files) {
        const output = multiFile ? path.join(source, file.name) : source
        await mkdir(path.dirname(output), { recursive: true })
        await writeFile(output, file.data)
      }
      const binding = { source, target, multiFile }
      expect(await engine.adapter.btStorage.pause(gid, infoHash)).toBe(true)
      await engine.adapter.btStorage.bind(gid, infoHash, binding, true)
      await confirmStorageMapping(engine.adapter, gid, source, layout)
      await rename(source, target)
      // A restart between the host transaction and native binding must
      // allow binding a held paused row, without releasing the writer.
      await engine.close()
      engine = await start(root, true)
      await engine.adapter.btStorage.bind(gid, infoHash, binding, false)
      await confirmStorageMapping(engine.adapter, gid, target, layout)
      await engine.close()
      engine = await start(root, true)
      await confirmStorageMapping(engine.adapter, gid, target, layout)
      await engine.adapter.btStorage.bind(gid, infoHash, binding, false)
      await expect(
        engine.adapter.btStorage.recheck(gid, infoHash, vi.fn())
      ).resolves.toMatchObject({
        complete: true,
        validPieces: files.length,
        totalPieces: files.length,
      })
      await writeFile(
        multiFile ? path.join(target, 'file') : target,
        Buffer.alloc(16384, 111)
      )
      await expect(
        engine.adapter.btStorage.recheck(gid, infoHash, vi.fn())
      ).resolves.toMatchObject({
        complete: false,
        validPieces: files.length - 1,
        totalPieces: files.length,
      })
      await engine.adapter.btStorage.assertPaused(gid, infoHash)
    } finally {
      await engine?.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000
)
