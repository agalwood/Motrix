import { readFile } from 'node:fs/promises'
import writeFileAtomic from 'write-file-atomic'

export const BASE_RPC_STARTUP_MS = 30_000
const MAX_RPC_STARTUP_MS = 300_000
// Cover the daemon's restore and the host's release checks. A larger
// budget never delays a successful startup.
const PER_ENTRY_MS = 20

export function startupTimeoutMs(entries: number, previousMs: number): number {
  return Math.min(
    MAX_RPC_STARTUP_MS,
    Math.max(BASE_RPC_STARTUP_MS + entries * PER_ENTRY_MS, previousMs * 3)
  )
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
