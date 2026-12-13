import { readFile } from 'node:fs/promises'
import type Database from 'better-sqlite3'
import writeFileAtomic from 'write-file-atomic'

export const BASE_RPC_STARTUP_MS = 30_000
const MAX_RPC_STARTUP_MS = 300_000
// A conservative allowance for a metadata lookup on mounted storage. The
// budget only limits failed handshakes, never delays a successful one.
const PER_ENTRY_MS = 20
const MAX_ENTRIES = (MAX_RPC_STARTUP_MS - BASE_RPC_STARTUP_MS) / PER_ENTRY_MS

export function startupTimeoutMs(entries: number, previousMs: number): number {
  return Math.min(
    MAX_RPC_STARTUP_MS,
    Math.max(BASE_RPC_STARTUP_MS + entries * PER_ENTRY_MS, previousMs * 3)
  )
}

// Reuse the pre-spawn session read. Older forks probe each of these paths
// before binding RPC. Completed history by itself requires no filesystem IO.
export function startupEntries(
  db: Database.Database,
  schemaVersion: number,
  taskCount: number
): number {
  if (schemaVersion < 3 || taskCount >= MAX_ENTRIES) return taskCount
  try {
    const count = db
      .prepare(`
      SELECT count(*) FROM (
        SELECT 1 FROM task_progress p
        WHERE out_path IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM task t WHERE t.gid = p.gid)
        LIMIT ?
      )`)
      .pluck()
      .get(MAX_ENTRIES - taskCount)
    return taskCount + Number(count)
  } catch {
    // An optional estimate must never block recovery on a custom schema.
    return taskCount
  }
}

// A single non-sensitive duration per profile. Missing or unwritable caches
// do not affect startup. Avoid rewriting the file on ordinary fast boots.
export async function readStartupDuration(file: string): Promise<number> {
  try {
    const ms = Number(await readFile(file, 'utf8'))
    if (Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_RPC_STARTUP_MS)
      return ms
  } catch {
    // No timing sample yet.
  }
  return 0
}

export async function saveStartupDuration(
  file: string,
  previous: number,
  ms: number
): Promise<void> {
  if (Math.max(previous, ms) * 3 <= BASE_RPC_STARTUP_MS) return
  await writeFileAtomic(file, String(ms), { mode: 0o600 }).catch(() => {})
}
