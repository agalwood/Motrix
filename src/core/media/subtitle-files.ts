import { createHash } from 'node:crypto'
import { link, lstat, open, readFile } from 'node:fs/promises'
import { readArtifactIdentity } from '@core/plugin/finalize/artifact-identity'
import type Database from 'better-sqlite3'

export interface SubtitleFile {
  path: string
  fileId: string
  size: number
  sha256: string
}

export function listSubtitleFiles(
  db: Database.Database,
  taskId: string
): SubtitleFile[] {
  return db
    .prepare(
      'SELECT path, file_id AS fileId, size, sha256 FROM media_subtitle_files WHERE task_id=?'
    )
    .all(taskId) as SubtitleFile[]
}

export async function matchesSubtitleFile(
  file: SubtitleFile,
  selected = file.path
): Promise<boolean> {
  const st = await lstat(selected, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    }
  )
  if (
    !st?.isFile() ||
    `${st.dev}:${st.ino}` !== file.fileId ||
    st.size !== BigInt(file.size)
  )
    return false
  const actual = await readArtifactIdentity(selected)
  return (
    actual.kind === 'file' &&
    actual.platformFileId === file.fileId &&
    actual.sha256 === file.sha256
  )
}

export type PublishSubtitle = (
  source: string,
  target: string,
  bytes: Buffer
) => Promise<void>

/** Called under the same task mutation lock as removal. Claim the staged inode
 * before publishing it, so a crash after link() leaves a recoverable owner. */
export async function publishSubtitleFile(
  db: Database.Database,
  taskId: string,
  source: string,
  target: string,
  bytes: Buffer
) {
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (existing) {
    if (
      existing.isFile() &&
      existing.size === bytes.length &&
      (await readFile(target)).equals(bytes)
    )
      return
    throw new Error('Subtitle destination already exists')
  }
  const hash = createHash('sha256').update(bytes).digest('hex')
  const claim = (st: { dev: bigint; ino: bigint }) =>
    db
      .prepare(
        'INSERT INTO media_subtitle_files(task_id,path,file_id,size,sha256) VALUES(?,?,?,?,?) ON CONFLICT(task_id,path) DO UPDATE SET file_id=excluded.file_id,size=excluded.size,sha256=excluded.sha256'
      )
      .run(taskId, target, `${st.dev}:${st.ino}`, bytes.length, hash)
  claim(await lstat(source, { bigint: true }))
  try {
    await link(source, target)
  } catch (error) {
    if (
      !['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(
        (error as NodeJS.ErrnoException).code ?? ''
      )
    )
      throw error
    const handle = await open(target, 'wx', 0o600)
    try {
      claim(await handle.stat({ bigint: true }))
      await handle.writeFile(bytes)
    } finally {
      await handle.close()
    }
  }
}
