import { TaskType } from '@shared/types/task'
import { isTempPath } from './paths'

export function isPartialDirectDownload(
  diskPath: string,
  taskType: TaskType
): boolean {
  return (
    (taskType === TaskType.Http || taskType === TaskType.Ftp) &&
    isTempPath(diskPath)
  )
}

export interface FsRemover {
  removePathRecursive(absPath: string): Promise<void>
}

export interface FileCleanupService {
  cleanup(diskPath: string): Promise<void>
}

export class FileCleanupServiceImpl implements FileCleanupService {
  constructor(private readonly fs: FsRemover) {}

  /** Checkpoints belong to the engine. A sibling file does not belong to this task. */
  cleanup(diskPath: string): Promise<void> {
    return this.fs.removePathRecursive(diskPath)
  }
}
