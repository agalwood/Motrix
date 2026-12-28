import type { PendingCreateInput } from '@renderer/components/add-task/pending-create-inputs'
import {
  inspectMediaPreview,
  mediaPreview,
} from '@renderer/lib/media-selection'
import { onOperatorSessionLost } from '@renderer/lib/operator-auth'
import { analyzeDownloadInput } from '@shared/lib/download-source-input'
import { classifyMediaUrl } from '@shared/lib/media-url'
import {
  type MediaCatalog,
  type MediaInspectionFailure,
  type MediaReopen,
  mediaCatalogSchema,
  mediaReopenSchema,
} from '@shared/schemas/media-selection'
import { v7 as uuidv7 } from 'uuid'
import { create } from 'zustand'

interface MediaState {
  input: string
  replay?: MediaReopen
  autoInspect?: boolean
  reselect?: boolean
  previewId?: string
  url?: string
  catalog?: MediaCatalog
  loadingCover: boolean
  kind: 'video' | 'audio'
  selected: string[]
  subtitles: string[]
  submitting: boolean
  error?:
    | Exclude<MediaInspectionFailure, 'unsupportedPage'>
    | 'invalid'
    | 'direct'
    | 'submission'
    | 'directory'
  pending: { current: PendingCreateInput[] }
}

function initial(input = ''): MediaState {
  return {
    input,
    kind: 'video',
    selected: [],
    subtitles: [],
    loadingCover: false,
    submitting: false,
    pending: { current: [] },
  }
}

// Keep a single draft across navigation. Never persist the URL or cover.
export const useMediaPage = create<MediaState>(() => initial())

export function resetMediaPage(input = '') {
  const { previewId } = useMediaPage.getState()
  useMediaPage.setState(initial(input), true)
  if (previewId)
    void mediaPreview({ action: 'cancel', id: previewId }).catch(() => {})
}

onOperatorSessionLost(() => useMediaPage.setState(initial(), true))

// Opening a completed download is a fresh, editable draft. The original URL
// and options never go into navigation history or persistent renderer state.
export async function openMediaReplay(id: string) {
  const previous = useMediaPage.getState()
  if (previous.submitting) return false
  const replay = mediaReopenSchema.parse(
    await mediaPreview({ action: 'reopen', id })
  )
  if (useMediaPage.getState() !== previous) return false
  resetMediaPage(replay.url)
  useMediaPage.setState({ replay, autoInspect: true })
  return true
}

export async function inspectMedia() {
  const state = useMediaPage.getState()
  if (state.submitting || (state.previewId && !state.catalog)) return
  const input = state.input.trim()
  const replay = state.replay?.url === input ? state.replay : undefined
  resetMediaPage(input)
  if (replay) useMediaPage.setState({ replay })
  const lines = analyzeDownloadInput(input)
  const line = lines[0]
  if (
    lines.length !== 1 ||
    !line?.valid ||
    !/^https?:\/\//i.test(line.url) ||
    line.url.length > 16384 ||
    new URL(line.url).username ||
    new URL(line.url).password
  ) {
    useMediaPage.setState({ error: 'invalid' })
    return
  }
  const url = line.url
  if (classifyMediaUrl(url) === 'direct-file') {
    useMediaPage.setState({ url, error: 'direct' })
    return
  }
  const id = uuidv7()
  useMediaPage.setState({ previewId: id, url })
  const current = () => useMediaPage.getState().previewId === id
  try {
    const response = await inspectMediaPreview({
      id,
      url,
      explicit: true,
      ...(replay?.proxy ? { proxy: replay.proxy } : {}),
    })
    if (!current()) return
    if ('failure' in response) {
      if (response.failure === 'unsupportedPage') {
        useMediaPage.setState({ previewId: undefined })
        return 'unsupportedPage' as const
      }
      useMediaPage.setState({
        previewId: undefined,
        error: response.failure,
      })
      return
    }
    const { catalog } = response
    if (!catalog.formats?.length) {
      resetMediaPage(input)
      useMediaPage.setState({ error: 'unsupported' })
      return
    }
    const match =
      replay && catalog.formats.find((f) => f.key === replay.formatKey)
    const subtitles =
      match?.kind === 'video'
        ? (replay?.subtitles.filter((key) =>
            catalog.subtitles.some((s) => s.key === key)
          ) ?? [])
        : []
    useMediaPage.setState({
      catalog,
      selected: match ? [match.key] : [],
      subtitles,
      reselect:
        !!replay && (!match || subtitles.length !== replay.subtitles.length),
      kind:
        match?.kind ??
        (catalog.formats.some((row) => row.kind === 'video')
          ? 'video'
          : 'audio'),
      loadingCover: !catalog.cover,
    })
    if (!catalog.cover) {
      const result = await mediaPreview({ action: 'cover', id }).catch(
        () => null
      )
      if (!current()) return
      const cover = mediaCatalogSchema.shape.cover.safeParse(result).data
      useMediaPage.setState({
        catalog: { ...catalog, cover },
        loadingCover: false,
      })
    }
  } catch {
    if (current()) {
      resetMediaPage(input)
      useMediaPage.setState({ error: 'failed', replay })
    }
  }
}
