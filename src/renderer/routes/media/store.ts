import type { PendingCreateInput } from '@renderer/components/add-task/pending-create-inputs'
import { mediaPreview } from '@renderer/lib/media-selection'
import { onOperatorSessionLost } from '@renderer/lib/operator-auth'
import { analyzeDownloadInput } from '@shared/lib/download-source-input'
import { classifyMediaUrl } from '@shared/lib/media-url'
import {
  type MediaCatalog,
  type MediaInspectionFailure,
  mediaCatalogSchema,
  mediaInspectionFailureSchema,
} from '@shared/schemas/media-selection'
import { v7 as uuidv7 } from 'uuid'
import { create } from 'zustand'

interface MediaState {
  input: string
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
    | 'unsupported'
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

export async function inspectMedia() {
  const state = useMediaPage.getState()
  if (state.submitting || (state.previewId && !state.catalog)) return
  const input = state.input.trim()
  resetMediaPage(input)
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
    const response = await mediaPreview({
      action: 'inspect',
      id,
      url,
      explicit: true,
      includeFormats: true,
    })
    if (!current()) return
    const failure = mediaInspectionFailureSchema.safeParse(response)
    if (failure.success) {
      if (failure.data.failure === 'unsupportedPage') {
        useMediaPage.setState({ previewId: undefined })
        return 'unsupportedPage' as const
      }
      useMediaPage.setState({
        previewId: undefined,
        error: failure.data.failure,
      })
      return
    }
    const catalog = mediaCatalogSchema.parse(response)
    if (!catalog.formats?.length) {
      resetMediaPage(input)
      useMediaPage.setState({ error: 'unsupported' })
      return
    }
    useMediaPage.setState({
      catalog,
      kind: catalog.formats.some((row) => row.kind === 'video')
        ? 'video'
        : 'audio',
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
      useMediaPage.setState({ error: 'failed' })
    }
  }
}
