// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import {
  readStartupDuration,
  saveStartupDuration,
  startupEntries,
  startupTimeoutMs,
} from './aria2-startup'

it('counts queued work and orphan file probes without counting history or double counting owned paths', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`
    CREATE TABLE task(gid TEXT PRIMARY KEY);
    CREATE TABLE task_progress(gid TEXT, out_path TEXT);
    CREATE TABLE download_history(gid TEXT);
    INSERT INTO task VALUES ('one'), ('two');
    INSERT INTO task_progress VALUES ('one','owned'), ('missing','orphan'), ('other',NULL);
    INSERT INTO download_history VALUES ('three'), ('four');
    `)
    expect(startupEntries(db, 3, 2)).toBe(3)
    expect(startupEntries(db, 2, 2)).toBe(2)
    db.exec('DROP TABLE task_progress')
    expect(startupEntries(db, 3, 2)).toBe(2)
  } finally {
    db.close()
  }
})

it('bounds workload and historical estimates while preserving the cold-start minimum', () => {
  expect(startupTimeoutMs(0, 0)).toBe(30_000)
  expect(startupTimeoutMs(797, 100)).toBe(45_940)
  expect(startupTimeoutMs(797, 40_000)).toBe(120_000)
  expect(startupTimeoutMs(100_000, 10_000)).toBe(300_000)
  expect(startupTimeoutMs(0, 180_000)).toBe(300_000)
})

it('retains a slow sample across launches and replaces it after a fast boot', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'motrix-startup-'))
  try {
    const file = path.join(dir, 'sample')
    expect(await readStartupDuration(file)).toBe(0)
    await writeFile(file, 'Infinity')
    expect(await readStartupDuration(file)).toBe(0)
    await saveStartupDuration(file, 0, 50_000)
    expect(await readStartupDuration(file)).toBe(50_000)
    await saveStartupDuration(file, 50_000, 250)
    expect(await readStartupDuration(file)).toBe(250)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
