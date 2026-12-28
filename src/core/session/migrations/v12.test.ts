import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { migrate, SchemaVersionTooNewError, StaleSchemaError } from '.'
import { v1 } from './v1'
import { v2 } from './v2'
import { v3 } from './v3'
import { v4 } from './v4'
import { v5 } from './v5'
import { v6 } from './v6'
import { v7 } from './v7'
import { v8 } from './v8'
import { v9 } from './v9'
import { v10 } from './v10'
import { v11 } from './v11'

function createV11() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`)
  for (const migration of [v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11]) {
    migration.up(db)
    db.prepare('INSERT INTO schema_version VALUES (?, 1)').run(
      migration.version
    )
  }
  db.exec(`
    INSERT INTO tasks(motrix_id,name,task_type,created_at,updated_at) VALUES ('t','movie','http',1,1);
    INSERT INTO media_selections VALUES ('s','t','{}');
    INSERT INTO media_subtitle_files VALUES ('t','movie.vtt','file',64,'sha');
    INSERT INTO legacy_import_ledger VALUES ('source','item','digest','t','imported');
    INSERT INTO task_occurrences(occurrence_id,type,task_id,payload,created_at)
      VALUES ('o','terminal','t','{}',1);
  `)
  return db
}

function schema(db: Database.Database) {
  return db
    .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
    .all()
}

function versions(db: Database.Database) {
  return db.prepare('SELECT * FROM schema_version ORDER BY version').all()
}

describe('v12 media replay and recovery indexes', () => {
  it('creates the replay table and indexes in a single upgrade from v11', () => {
    const db = createV11()
    migrate(db)
    expect(versions(db).at(-1)).toMatchObject({ version: 12 })
    db.exec("INSERT INTO media_replays VALUES ('t','encrypted')")
    const fresh = new Database(':memory:')
    migrate(fresh)
    expect(schema(db)).toEqual(schema(fresh))
    fresh.close()
    db.close()
  })

  it('reopens v12 without writes and keeps media records until task deletion', () => {
    const db = createV11()
    migrate(db)
    db.exec("INSERT INTO media_replays VALUES ('t','encrypted')")
    const history = versions(db)
    db.pragma('query_only = ON')
    migrate(db)
    db.pragma('query_only = OFF')
    expect(versions(db)).toEqual(history)
    expect(
      db.prepare('SELECT replay_json FROM media_replays').pluck().get()
    ).toBe('encrypted')
    expect(
      db
        .prepare(
          'SELECT occurrence_id FROM task_occurrences WHERE dispatched_at IS NULL'
        )
        .pluck()
        .get()
    ).toBe('o')
    db.exec("DELETE FROM tasks WHERE motrix_id='t'")
    for (const table of [
      'media_selections',
      'media_replays',
      'media_subtitle_files',
    ])
      expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
    expect(
      db.prepare('SELECT state FROM legacy_import_ledger').pluck().get()
    ).toBe('user-deleted')
    expect(db.pragma('foreign_key_check')).toEqual([])
    db.close()
  })

  it('rolls back the entire v11 upgrade on a late index name collision', () => {
    const db = createV11()
    db.exec(
      'CREATE INDEX idx_legacy_import_ledger_task ON legacy_import_ledger(state)'
    )
    const before = schema(db)
    const history = versions(db)
    expect(() => migrate(db)).toThrow(/already exists/)
    expect(schema(db)).toEqual(before)
    expect(versions(db)).toEqual(history)
    db.exec('DROP INDEX idx_legacy_import_ledger_task')
    migrate(db)
    expect(versions(db).at(-1)).toMatchObject({ version: 12 })
    db.close()
  })

  it('rolls back the v11 upgrade if final foreign key validation fails', () => {
    const db = createV11()
    db.pragma('foreign_keys = OFF')
    db.exec("INSERT INTO media_selections VALUES ('orphan','missing','{}')")
    db.pragma('foreign_keys = ON')
    const before = schema(db)
    const history = versions(db)
    expect(() => migrate(db)).toThrow(StaleSchemaError)
    expect(schema(db)).toEqual(before)
    expect(versions(db)).toEqual(history)
    db.exec("DELETE FROM media_selections WHERE id='orphan'")
    migrate(db)
    db.close()
  })

  it.each([
    'DROP INDEX idx_task_occurrences_pending',
    'DROP INDEX idx_tasks_recovery_hash',
    'CREATE TRIGGER idx_task_occurrences_task BEFORE DELETE ON task_occurrences BEGIN SELECT 1; END',
    'DROP INDEX idx_media_selections_task; CREATE INDEX idx_media_selections_task ON media_selections(id)',
    'DROP TABLE media_replays',
    'CREATE TRIGGER extra AFTER DELETE ON MEDIA_REPLAYS BEGIN DELETE FROM media_replays; END',
    'CREATE UNIQUE INDEX unexpected ON media_replays(replay_json)',
    'DROP TABLE legacy_import_ledger',
    'DROP TABLE task_occurrences',
    'DROP TABLE media_selections',
  ])('rejects unexpected schema drift without rewriting it (%s)', (sql) => {
    const db = createV11()
    migrate(db)
    db.exec(sql)
    const before = schema(db)
    expect(() => migrate(db)).toThrow(StaleSchemaError)
    expect(schema(db)).toEqual(before)
    db.close()
  })

  it('leaves databases from a newer build untouched', () => {
    const db = createV11()
    migrate(db)
    db.exec('INSERT INTO schema_version VALUES (13, 43)')
    const before = schema(db)
    const history = versions(db)
    expect(() => migrate(db)).toThrow(SchemaVersionTooNewError)
    expect(schema(db)).toEqual(before)
    expect(versions(db)).toEqual(history)
    db.close()
  })
})
