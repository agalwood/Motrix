import path from 'node:path'
import type { AddTorrentParams } from '@core/engine/engine-adapter'
import type { TaskFileRow } from '@core/session/motrix-database'
import { verifiedTorrentRecord } from '@core/torrent/verified-torrent-artifact'
import { AppError, ErrorCode } from '@shared/errors'
import { parseEngineTorrent } from '@shared/lib/engine-torrent'
import { manifestToEngineTorrent } from '@shared/lib/torrent-manifest'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import { normalizeBtInfoHash } from './bt-duplicate-policy'
import {
  buildBtDirectOutputPaths,
  buildFinalOutputFilePaths,
  buildStagingOutputFilePaths,
  getBtDirectStorageLayout,
  getBtStorageLayout,
  parseBtFileLayout,
  shouldPrioritizeBtPreviewPieces,
  shouldPrioritizeBtPreviewPiecesFromMetadata,
} from './bt-storage-layout'
import { btReplayPolicy } from './bt-transfer-policy'
import { taskWebSeeds } from './task-source-state'

/** The create intent is persisted before the first engine file list exists. */
export function initialBtSelection(indices: readonly number[], count: number) {
  if (!indices.length) return undefined
  const bits = Buffer.alloc(Math.ceil(count / 8))
  let countSelected = 0
  for (const index of indices) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= count)
      throw new AppError(
        ErrorCode.InvalidSelection,
        'Invalid initial torrent selection'
      )
    const mask = 1 << (index % 8)
    if (!(bits[index >> 3] & mask)) countSelected++
    bits[index >> 3] |= mask
  }
  return countSelected === count ? undefined : bits.toString('base64')
}

export function replaySelection(
  task: DownloadTask,
  rows: readonly TaskFileRow[]
) {
  // Rows include the latest user edits. Do not resurrect the original selection
  // if the table is present but the selected set is empty or inconsistent.
  if (rows.length) {
    const selected = rows
      .filter((row) => row.selected)
      .map((row) => row.fileIndex)
    if (
      !selected.length ||
      selected.some((index) => !Number.isSafeInteger(index) || index < 0)
    )
      throw new AppError(
        ErrorCode.InvalidSelection,
        'Invalid saved torrent selection'
      )
    return selected
  }
  if (task.bt?.selectedFiles?.length) return task.bt.selectedFiles
  const saved = task.instances?.[0]?.payload.initialBtSelection
  if (saved === undefined) return task.bt?.selectedFiles
  const bits =
    typeof saved === 'string' ? Buffer.from(saved, 'base64') : Buffer.alloc(0)
  if (
    bits.length !== Math.ceil(task.fileCount / 8) ||
    bits.toString('base64') !== saved
  )
    throw new AppError(
      ErrorCode.InvalidSelection,
      'Invalid initial torrent selection'
    )
  const selected: number[] = []
  for (let index = 0; index < bits.length * 8; index++)
    if (bits[index >> 3] & (1 << (index % 8))) selected.push(index)
  if (!selected.length || selected[selected.length - 1] >= task.fileCount)
    throw new AppError(
      ErrorCode.InvalidSelection,
      'Invalid initial torrent selection'
    )
  return selected
}

/** Validate local inputs before reserving a replacement GID or retiring its owner. */
export async function prepareBtReplay(
  task: DownloadTask,
  metadata: Uint8Array,
  mode: 'restore' | 'retry',
  rows: readonly TaskFileRow[] = []
): Promise<Omit<AddTorrentParams, 'gid'>> {
  const selectedFiles = replaySelection(task, rows)
  const staging = getBtStorageLayout(task)
  const direct = getBtDirectStorageLayout(task)
  const verifiedManifest = await verifiedTorrentRecord(task, metadata)
  const expectedHash = normalizeBtInfoHash(task.infoHash ?? '')
  const parsed = verifiedManifest
    ? manifestToEngineTorrent(verifiedManifest.manifest)
    : staging || direct?.torrentRootName || expectedHash
      ? await parseEngineTorrent(metadata)
      : undefined
  const layout = parsed
    ? await parseBtFileLayout(
        metadata,
        selectedFiles,
        parsed,
        direct?.filePaths
      )
    : null
  if (layout && task.infoHash && expectedHash !== layout.infoHash)
    throw new AppError(
      ErrorCode.TorrentParseFailed,
      'Saved torrent identity changed'
    )
  if (parsed?.files) {
    if (selectedFiles?.length) {
      if (!selectedFiles.some((index) => !parsed.files?.[index]?.padding))
        throw new AppError(
          ErrorCode.InvalidSelection,
          'Only padding files selected'
        )
    } else {
      // An older partial task without a file table cannot safely mean "all".
      const full = parsed.files.reduce(
        (size, file) => size + (file.padding ? 0 : file.length),
        0
      )
      if (
        [task.totalBytes, task.sizeWhenDone].some(
          (bytes) => bytes > 0 && bytes < full
        )
      )
        throw new AppError(
          ErrorCode.InvalidSelection,
          'Missing partial torrent selection'
        )
    }
  }
  const completed = task.status === TaskStatus.Completed
  const final =
    completed || (mode === 'restore' && task.diskPath === task.finalPath)
  const prioritize =
    !completed &&
    (layout
      ? shouldPrioritizeBtPreviewPieces(layout)
      : await shouldPrioritizeBtPreviewPiecesFromMetadata(metadata))
  const output = direct
    ? buildBtDirectOutputPaths(
        task.diskPath,
        direct.torrentRootName ? layout : null,
        task.torrentMetaPath
      )
    : staging && layout
      ? {
          saveDir: final ? path.dirname(task.finalPath) : staging.workspacePath,
          outputFilePaths: final
            ? buildFinalOutputFilePaths(layout, task.finalPath, staging)
            : buildStagingOutputFilePaths(layout, staging),
        }
      : {
          saveDir:
            mode === 'restore'
              ? task.diskPath || task.saveDir || '/'
              : completed
                ? task.finalPath || task.diskPath
                : task.diskPath || task.finalPath,
        }
  return {
    metadata,
    ...output,
    selectedFiles,
    webSeeds: taskWebSeeds(task),
    ...(verifiedManifest ? { verifiedManifest } : {}),
    ...btReplayPolicy(task),
    checkIntegrity: true,
    preserveExistingFiles: true,
    pause: mode === 'restore' && task.status === TaskStatus.Paused,
    isPrivate: layout?.isPrivate === true || task.bt?.isPrivate === true,
    ...(prioritize ? { prioritizePreviewPieces: true } : {}),
  }
}
