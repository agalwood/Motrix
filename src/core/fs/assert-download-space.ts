import { statfs } from 'node:fs/promises'
import path from 'node:path'
import { AppError, ErrorCode } from '@shared/errors'

export async function assertDownloadSpace(
  saveDir: string,
  requiredBytes: number | undefined
): Promise<void> {
  if (
    !requiredBytes ||
    requiredBytes < 0 ||
    !Number.isSafeInteger(requiredBytes)
  )
    return
  let directory = path.resolve(saveDir)
  for (;;) {
    try {
      const { bavail, bsize } = await statfs(directory, { bigint: true })
      if (bavail * bsize < BigInt(requiredBytes)) {
        throw new AppError(
          ErrorCode.TaskInsufficientDiskSpace,
          'task.add.insufficientDiskSpace'
        )
      }
      return
    } catch (error) {
      if (error instanceof AppError) throw error
      // A new folder may not exist yet. Query its volume via the closest
      // existing ancestor. An unreadable volume has unknown free space.
      const parent = path.dirname(directory)
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        parent === directory
      )
        return
      directory = parent
    }
  }
}
