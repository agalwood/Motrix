import path from 'node:path'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import { getLogger } from '@core/logger'
import type { MotrixDatabase } from '@core/session/motrix-database'
import {
  getBtDirectStorageLayout,
  getBtPayloadPath,
  getBtStorageLayout,
} from '@core/task/bt-storage-layout'
import { toFinalPath } from '@core/task/paths'
import type { TaskManager } from '@core/task/task-manager'
import { relativizeTorrentPath } from '@shared/lib/path-ext'
import type { DownloadTask, TaskFile } from '@shared/types/task'
import { TaskKind, TaskStatus, TaskType } from '@shared/types/task'
import { canEditBtTransferPolicy } from '@shared/types/task-actions'
import type { MediaMetaStore } from './media-meta-store'
import { getMediaMetaPath } from './media-task-files'

const log = getLogger('TaskFilesProvider')
const ACTIVE_STATES = new Set<TaskStatus>([
  TaskStatus.Downloading,
  TaskStatus.Seeding,
  TaskStatus.FetchingMetadata,
])

interface Deps {
  mediaMetaStore?: Pick<MediaMetaStore, 'read'>
  db: Pick<MotrixDatabase, 'getTaskFiles'>
  taskManager: Pick<TaskManager, 'getById'>
  reconcileTaskFiles?: (
    task: DownloadTask,
    files: readonly TaskFile[]
  ) => Promise<DownloadTask>
  engine: Pick<EngineAdapter, 'getTaskFiles'>
}

function relativize(absolutePath: string, task: DownloadTask): string {
  const layout = getBtStorageLayout(task)
  const payloadPath = getBtPayloadPath(task)
  if (
    layout &&
    !layout.multiFile &&
    payloadPath &&
    path.normalize(absolutePath) === path.normalize(payloadPath)
  ) {
    return layout.torrentRootName
  }
  return relativizeTorrentPath(
    absolutePath,
    payloadPath,
    task.diskPath,
    task.finalPath,
    task.saveDir
  )
}

function toDisplayPath(physicalPath: string, task: DownloadTask): string {
  const relativePath = relativize(physicalPath, task)
  if (
    task.kind === TaskKind.Direct &&
    (task.type === TaskType.Http || task.type === TaskType.Ftp)
  ) {
    if (task.finalName) return task.finalName
    return toFinalPath(relativePath)
  }
  return relativePath
}

export function createGetTaskFilesHandler(deps: Deps) {
  return async function getTaskFiles(taskId: string): Promise<TaskFile[]> {
    const task = deps.taskManager.getById(taskId)
    const metaPath = task ? getMediaMetaPath(task) : undefined
    const mediaFiles = metaPath
      ? await deps.mediaMetaStore?.read(metaPath)
      : null
    if (mediaFiles) return mediaFiles
    const base: TaskFile[] = deps.db.getTaskFiles(taskId).map((row) => ({
      index: row.fileIndex,
      path: task ? toDisplayPath(row.path, task) : row.path,
      size: row.size,
      selected: row.selected,
      completedBytes: 0,
    }))
    if (!task) return base

    const needsStructure =
      base.length === 0 || base.some((file) => file.path.length === 0)

    if (task.status === TaskStatus.Completed && !needsStructure) {
      for (const file of base) file.completedBytes = file.size
      return base
    }
    const directBt =
      task.kind === TaskKind.Bt && getBtDirectStorageLayout(task) !== null
    if (
      !ACTIVE_STATES.has(task.status) &&
      !needsStructure &&
      !directBt &&
      !canEditBtTransferPolicy(task)
    )
      return base
    if (!task.engineTaskId) return base

    try {
      const live = await deps.engine.getTaskFiles(task.engineTaskId)
      if ((needsStructure || directBt) && live.length > 0) {
        const current =
          directBt && deps.reconcileTaskFiles
            ? await deps.reconcileTaskFiles(task, live)
            : task
        return live.map((file) => ({
          index: file.index,
          path: toDisplayPath(file.path, current),
          size: file.size,
          selected: file.selected,
          completedBytes: file.completedBytes,
          ...(file.priority === undefined ? {} : { priority: file.priority }),
          ...(file.padding ? { padding: true } : {}),
        }))
      }
      const byIndex = new Map(live.map((file) => [file.index, file]))
      for (const file of base) {
        const current = byIndex.get(file.index)
        if (!current) continue
        file.completedBytes = current.completedBytes
        if (current.padding) file.padding = true
        if (current.priority !== undefined) {
          file.priority = current.priority
          file.selected = current.selected
        }
      }
    } catch (error) {
      log.warn(
        { err: error, taskId },
        'engine.getTaskFiles failed; degrading to 0'
      )
    }
    if (task.status === TaskStatus.Completed) {
      for (const file of base) file.completedBytes = file.size
    }
    return base
  }
}
