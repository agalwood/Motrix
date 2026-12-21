import type Database from 'better-sqlite3'

export const SUBTITLE_FILE_TABLE = {
  name: 'media_subtitle_files',
  sql: `CREATE TABLE media_subtitle_files (
    task_id TEXT NOT NULL REFERENCES tasks(motrix_id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    file_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY(task_id, path)
  )`,
}
export const v11 = {
  version: 11,
  up(db: Database.Database) {
    db.exec(SUBTITLE_FILE_TABLE.sql)
  },
}
