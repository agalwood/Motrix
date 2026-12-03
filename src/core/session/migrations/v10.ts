import type Database from 'better-sqlite3'

export const MEDIA_SELECTION_TABLE = {
  name: 'media_selections',
  sql: `CREATE TABLE media_selections (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(motrix_id) ON DELETE CASCADE,
     selection_json TEXT NOT NULL
   )`,
}

/** Keep private choices off the public task graph. Parent deletion cascades. */
export const v10 = {
  version: 10,
  up(db: Database.Database) {
    db.exec(MEDIA_SELECTION_TABLE.sql)
  },
}
