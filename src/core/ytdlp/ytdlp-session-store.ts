import { randomUUID } from 'node:crypto'
import type { MediaCatalog } from '@shared/schemas/media-selection'
import type { Choice } from './ytdlp-choices'

export interface StoredSearch {
  title: string
  url?: string
  durationSec?: number
  mp4: Choice[]
  webm: Choice[]
  audio?: Choice[]
  subtitles?: MediaCatalog['subtitles']
}

const MAX_SEARCHES = 5
const searches = new Map<string, StoredSearch>()

export function saveYtdlpSearch(search: StoredSearch): string {
  const id = randomUUID()
  searches.set(id, search)
  while (searches.size > MAX_SEARCHES) {
    const oldest = searches.keys().next().value
    if (oldest === undefined) break
    searches.delete(oldest)
  }
  return id
}

export function getYtdlpSearch(id: string): StoredSearch | undefined {
  return searches.get(id)
}
