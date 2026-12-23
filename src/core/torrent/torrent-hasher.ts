import { createHash } from 'node:crypto'
import { BtV2Piece, pieceLayerRoot } from '@core/task/bt-v2-piece'
import type { BInput } from '@motrix/torrent'
import { MAX_TORRENT_FILE_SIZE } from '@shared/lib/torrent-meta'
import type { TorrentFormat } from '@shared/schemas/create-torrent'

type Dictionary = Map<string | Uint8Array, BInput>
interface Member {
  segments: string[]
  stat: { size: number }
}

const zeros = Buffer.alloc(64 * 1024)

/** Hash each source once. Only v1 spans files. Hybrid aligns v1 offsets
 * using virtual zero bytes, which never enter the v2 tree or progress. */
export class TorrentHasher {
  readonly pieceCount: number
  private readonly pieces?: Buffer
  private readonly tree?: Dictionary
  readonly layers?: Dictionary
  private readonly layerKeys = new Set<string>()
  private readonly v1Files: BInput[] = []
  private readonly padDir: string
  private sha1?: ReturnType<typeof createHash>
  private piece?: BtV2Piece
  private used = 0
  private v1Offset = 0
  private layerOffset = 0
  private layer?: Buffer
  private root?: Buffer

  constructor(
    private readonly format: TorrentFormat,
    private readonly pieceLength: number,
    files: readonly Member[],
    totalSize: number
  ) {
    let layerBytes = 0
    let count = 0
    if (format !== 'v1') {
      this.tree = new Map()
      this.layers = new Map()
      for (const file of files) {
        const pieces = Math.ceil(file.stat.size / pieceLength)
        count += pieces
        if (pieces > 1) layerBytes += pieces * 32
      }
    } else count = Math.ceil(totalSize / pieceLength)
    this.pieceCount = count
    const v1Bytes = format === 'v2' ? 0 : count * 20
    if (v1Bytes + layerBytes > MAX_TORRENT_FILE_SIZE)
      throw new Error('Piece table exceeds the metainfo size limit')
    if (format !== 'v2') {
      this.pieces = Buffer.alloc(v1Bytes)
      this.sha1 = createHash('sha1')
    }
    // A real .pad folder may contain ordinary user data.
    const roots = new Set(files.map((file) => file.segments[0].toLowerCase()))
    let dir = '.pad'
    for (let i = 1; roots.has(dir); i++) dir = `.pad.${i}`
    this.padDir = dir
  }

  beginFile(length: number) {
    if (!this.tree) return
    this.layerOffset = 0
    this.root = undefined
    this.layer =
      length > this.pieceLength
        ? Buffer.alloc(Math.ceil(length / this.pieceLength) * 32)
        : undefined
  }

  update(bytes: Buffer) {
    for (let offset = 0; offset < bytes.length; ) {
      const length = Math.min(
        this.pieceLength - this.used,
        bytes.length - offset
      )
      const slice = bytes.subarray(offset, offset + length)
      this.sha1?.update(slice)
      if (this.tree) {
        this.piece ??= new BtV2Piece()
        this.piece.update(slice)
      }
      this.used += length
      offset += length
      if (this.used === this.pieceLength) this.finishPiece()
    }
  }

  private finishPiece() {
    if (this.sha1 && this.pieces) {
      this.pieces.set(this.sha1.digest(), this.v1Offset)
      this.v1Offset += 20
      this.sha1 = createHash('sha1')
    }
    if (this.piece) {
      const digest = this.piece.digest(this.pieceLength, !!this.layer)
      if (this.layer) {
        this.layer.set(digest, this.layerOffset)
        this.layerOffset += 32
      } else this.root = digest
      this.piece = undefined
    }
    this.used = 0
  }

  endFile(file: Member, last: boolean) {
    const length = file.stat.size
    if (this.pieces) this.v1Files.push({ length, path: file.segments })
    if (this.used && (last || this.tree)) {
      if (!last && this.format === 'hybrid') {
        const pad = this.pieceLength - this.used
        this.v1Files.push({
          attr: 'p',
          length: pad,
          path: [this.padDir, String(pad)],
        })
        for (let remaining = pad; remaining > 0; remaining -= zeros.length)
          this.sha1?.update(zeros.subarray(0, remaining))
      }
      this.finishPiece()
    }
    if (!this.tree || !this.layers) return
    if (this.layer) {
      if (this.layerOffset !== this.layer.length)
        throw new Error('Incomplete v2 piece layer')
      this.root = pieceLayerRoot(this.layer, this.pieceLength)
      const key = this.root.toString('hex')
      if (!this.layerKeys.has(key)) {
        this.layers.set(this.root, this.layer)
        this.layerKeys.add(key)
      }
    }
    let node = this.tree
    for (const part of file.segments) {
      let child = node.get(part)
      if (!child) {
        child = new Map<string | Uint8Array, BInput>()
        node.set(part, child)
      }
      if (!(child instanceof Map)) throw new Error('Invalid torrent file tree')
      node = child
    }
    if (length && !this.root) throw new Error('Missing v2 file root')
    node.set('', this.root ? { length, 'pieces root': this.root } : { length })
  }

  info(
    name: string,
    directory: boolean,
    totalSize: number
  ): Record<string, BInput> {
    const info: Record<string, BInput> = {
      name,
      'piece length': this.pieceLength,
    }
    if (this.pieces) {
      if (this.v1Offset !== this.pieces.length)
        throw new Error('Incomplete v1 piece table')
      info.pieces = this.pieces
      if (directory) info.files = this.v1Files
      else info.length = totalSize
    }
    if (this.tree) {
      info['meta version'] = 2
      info['file tree'] = this.tree
    }
    return info
  }
}
