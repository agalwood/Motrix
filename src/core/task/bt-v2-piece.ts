import { createHash } from 'node:crypto'

const BLOCK_BYTES = 16 * 1024
const ZERO_LEAF = Buffer.alloc(32)

function parent(left: Buffer, right: Buffer): Buffer {
  return createHash('sha256').update(left).update(right).digest()
}

/** Collapse hashes at a common height, keeping only one node per level. */
class MerkleLevel {
  private readonly stack: Array<Buffer | undefined> = []
  leaves = 0

  append(node: Buffer, level: number) {
    this.leaves += 2 ** level
    let left = this.stack[level]
    while (left) {
      this.stack[level] = undefined
      node = parent(left, node)
      level++
      left = this.stack[level]
    }
    this.stack[level] = node
  }

  root(target: number, empty: Buffer) {
    if (
      !this.leaves ||
      !Number.isInteger(Math.log2(target)) ||
      target < this.leaves
    )
      throw new Error('Invalid Merkle tree size')
    let zero: Buffer = empty
    for (let level = 0; this.leaves < target; level++) {
      if (this.stack[level]) this.append(zero, level)
      if (this.leaves < target) zero = parent(zero, zero)
    }
    const root = this.stack[Math.log2(target)]
    if (!root) throw new Error('Invalid torrent Merkle piece')
    return root
  }
}

/** A missing piece is a subtree of zero leaves at the piece height. */
export function pieceLayerRoot(layer: Buffer, pieceLength: number): Buffer {
  const tree = new MerkleLevel()
  for (let offset = 0; offset < layer.length; offset += 32)
    tree.append(layer.subarray(offset, offset + 32), 0)
  let zero: Buffer = ZERO_LEAF
  for (let width = BLOCK_BYTES; width < pieceLength; width *= 2)
    zero = parent(zero, zero)
  return tree.root(2 ** Math.ceil(Math.log2(tree.leaves)), zero)
}

/**
 * BEP 52 Merkle accumulator for one piece. A short final block hashes exactly
 * the bytes read. Absent blocks contribute zero hashes, never zero data.
 * Keep one subtree per level even when a piece spans many read buffers.
 */
export class BtV2Piece {
  private readonly tree = new MerkleLevel()
  private block = createHash('sha256')
  private blockBytes = 0

  update(bytes: Uint8Array) {
    let offset = 0
    while (offset < bytes.length) {
      const take = Math.min(
        BLOCK_BYTES - this.blockBytes,
        bytes.length - offset
      )
      this.block.update(bytes.subarray(offset, offset + take))
      this.blockBytes += take
      offset += take
      if (this.blockBytes === BLOCK_BYTES) {
        this.tree.append(this.block.digest(), 0)
        this.block = createHash('sha256')
        this.blockBytes = 0
      }
    }
  }

  digest(pieceLength: number, multiPiece: boolean): Buffer {
    if (this.blockBytes) this.tree.append(this.block.digest(), 0)
    // Single-piece files stop at their own root. For a multi-piece file the
    // layer is always at the full piece height, including its short tail.
    const target = multiPiece
      ? pieceLength / BLOCK_BYTES
      : 2 ** Math.ceil(Math.log2(this.tree.leaves))
    return this.tree.root(target, ZERO_LEAF)
  }
}
