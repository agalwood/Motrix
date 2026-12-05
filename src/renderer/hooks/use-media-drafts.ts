import { mediaPreview } from '@renderer/lib/media-selection'
import { analyzeDownloadInput } from '@shared/lib/download-source-input'
import { classifyMediaUrl } from '@shared/lib/media-url'
import { Events } from '@shared/protocol/events'
import {
  type MediaCatalog,
  type MediaChoice,
  mediaCatalogSchema,
} from '@shared/schemas/media-selection'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { useTransportMirror } from './use-transport-mirror'

export const defaultMediaChoice: MediaChoice = { height: null, subtitles: [] }
const noPluginUrls: ReadonlySet<string> = new Set()

export function usePluginMediaSupport(
  text: string,
  proxy: string,
  active: boolean
) {
  const urls = useMemo(
    () =>
      Array.from(
        new Set(
          analyzeDownloadInput(text)
            .filter(
              (line) =>
                line.valid &&
                /^https?:\/\//i.test(line.url) &&
                classifyMediaUrl(line.url) !== 'direct-file'
            )
            .map((line) => line.url)
        )
      ),
    [text]
  )
  const key = JSON.stringify([urls, proxy])
  const refreshKey = JSON.stringify([key, active])
  const [snapshot, setSnapshot] = useState({ key: '', urls: noPluginUrls })
  const { refresh } = useTransportMirror({
    events: [
      Events.PluginStatusChanged,
      Events.PluginSecurityChanged,
      Events.PluginGrantsChanged,
    ],
    load: async (stale) => {
      if (!active) return
      const result = urls.length
        ? await mediaPreview({
            action: 'supports',
            urls,
            proxy: proxy || undefined,
          })
        : []
      if (stale()) return
      const supported = new Set<string>(
        Array.isArray(result)
          ? result.filter(
              (url): url is string =>
                typeof url === 'string' && urls.includes(url)
            )
          : []
      )
      setSnapshot((previous) =>
        previous.key === key &&
        previous.urls.size === supported.size &&
        Array.from(supported).every((url) => previous.urls.has(url))
          ? previous
          : { key, urls: supported }
      )
    },
  })
  const previousKey = useRef(refreshKey)
  useEffect(() => {
    if (previousKey.current === refreshKey) return
    previousKey.current = refreshKey
    void refresh()
  }, [refreshKey, refresh])
  return snapshot.key === key ? snapshot.urls : noPluginUrls
}

export function videoDraftRows(
  text: string,
  explicit: string[] | undefined,
  proxy: string,
  pluginUrls: ReadonlySet<string> = noPluginUrls
) {
  const seen = new Map<string, number>()
  return analyzeDownloadInput(text).flatMap((line) => {
    const url = line.url,
      kind = classifyMediaUrl(url)
    if (
      !line.valid ||
      (kind !== 'video-page' &&
        !pluginUrls.has(url) &&
        !(
          kind === 'unknown' &&
          explicit?.includes(url) &&
          /^https?:\/\//i.test(url)
        ))
    )
      return []
    const count = seen.get(url) ?? 0
    seen.set(url, count + 1)
    return [
      {
        url,
        key: JSON.stringify([url, count, proxy]),
        line: line.line,
        explicit: kind === 'unknown',
      },
    ]
  })
}
interface Draft {
  id: string
  status: 'loading' | 'ready' | 'failed'
  catalog?: MediaCatalog
  coverState?: 'loading' | 'settled'
  choice: MediaChoice
}
export function useMediaDrafts(
  rows: ReturnType<typeof videoDraftRows>,
  proxy: string,
  enabled: boolean | ((url: string) => boolean),
  active: boolean,
  canInspect?: (url: string) => boolean
) {
  const map = useRef(new Map<string, Draft>()).current
  const [snapshot, setSnapshot] = useState(() => new Map(map))
  const update = useCallback(() => setSnapshot(new Map(map)), [map])
  const [selection, select] = useState('')
  const current =
    rows.find((row) => row.key === selection) ??
    rows.find(
      (row) =>
        (typeof enabled === 'boolean' ? enabled : enabled(row.url)) &&
        (canInspect?.(row.url) ?? true)
    ) ??
    rows[0]
  useEffect(() => {
    const ready = (url: string) =>
      typeof enabled === 'boolean' ? enabled : enabled(url)
    const keep = new Set(
      rows.filter((row) => ready(row.url)).map((row) => row.key)
    )
    const inspectable = new Set(
      rows
        .filter((row) => ready(row.url) && (canInspect?.(row.url) ?? true))
        .map((row) => row.key)
    )
    let removed = false
    for (const [key, draft] of map) {
      if (
        keep.has(key) &&
        ((active && inspectable.has(key)) || draft.status === 'ready')
      )
        continue
      map.delete(key)
      removed = true
      void mediaPreview({ action: 'cancel', id: draft.id }).catch(() => {})
    }
    if (removed) update()
    if (!active || !current || inspectable.size === 0) return
    const start = () => {
      const previousSize = map.size
      let slots =
        2 -
        Array.from(map.values()).filter((d) => d.status === 'loading').length
      for (const row of [current, ...rows]) {
        if (slots <= 0) break
        if (!inspectable.has(row.key) || map.has(row.key)) continue
        slots--
        const draft: Draft = {
          id: uuidv7(),
          status: 'loading',
          choice: defaultMediaChoice,
        }
        map.set(row.key, draft)
        void mediaPreview({
          action: 'inspect',
          id: draft.id,
          url: row.url,
          explicit: row.explicit,
          proxy: proxy || undefined,
        })
          .then((result) => {
            if (map.get(row.key) !== draft) return
            draft.catalog = mediaCatalogSchema.parse(result)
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
      inspectable.has(current.key) &&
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
            draft.catalog = { ...draft.catalog, cover }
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
  }, [rows, map, current, proxy, enabled, active, canInspect, snapshot, update])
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
