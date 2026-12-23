import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { verifyBtFiles } from '@core/task/bt-file-verifier'
import { parseBtFileLayout } from '@core/task/bt-storage-layout'
import { parseTorrent } from '@motrix/torrent'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createTorrent } from './create-torrent'

const block = 16384
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'motrix-make-v2-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
const sha256 = (...buffers: Buffer[]) =>
  createHash('sha256').update(Buffer.concat(buffers)).digest()

it.each(['hybrid', 'v2'] as const)(
  'writes a verifiable %s piece layer including the partial final piece',
  async (format) => {
    const input = path.join(dir, 'sample.bin')
    const blocks = [1, 2, 3, 4, 5].map((n) =>
      Buffer.alloc(n === 5 ? 123 : block, n)
    )
    await writeFile(input, Buffer.concat(blocks))
    const result = await createTorrent({
      format,
      sourcePath: input,
      pieceLength: block * 2,
      private: true,
      trackers: ['https://tracker.example/announce'],
      webSeeds: ['https://example.org/data'],
      comment: 'test',
    })
    const parsed = parseTorrent(result.bytes)
    expect(parsed.identity.kind).toBe(format)
    expect(parsed.private).toBe(true)
    expect(parsed.webSeeds).toEqual(['https://example.org/data'])
    expect(parsed.comment).toBe('test')
    expect(parsed.v1 !== undefined).toBe(format === 'hybrid')
    const [a, b, c, d, e] = blocks.map((data) => sha256(data))
    const zero = Buffer.alloc(32)
    const L = sha256(a, b),
      M = sha256(c, d),
      R = sha256(e, zero)
    const root = sha256(sha256(L, M), sha256(R, sha256(zero, zero)))
    expect(Buffer.from(parsed.v2!.files[0].piecesRoot!)).toEqual(root)
    const layer = parsed.v2!.pieceLayers.get(root.toString('hex'))!
    expect([layer.hex(0), layer.hex(1), layer.hex(2)]).toEqual(
      [L, M, R].map((digest) => digest.toString('hex'))
    )
    expect(result.pieceCount).toBe(3)
    if (parsed.identity.kind === 'hybrid') {
      expect(result.infoHash).toBe(parsed.identity.sha1)
      expect(result.infoHashV2).toBe(parsed.identity.sha256)
    } else if (parsed.identity.kind === 'v2') {
      expect(result.infoHash).toBe(parsed.identity.sha256)
    }
    const verify = () =>
      verifyBtFiles({ metadata: result.bytes, payloadPath: input })
    expect((await verify()).complete).toBe(true)
    blocks[4].fill(10)
    await writeFile(input, Buffer.concat(blocks))
    expect((await verify()).complete).toBe(false)
  }
)

it('aligns hybrid files with virtual padding, reuses layers and keeps empty files', async () => {
  const sourcePath = path.join(dir, 'mix')
  await mkdir(path.join(sourcePath, '.pad'), { recursive: true })
  const data = Buffer.alloc(block + 3, 9)
  await writeFile(path.join(sourcePath, '.pad', 'asset'), data)
  await writeFile(path.join(sourcePath, 'empty'), '')
  await writeFile(path.join(sourcePath, 'file'), data)
  await writeFile(path.join(sourcePath, '视频'), 'end')
  const updates: number[] = []
  const result = await createTorrent(
    { format: 'hybrid', sourcePath, pieceLength: block },
    { onProgress: (processed) => updates.push(processed) }
  )
  const t = parseTorrent(result.bytes)
  expect(result.fileCount).toBe(4)
  expect(result.pieceCount).toBe(5)
  expect(result.totalSize).toBe(2 * data.length + 3)
  expect(Math.max(...updates)).toBe(result.totalSize)
  expect(t.v2?.files).toHaveLength(4)
  expect(t.v2?.files[1].piecesRoot).toBeUndefined()
  expect(t.v2?.pieceLayers.size).toBe(1)
  const pads = t.v1!.files.filter((f) => f.padding)
  expect(pads.map((f) => f.length)).toEqual([
    BigInt(block - 3),
    BigInt(block - 3),
  ])
  expect(new TextDecoder().decode(pads[0].path[0])).not.toBe('.pad')
  const padded = createHash('sha1')
    .update(data.subarray(block))
    .update(Buffer.alloc(block - 3))
    .digest('hex')
  expect(t.v1?.pieces.hex(1)).toBe(padded)
  expect(t.v1?.pieces.hex(3)).toBe(padded)
  expect(t.v1?.pieces.hex(4)).toBe(
    createHash('sha1').update('end').digest('hex')
  )
  expect(
    (await verifyBtFiles({ metadata: result.bytes, payloadPath: sourcePath }))
      .complete
  ).toBe(true)
  expect(await readdir(path.join(sourcePath, '.pad'))).toEqual(['asset'])
})

it.each(['file.bin', 'nested/file.bin'])(
  'finds the actual v2 payload for a directory containing only %s',
  async (relative) => {
    const folder = path.join(dir, 'bundle')
    const target = path.join(folder, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, Buffer.alloc(block * 2 + 1, 9))
    const result = await createTorrent({
      sourcePath: folder,
      format: 'v2',
      pieceLength: block * 8,
    })
    const layout = await parseBtFileLayout(result.bytes)
    expect(
      path.join(
        result.seedDir,
        layout.torrentRootName,
        layout.files[0].pathInsideRoot ?? ''
      )
    ).toBe(target)
    expect(parseTorrent(result.bytes).v2?.pieceLayers.size).toBe(0)
    expect(
      (
        await verifyBtFiles({
          metadata: result.bytes,
          payloadPath: path.join(result.seedDir, layout.torrentRootName),
        })
      ).complete
    ).toBe(true)
  }
)

it.each(['hybrid', 'v2'] as const)(
  'aborts a large %s torrent during the shared read pass',
  async (format) => {
    const sourcePath = path.join(dir, 'large')
    await writeFile(sourcePath, Buffer.alloc(2 * 1024 * 1024 + 7, 1))
    const controller = new AbortController()
    await expect(
      createTorrent(
        { sourcePath, format, pieceLength: 2 * 1024 * 1024 },
        { signal: controller.signal, onProgress: () => controller.abort() }
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
  }
)
