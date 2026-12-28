import type Database from 'better-sqlite3'
import { V5_TASK_SCHEMA_OBJECTS } from './v5'

export const MEDIA_REPLAY_TABLE = {
  name: 'media_replays',
  sql: `CREATE TABLE media_replays (
    task_id TEXT PRIMARY KEY REFERENCES tasks(motrix_id) ON DELETE CASCADE,
    replay_json TEXT NOT NULL
  )`,
}

// Older databases can contain mixed-case hashes. Keep the original hash and
// only index the subset that can supply a torrent file during recovery.
const RECOVERY_INDEX = {
  name: 'idx_tasks_recovery_hash',
  sql: `CREATE INDEX idx_tasks_recovery_hash ON tasks(lower(info_hash))
    WHERE torrent_meta_path IS NOT NULL`,
}

export const V12_TASK_SCHEMA_OBJECTS = [
  ...V5_TASK_SCHEMA_OBJECTS,
  RECOVERY_INDEX,
]

export const V12_JOURNAL_INDEXES = [
  {
    name: 'idx_task_occurrences_pending',
    sql: `CREATE INDEX idx_task_occurrences_pending ON task_occurrences(created_at)
      WHERE dispatched_at IS NULL`,
  },
  // Task deletion runs explicit cleanup, an FK cascade and a tombstone trigger.
  {
    name: 'idx_task_occurrences_task',
    sql: 'CREATE INDEX idx_task_occurrences_task ON task_occurrences(task_id)',
  },
  {
    name: 'idx_media_selections_task',
    sql: 'CREATE INDEX idx_media_selections_task ON media_selections(task_id)',
  },
  {
    name: 'idx_legacy_import_ledger_task',
    sql: 'CREATE INDEX idx_legacy_import_ledger_task ON legacy_import_ledger(task_id)',
  },
]

// Keep the original page and the private choice out of public task snapshots.
// Waiting selections have their own lifetime and can be removed on admission.
export const v12 = {
  version: 12,
  up(db: Database.Database) {
    db.exec(MEDIA_REPLAY_TABLE.sql)
    db.exec(RECOVERY_INDEX.sql)
    for (const index of V12_JOURNAL_INDEXES) db.exec(index.sql)
  },
}
