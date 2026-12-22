import { lstat, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import { verifiedTorrentRecord } from '@core/torrent/verified-torrent-artifact'
import { manifestToEngineTorrent } from '@shared/lib/torrent-manifest'
import type { DownloadTask } from '@shared/types/task'
import { z } from 'zod'
import { verifyBtFiles } from './bt-file-verifier'
import {
  getBtDirectStorageLayout,
  type ParsedBtFileLayout,
  parseBtFileLayout,
} from './bt-storage-layout'
import { pickPrimaryInstance } from './task-instance'
import type { TorrentMetaStore } from './torrent-meta-store'

function pathKey(value: string): string {
  // Lexical comparisons preserve the ownership boundary even if a
  // different path happens to be a link to the expected file. They also
  // avoid a synchronous realpath syscall per member of a large torrent.
  const normalized = path.normalize(value)
  return process.platform === 'darwin'
    ? normalized.normalize('NFC')
    : normalized
}

const bindingSchema = z
  .object({
    source: z.string().min(1),
    target: z.string().min(1),
    multiFile: z.boolean(),
    gid: z.string().min(1),
  })
  .strict()

export function hasPendingStorage(task: DownloadTask): boolean {
  return task.instances.some(
    (i) => i.payload.pendingStorageBinding !== undefined
  )
}

export async function storageLayout(task: DownloadTask, metadata: Uint8Array) {
  const record = await verifiedTorrentRecord(task, metadata)
  const filePaths = getBtDirectStorageLayout(task)?.filePaths
  const layout = await parseBtFileLayout(
    metadata,
    undefined,
    record && manifestToEngineTorrent(record.manifest),
    filePaths
  )
  return {
    filePaths,
    layout,
    verificationReady: !record || record.manifest.verificationReady,
  }
}

/** Verify every wire index, including skipped real files. A matching info hash
 * does not prove this GID owns the same mapped root or renamed members. */
export async function confirmStorageMapping(
  adapter: EngineAdapter,
  gid: string,
  root: string,
  layout: ParsedBtFileLayout
) {
  validateMapping(await adapter.getTaskFiles(gid), root, layout)
}

function validateMapping(
  files: Awaited<ReturnType<EngineAdapter['getTaskFiles']>>,
  root: string,
  layout: ParsedBtFileLayout
) {
  const seen = new Set<number>()
  for (const file of files) {
    const member = layout.files[file.index]
    if (
      !member ||
      Boolean(file.padding) !== Boolean(member.padding) ||
      seen.has(file.index)
    )
      throw new Error('Invalid BT engine file index')
    seen.add(file.index)
    const target = member.pathInsideRoot
      ? path.join(root, member.pathInsideRoot)
      : root
    if (
      !file.padding &&
      (!path.isAbsolute(file.path) || pathKey(file.path) !== pathKey(target))
    )
      throw new Error('BT engine output mapping changed')
  }
  if (seen.size !== layout.files.length)
    throw new Error('Incomplete BT engine mapping')
}

/** Never let native hashing follow a link, or relocate unrelated files
 * merely because they happen to share the torrent directory. */
export async function checkStorageTree(
  root: string,
  layout: ParsedBtFileLayout,
  moving: boolean,
  signal: AbortSignal
) {
  const stat = await lstat(root).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (!stat) return
  if (layout.multiFile ? !stat.isDirectory() : !stat.isFile())
    throw new Error('Unexpected BT payload type')
  if (!layout.multiFile) return
  const paths = new Map<string, 'file' | 'directory'>()
  for (const file of layout.files) {
    if (file.padding) continue
    if (!file.pathInsideRoot) throw new Error('Missing BT member path')
    const member = path.join(root, file.pathInsideRoot)
    paths.set(pathKey(member), 'file')
    let directory = path.dirname(member)
    while (directory !== root && !paths.has(pathKey(directory))) {
      paths.set(pathKey(directory), 'directory')
      directory = path.dirname(directory)
    }
  }
  const pending = [root]
  while (pending.length) {
    signal.throwIfAborted()
    const directory = pending.pop()
    if (!directory) break
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const member = path.join(directory, entry.name)
      const kind = paths.get(pathKey(member))
      if (!kind) {
        if (moving) throw new Error('Unowned BT directory member')
        continue
      }
      if (kind === 'directory' ? !entry.isDirectory() : !entry.isFile())
        throw new Error('Unsafe BT directory member')
      if (entry.isDirectory()) pending.push(member)
    }
  }
}

/** Called only after the host has durably published the target. A lost
 * reply keeps the marker in the task transaction for the next startup. */
export async function finishStorageBinding(
  task: DownloadTask,
  adapter: EngineAdapter,
  store: Pick<TorrentMetaStore, 'read'>,
  knownLayout?: ParsedBtFileLayout
) {
  const primary = pickPrimaryInstance(task.instances)
  const pending = bindingSchema.parse(primary?.payload.pendingStorageBinding)
  const { gid, source, target, multiFile } = pending
  if (
    !primary ||
    primary.gid !== gid ||
    task.engineTaskId !== gid ||
    !task.infoHash ||
    !task.torrentMetaPath ||
    !adapter.btStorage ||
    !path.isAbsolute(source) ||
    !path.isAbsolute(target) ||
    target !== task.finalPath ||
    target !== primary.diskPath ||
    getBtDirectStorageLayout(task)?.multiFile !== multiFile ||
    pathKey(await realpath(target)) !== pathKey(target)
  )
    throw new Error('Invalid pending BT storage owner')
  let layout = knownLayout
  if (!layout) {
    // The host may have been offline for days after publishing the
    // target. Never trust a previous bitmap for a replaced destination.
    await adapter.btStorage.assertPaused(gid, task.infoHash)
    const metadata = await store.read(task.torrentMetaPath)
    const saved = await storageLayout(task, metadata)
    if (
      !saved.verificationReady ||
      saved.layout.multiFile !== multiFile ||
      saved.layout.infoHash !== task.infoHash.toLowerCase()
    )
      throw new Error('Missing BT recovery proof')
    await checkStorageTree(
      target,
      saved.layout,
      false,
      new AbortController().signal
    )
    const verification = await verifyBtFiles({
      metadata,
      filePaths: saved.filePaths,
      payloadPath: target,
    })
    if (!verification.complete) throw new Error('Published BT payload changed')
    layout = saved.layout
  }
  if (
    layout.multiFile !== multiFile ||
    layout.infoHash !== task.infoHash.toLowerCase() ||
    pathKey(await realpath(target)) !== pathKey(target)
  )
    throw new Error('Pending BT storage identity changed')
  if (!knownLayout) {
    const current = await adapter.getTaskFiles(gid)
    const first = current.find((file) => !file.padding)
    if (!first) throw new Error('Missing BT engine file mapping')
    const relative = layout.files[first.index]?.pathInsideRoot
    const output = relative ? path.join(target, relative) : target
    const root = pathKey(first.path) === pathKey(output) ? target : source
    validateMapping(current, root, layout)
  }
  await adapter.btStorage.bind(
    gid,
    layout.infoHash,
    { source, target, multiFile },
    false
  )
  await confirmStorageMapping(adapter, gid, target, layout)
  delete primary.payload.pendingStorageBinding
}
