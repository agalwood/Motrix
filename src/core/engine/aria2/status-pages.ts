import type { Aria2RawStatus } from './types'

export const STATUS_PAGE_SIZE = 1000

/** Pages can overlap if the queue changes between RPC calls. Preserve
 * engine order and never loop on a server that ignores the offset. */
export async function readStatusPages(
  fetch: (offset: number, count: number) => Promise<Aria2RawStatus[]>,
  initial?: Aria2RawStatus[],
  cancelled?: () => boolean
): Promise<Aria2RawStatus[]> {
  let offset = 0
  let page = initial ?? (await fetch(0, STATUS_PAGE_SIZE))
  if (page.length < STATUS_PAGE_SIZE) return page
  const rows = new Map<string, Aria2RawStatus>()
  for (;;) {
    const size = rows.size
    for (const row of page) if (!rows.has(row.gid)) rows.set(row.gid, row)
    if (page.length < STATUS_PAGE_SIZE || cancelled?.()) break
    if (rows.size === size)
      throw new Error('Engine returned a repeated status page')
    offset += page.length
    page = await fetch(offset, STATUS_PAGE_SIZE)
  }
  return [...rows.values()]
}

export function mergeLiveStatuses(
  active: Aria2RawStatus[],
  waiting: Aria2RawStatus[]
) {
  const activeIds = new Set(active.map((task) => task.gid))
  return [...active, ...waiting.filter((task) => !activeIds.has(task.gid))]
}
