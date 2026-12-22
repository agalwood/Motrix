import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  parseEngineTorrentMetadata,
  projectEngineTorrent,
} from '@shared/lib/engine-torrent'
import type { BtVerificationResult } from '@shared/schemas/bt-storage'
import type { BtFilePaths } from '@shared/schemas/task-file-rename'
import { parseBtFileLayout, UnsafeTorrentPathError } from './bt-storage-layout'
import { BtV2Piece } from './bt-v2-piece'

const READ_BYTES = 1024 * 1024
const MAX_EXAMPLES = 10
const ZERO_BYTES = Buffer.alloc(16 * 1024)

function appendZeros(hash: ReturnType<typeof createHash>, length: number) {
  while (length > 0) {
    const take = Math.min(length, ZERO_BYTES.length)
    hash.update(ZERO_BYTES.subarray(0, take))
    length -= take
  }
}

export interface VerifyBtFilesInput {
  metadata: Uint8Array
  /** Exact payload file or torrent root directory, not its parent. */
  payloadPath: string
  filePaths?: BtFilePaths
  selectedFiles?: readonly number[]
  signal?: AbortSignal
  onProgress?: (checkedPieces: number, totalPieces: number) => void
}

/** Hashes local v1, v2 and hybrid pieces without opening a writer or a network session. */
export async function verifyBtFiles(
  input: VerifyBtFilesInput
): Promise<BtVerificationResult> {
  input.signal?.throwIfAborted()
  // Strict parsing checks every piece layer against its file root before any
  // payload access. An info-only magnet without proofs is not a failed hash.
  const raw = parseEngineTorrentMetadata(input.metadata)
  const parsed = projectEngineTorrent(raw)
  const layout = await parseBtFileLayout(
    input.metadata,
    undefined,
    parsed,
    input.filePaths
  )
  const files = parsed.files ?? []
  const pieces = parsed.pieces
  const pieceLength = parsed.pieceLength ?? 0
  const totalLength = parsed.length ?? -1
  if (
    !Number.isSafeInteger(pieceLength) ||
    pieceLength <= 0 ||
    !Number.isSafeInteger(totalLength) ||
    totalLength < 0 ||
    (!raw.v2 &&
      (!pieces || pieces.length !== Math.ceil(totalLength / pieceLength)))
  )
    throw new UnsafeTorrentPathError('Invalid torrent piece table')

  const selected = new Set(
    input.selectedFiles?.length
      ? input.selectedFiles
      : files.map((_, index) => index)
  )
  if ([...selected].some((index) => !Number.isInteger(index) || !files[index]))
    throw new UnsafeTorrentPathError('Invalid torrent file selection')
  for (const index of selected) if (files[index].padding) selected.delete(index)
  if (!selected.size) throw new UnsafeTorrentPathError('No data files selected')
  if (!path.isAbsolute(input.payloadPath) || input.payloadPath.includes('\0'))
    throw new UnsafeTorrentPathError('The payload path must be absolute')

  const root = path.resolve(input.payloadPath)
  const parent = await realpath(path.dirname(root))
  const payload = path.join(parent, path.basename(root))
  const names = new Set<string>()
  let offset = 0
  const ranges: Array<[number, number]> = []
  const entries = files.map((file, index) => {
    if (
      !Number.isSafeInteger(file.length) ||
      file.length < 0 ||
      (!raw.v2 && file.offset !== offset)
    )
      throw new UnsafeTorrentPathError('Invalid torrent file lengths')
    offset += file.length
    if (!Number.isSafeInteger(offset))
      throw new UnsafeTorrentPathError('Torrent length exceeds the safe range')
    const relative = layout.files[index].pathInsideRoot
    const key = (relative ?? path.basename(payload))
      .normalize('NFC')
      .toLowerCase()
    if (!file.padding && names.has(key))
      throw new UnsafeTorrentPathError('Overlapping torrent paths')
    if (!file.padding) names.add(key)
    if (!raw.v2 && selected.has(index) && file.length) {
      const start = Math.floor(file.offset / pieceLength)
      const end = Math.floor((offset - 1) / pieceLength)
      const last = ranges.at(-1)
      if (last && start <= last[1] + 1) last[1] = end
      else ranges.push([start, end])
    }
    return {
      ...file,
      relative,
      absolute: relative === null ? payload : path.join(payload, relative),
    }
  })
  if (offset !== totalLength)
    throw new UnsafeTorrentPathError('Invalid total torrent length')
  for (const name of names) {
    const parts = name.split(path.sep)
    for (let i = 1; i < parts.length; i++)
      if (names.has(parts.slice(0, i).join(path.sep)))
        throw new UnsafeTorrentPathError('Overlapping torrent paths')
  }

  const result: BtVerificationResult = {
    complete: false,
    checkedPieces: 0,
    totalPieces: raw.v2
      ? files.reduce(
          (count, file, index) =>
            count +
            (selected.has(index) ? Math.ceil(file.length / pieceLength) : 0),
          0
        )
      : ranges.reduce((count, [start, end]) => count + end - start + 1, 0),
    validPieces: 0,
    missingFiles: [],
    invalidFiles: [],
  }
  const addExample = (list: string[], name: string) => {
    if (list.length < MAX_EXAMPLES && !list.includes(name)) list.push(name)
  }
  const stamps = new Map<string, string>()
  const stamp = (s: Awaited<ReturnType<typeof statFile>>) =>
    `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
  const missing = (error: unknown) =>
    ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
  const inspect = async (entry: (typeof entries)[number]) => {
    // Resolve user-selected parent aliases once; refuse links inside the payload.
    const components =
      entry.relative === null ? [] : entry.relative.split(path.sep).slice(0, -1)
    let directory = payload
    if (layout.multiFile) {
      for (const component of ['', ...components]) {
        if (component) directory = path.join(directory, component)
        const s = await lstat(directory)
        if (!s.isDirectory() || s.isSymbolicLink())
          throw new UnsafeTorrentPathError(
            'Torrent payload contains an unsafe directory'
          )
      }
    }
    const named = await statFile(entry.absolute)
    if (!named.isFile() || named.isSymbolicLink())
      throw new UnsafeTorrentPathError('Torrent payload is not a regular file')
    if ((await realpath(entry.absolute)) !== entry.absolute)
      throw new UnsafeTorrentPathError('Torrent payload path changed')
    return named
  }

  // Check the entire physical layout for unsafe paths, even unselected files.
  // BEP 47 padding is virtual and never denotes a file to open.
  const inspectLayout = async (initial: boolean) => {
    for (const [index, entry] of entries.entries()) {
      input.signal?.throwIfAborted()
      if (entry.padding) continue
      const previous = stamps.get(entry.absolute)
      try {
        const current = await inspect(entry)
        if (current.size !== BigInt(entry.length))
          addExample(result.invalidFiles, entry.path)
        if (initial) stamps.set(entry.absolute, stamp(current))
        else if (previous !== stamp(current))
          addExample(result.invalidFiles, entry.path)
      } catch (error) {
        if (!missing(error)) throw error
        if (selected.has(index)) addExample(result.missingFiles, entry.path)
        else if (previous !== undefined)
          addExample(result.invalidFiles, entry.path)
      }
    }
  }
  await inspectLayout(true)
  if (result.missingFiles.length || result.invalidFiles.length) return result

  const buffer = Buffer.allocUnsafe(READ_BYTES)
  let current:
    | { index: number; handle: Awaited<ReturnType<typeof open>> }
    | undefined
  const close = async () => {
    const opened = current
    current = undefined
    await opened?.handle.close()
  }
  const read = async (
    index: number,
    position: number,
    length: number,
    hash: { update(data: Uint8Array): void }
  ) => {
    const entry = entries[index]
    try {
      if (current?.index !== index) {
        await close()
        const named = await inspect(entry)
        if (named.size !== BigInt(entry.length)) {
          addExample(result.invalidFiles, entry.path)
          return false
        }
        const handle = await open(
          entry.absolute,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        )
        current = { index, handle }
        const opened = await handle.stat({ bigint: true })
        if (!opened.isFile() || stamp(named) !== stamp(opened))
          throw new Error('Torrent file changed while opening')
        const previous = stamps.get(entry.absolute)
        if (previous && previous !== stamp(opened))
          throw new Error('Torrent file changed while checking')
        stamps.set(entry.absolute, stamp(opened))
      }
      let remaining = length
      while (remaining > 0) {
        input.signal?.throwIfAborted()
        const { bytesRead } = await current.handle.read(
          buffer,
          0,
          Math.min(buffer.length, remaining),
          position
        )
        if (bytesRead === 0) {
          addExample(result.invalidFiles, entry.path)
          return false
        }
        hash.update(buffer.subarray(0, bytesRead))
        position += bytesRead
        remaining -= bytesRead
      }
      return true
    } catch (error) {
      if (!missing(error)) throw error
      addExample(result.missingFiles, entry.path)
      return false
    }
  }

  let lastProgress = 0
  const recordPiece = (valid: boolean) => {
    result.checkedPieces++
    if (valid) result.validPieces++
    if (Date.now() - lastProgress >= 200) {
      input.onProgress?.(result.checkedPieces, result.totalPieces)
      lastProgress = Date.now()
    }
  }

  try {
    if (raw.v2) {
      for (const [index, entry] of entries.entries()) {
        if (!selected.has(index) || !entry.length) continue
        const root = raw.v2.files[index].piecesRoot
        if (!root) throw new UnsafeTorrentPathError('Missing torrent file root')
        const multiPiece = entry.length > pieceLength
        const layer = multiPiece
          ? raw.v2.pieceLayers.get(Buffer.from(root).toString('hex'))
          : undefined
        if (multiPiece && !layer)
          throw new UnsafeTorrentPathError('Missing torrent piece layer')
        for (
          let position = 0;
          position < entry.length;
          position += pieceLength
        ) {
          input.signal?.throwIfAborted()
          const length = Math.min(pieceLength, entry.length - position)
          const tree = new BtV2Piece()
          const sha1 = raw.v1 ? createHash('sha1') : undefined
          const valid = await read(index, position, length, {
            update(bytes) {
              tree.update(bytes)
              sha1?.update(bytes)
            },
          })
          if (!valid) {
            recordPiece(false)
            continue
          }
          // Hybrid torrents commit to both views of the same payload. The
          // implicit v1 padding is excluded from v2 block hashes.
          let hybridMatches = true
          if (sha1 && raw.v1) {
            const absolute = entry.offset + position
            const remaining = Number(raw.v1.length - BigInt(absolute))
            appendZeros(sha1, Math.min(pieceLength, remaining) - length)
            hybridMatches = sha1
              .digest()
              .equals(raw.v1.pieces.at(absolute / pieceLength))
          }
          const expected = layer?.at(position / pieceLength) ?? root
          recordPiece(
            hybridMatches &&
              tree.digest(pieceLength, multiPiece).equals(expected)
          )
        }
      }
    } else if (pieces) {
      let fileIndex = 0
      for (const [start, end] of ranges) {
        for (let piece = start; piece <= end; piece++) {
          input.signal?.throwIfAborted()
          const hash = createHash('sha1')
          let position = piece * pieceLength
          const endOffset = Math.min(position + pieceLength, totalLength)
          let valid = true
          while (position < endOffset) {
            const entry = entries[fileIndex]
            if (entry.offset + entry.length <= position) {
              fileIndex++
              continue
            }
            const length =
              Math.min(endOffset, entry.offset + entry.length) - position
            if (entry.padding) appendZeros(hash, length)
            else if (
              !(await read(fileIndex, position - entry.offset, length, hash))
            )
              valid = false
            position += length
          }
          recordPiece(valid && hash.digest().equals(pieces.at(piece)))
        }
      }
    }
    await close()
    await inspectLayout(false)
    input.signal?.throwIfAborted()
    result.complete =
      result.validPieces === result.totalPieces &&
      !result.missingFiles.length &&
      !result.invalidFiles.length
    input.onProgress?.(result.checkedPieces, result.totalPieces)
    return result
  } finally {
    await close()
  }
}

function statFile(filePath: string) {
  return lstat(filePath, { bigint: true })
}
