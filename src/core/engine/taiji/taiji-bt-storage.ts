import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { isNotFoundError } from '../aria2/error-utils'
import type { BtEngineStorage, BtStorageBinding } from '../engine-adapter'
import type { TaijiRpcClient } from './taiji-rpc-client'

const count = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.number().int().nonnegative())

/** Engine acknowledgement alone is never proof of a pause or a verified piece. */
export class TaijiBtStorage implements BtEngineStorage {
  constructor(private readonly rpc: TaijiRpcClient) {}

  private async state(gid: string, hash: string) {
    const row = await this.rpc.storageState(gid)
    if (row.gid !== gid || row.infoHash?.toLowerCase() !== hash.toLowerCase())
      throw new Error('BT storage owner changed')
    return row
  }

  async pause(gid: string, hash: string) {
    const row = await this.state(gid, hash).catch((error) => {
      if (isNotFoundError(error)) return null
      throw error
    })
    if (!row || ['complete', 'error', 'removed'].includes(row.status))
      return false
    if (row.scheduling?.pool === 'check')
      throw new Error('BT check already running')
    if (row.status === 'paused') return true
    if ((await this.rpc.pause(gid)) !== gid)
      throw new Error('BT pause rejected')
    const deadline = performance.now() + 30_000
    do {
      const status = await this.state(gid, hash)
      if (status.status === 'paused' && status.scheduling?.pool !== 'check')
        return true
      await delay(100)
    } while (performance.now() < deadline)
    throw new Error('BT pause still pending')
  }

  async assertPaused(gid: string, hash: string) {
    const row = await this.state(gid, hash)
    if (row.status !== 'paused' || row.scheduling?.pool === 'check')
      throw new Error('BT engine still owns its writer')
  }

  async bind(
    gid: string,
    hash: string,
    binding: BtStorageBinding,
    preflight: boolean
  ) {
    await this.assertPaused(gid, hash)
    await this.rpc.bindStorage(gid, binding, preflight)
    const row = await this.state(gid, hash)
    const root = preflight ? binding.source : binding.target
    const dir = binding.multiFile ? root : path.dirname(root)
    if (
      row.status !== 'paused' ||
      !row.dir ||
      path.normalize(row.dir) !== path.normalize(dir)
    )
      throw new Error('BT storage directory not confirmed')
    if (!binding.multiFile) {
      const files = await this.rpc.getFiles(gid)
      if (
        files.length !== 1 ||
        path.normalize(files[0].path) !== path.normalize(root)
      )
        throw new Error('BT storage filename not confirmed')
    }
  }

  async recheck(
    gid: string,
    hash: string,
    onProgress: (checked: number, total: number) => void
  ) {
    await this.assertPaused(gid, hash)
    if ((await this.rpc.forceRecheck(gid)) !== gid)
      throw new Error('BT recheck rejected')
    // A check can finish before the first progress poll. Only the receipt
    // written after the bitmap transaction is authoritative, even then.
    let wait = 100
    for (;;) {
      const options = await this.rpc.getOption(gid)
      const result = options['recheck-status']
      if (result === 'in_progress') {
        const { scheduling } = await this.state(gid, hash)
        if (scheduling?.pool === 'check')
          onProgress(scheduling.checkedPieces ?? 0, scheduling.totalPieces ?? 0)
        await delay(wait)
        wait = Math.min(1000, wait * 2)
        continue
      }
      if (result !== 'complete' && result !== 'incomplete')
        throw new Error('No committed BT recheck proof')
      await this.assertPaused(gid, hash)
      const totalPieces = count.parse(options['recheck-total'])
      const validPieces = count.parse(options['recheck-verified'])
      if (
        validPieces > totalPieces ||
        (result === 'complete' && validPieces !== totalPieces)
      )
        throw new Error('Inconsistent BT recheck proof')
      onProgress(totalPieces, totalPieces)
      return {
        complete: result === 'complete',
        checkedPieces: totalPieces,
        totalPieces,
        validPieces,
        missingFiles: [],
        invalidFiles: [],
      }
    }
  }
}
