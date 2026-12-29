import {
  inspectMediaPreview,
  mediaPreview,
} from '@renderer/lib/media-selection'
import { analyzeDownloadInput } from '@shared/lib/download-source-input'
import { mediaLinkIntent } from '@shared/lib/media-url'
import {
  type MediaCatalog,
  type MediaChoice,
  type MediaInspectionFailure,
  mediaCatalogSchema,
} from '@shared/schemas/media-selection'
import { useCallback, useEffect, useRef, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'

export const defaultMediaChoice: MediaChoice = { height: null, subtitles: [] }

export function videoDraftRows(
  text: string,
  overrides: Record<string, boolean> | undefined,
  proxy: string,
  autoDetect: boolean
) {
  const seen = new Map<string, number>()
  return analyzeDownloadInput(text).flatMap((line) => {
    const url = line.url
    if (!line.valid) return []
    const intent = mediaLinkIntent(url, autoDetect, overrides?.[url])
    if (!intent || intent === 'off') return []
    const count = seen.get(url) ?? 0
    seen.set(url, count + 1)
    return [
      {
        url,
        key: JSON.stringify([url, count, proxy]),
        line: line.line,
        explicit: intent === 'manual',
      },
    ]
  })
}
interface Draft {
  id: string
  status: 'loading' | 'ready' | 'failed'
  catalog?: MediaCatalog
  failure?: MediaInspectionFailure
  coverState?: 'loading' | 'settled'
  choice: MediaChoice
}
export function useMediaDrafts(
  rows: ReturnType<typeof videoDraftRows>,
  proxy: string,
  enabled: boolean,
  active: boolean
) {
  const map = useRef(new Map<string, Draft>()).current
  const [snapshot, setSnapshot] = useState(() => new Map(map))
  const update = useCallback(() => setSnapshot(new Map(map)), [map])
  const [selection, select] = useState('')
  const current = rows.find((row) => row.key === selection) ?? rows[0]
  useEffect(() => {
    const keep = new Set(rows.map((row) => row.key))
    let removed = false
    for (const [key, draft] of map) {
      if (keep.has(key) && enabled && (active || draft.status === 'ready'))
        continue
      map.delete(key)
      removed = true
      void mediaPreview({ action: 'cancel', id: draft.id }).catch(() => {})
    }
    if (removed) update()
    if (!enabled || !active || !current) return
    const start = () => {
      const previousSize = map.size
      let slots =
        2 -
        Array.from(map.values()).filter((d) => d.status === 'loading').length
      for (const row of [current, ...rows]) {
        if (slots <= 0) break
        if (map.has(row.key)) continue
        slots--
        const draft: Draft = {
          id: uuidv7(),
          status: 'loading',
          choice: defaultMediaChoice,
        }
        map.set(row.key, draft)
        void inspectMediaPreview({
          id: draft.id,
          url: row.url,
          explicit: row.explicit,
          proxy: proxy || undefined,
        })
          .then((result) => {
            if (map.get(row.key) !== draft) return
            if ('failure' in result) {
              draft.status = 'failed'
              draft.failure = result.failure
              return
            }
            draft.catalog = result.catalog
            draft.status = 'ready'
          })
          .catch(() => {
            draft.status = 'failed'
          })
          .finally(() => {
            if (map.get(row.key) === draft) update()
          })
      }
      if (map.size !== previousSize) update()
    }
    const timer = setTimeout(start, 500)
    const draft = snapshot.get(current.key)
    if (
      draft &&
      map.get(current.key) === draft &&
      draft.catalog &&
      !draft.coverState
    ) {
      draft.coverState = 'loading'
      void mediaPreview({ action: 'cover', id: draft.id })
        .then((cover) => {
          if (
            map.get(current.key) === draft &&
            draft.catalog &&
            typeof cover === 'string'
          )
            draft.catalog = {
              ...draft.catalog,
              cover: mediaCatalogSchema.shape.cover.safeParse(cover).data,
            }
        })
        .catch(() => {})
        .finally(() => {
          if (map.get(current.key) === draft) {
            draft.coverState = 'settled'
            update()
          }
        })
    }
    return () => clearTimeout(timer)
  }, [rows, map, current, proxy, enabled, active, snapshot, update])
  useEffect(() => {
    const clear = () => {
      for (const draft of map.values())
        void mediaPreview({ action: 'cancel', id: draft.id }).catch(() => {})
      map.clear()
    }
    window.addEventListener('pagehide', clear)
    return () => {
      window.removeEventListener('pagehide', clear)
      clear()
    }
  }, [map])
  const retry = () => {
    if (!current) return
    const draft = map.get(current.key)
    if (draft)
      void mediaPreview({ action: 'cancel', id: draft.id }).catch(() => {})
    map.delete(current.key)
    update()
  }
  return {
    rows,
    current,
    draft: current ? snapshot.get(current.key) : undefined,
    select,
    retry,
    get: (key: string) => snapshot.get(key),
    edit: (choice: MediaChoice) => {
      const draft = current && map.get(current.key)
      if (draft) {
        draft.choice = choice
        update()
      }
    },
  }
}
