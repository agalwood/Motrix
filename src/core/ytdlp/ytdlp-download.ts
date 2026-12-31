import { stripHopByHopHeaders } from '@core/bridge-receiver/header-replay'
import {
  type AdaptedMux,
  sanitizeFilename,
} from '@core/bridge-receiver/submit-download-adapter'
import { newTaskId } from '@core/lib/ids'
import { admitHttpSource } from '@core/task/source-admission'
import { fetchPlaylistText } from './ytdlp-playlist'
import type { StoredSearch } from './ytdlp-session-store'

export interface YtdlpAudioJob {
  taskId: string
  saveDir: string
  finalName: string
  url: string
  headers: Record<string, string>
  durationSec?: number
}

/** An HLS download for the engine: the text of the playlists yt-dlp found. */
export interface YtdlpHlsJob {
  taskId: string
  saveDir: string
  finalName: string
  video: { url: string; text: string }
  audio?: { url: string; text: string }
  headers: Record<string, string>
  durationSec?: number
}

export interface YtdlpDownloadDeps {
  saveDir: string
  pickName: (saveDir: string, desired: string) => Promise<string>
  dispatch: (adapted: AdaptedMux) => Promise<{ taskId: string }>
  dispatchAudio?: (job: YtdlpAudioJob) => Promise<{ taskId: string }>
  /** HLS rows (other sites): the engine, with many connections. */
  dispatchHls?: (job: YtdlpHlsJob) => Promise<{ taskId: string }>
  /** Fetch the text of a playlist. Default: fetchPlaylistText. */
  fetchPlaylist?: (
    url: string,
    headers: Record<string, string>
  ) => Promise<string>
  /** Motrix's download proxy is on: playlists are not fetched (that request ignores it). */
  proxySet?: boolean
}

export interface YtdlpDownloadOutcome {
  started: number
  failed: number
  firstTaskId: string | null
  firstError: unknown
}

const MAX_TITLE_CHARS = 60
type StoredChoice = StoredSearch['mp4'][number]

/**
 * True when Motrix's engine can download this choice. Other choices need
 * yt-dlp to download by itself, which is not supported here.
 */
export function canEngineDownload(
  choice: StoredChoice,
  proxySet: boolean
): boolean {
  const streams = choice.streams ?? []
  const plainFiles = streams.length > 0 && streams.every((s) => s.url)
  if (choice.row.kind === 'audio') return !choice.direct && plainFiles
  return plainFiles || (!proxySet && Boolean(choice.hls?.video.url))
}

export async function startYtdlpDownloads(
  search: StoredSearch,
  mode: 'mp4' | 'webm',
  rowIds: string[],
  deps: YtdlpDownloadDeps
): Promise<YtdlpDownloadOutcome> {
  const list = mode === 'webm' ? search.webm : search.mp4
  const base = sanitizeFilename(
    [...search.title].slice(0, MAX_TITLE_CHARS).join('')
  ).trim()
  const outcome: YtdlpDownloadOutcome = {
    started: 0,
    failed: 0,
    firstTaskId: null,
    firstError: undefined,
  }
  for (const id of new Set(rowIds)) {
    try {
      if (id.startsWith('a-')) {
        const audioChoice = (search.audio ?? []).find((c) => c.row.id === id)
        const stream = audioChoice?.streams?.[0]
        if (!stream?.url || !deps.dispatchAudio) {
          throw new Error('This row cannot be downloaded.')
        }
        const audioName = await deps.pickName(
          deps.saveDir,
          `${base} [opus].opus`
        )
        const audioJob = await deps.dispatchAudio({
          taskId: newTaskId(),
          saveDir: deps.saveDir,
          finalName: audioName,
          url: admitHttpSource(stream.url),
          headers: stripHopByHopHeaders(stream.http_headers ?? {}),
          ...(search.durationSec !== undefined
            ? { durationSec: search.durationSec }
            : {}),
        })
        outcome.started += 1
        outcome.firstTaskId ??= audioJob.taskId
        continue
      }
      const choice = list.find((c) => c.row.id === id)
      if (!choice) throw new Error('This row cannot be downloaded.')
      const streams = choice.streams ?? []
      const [video, audio] = streams
      const quality = choice.row.height ? ` [${choice.row.height}p]` : ''
      // Other sites keep the container of the stream (mp4, avi, ogv ...).
      const ext = choice.direct?.ext ?? (mode === 'webm' ? 'webm' : 'mp4')
      const finalName = await deps.pickName(
        deps.saveDir,
        `${base}${quality}.${ext}`
      )
      // HLS (other sites): the engine downloads the pieces with many connections
      // and knows the real progress. If it cannot take the playlist (live, an
      // unsupported encryption, a fetch problem), plain files are tried below.
      const hlsRow = choice.hls
      if (hlsRow?.video.url && deps.dispatchHls && !deps.proxySet) {
        try {
          const fetchPlaylist = deps.fetchPlaylist ?? fetchPlaylistText
          const videoHeaders = stripHopByHopHeaders(
            hlsRow.video.http_headers ?? {}
          )
          const audioUrl = hlsRow.audio?.url
          const [videoText, audioText] = await Promise.all([
            fetchPlaylist(hlsRow.video.url, videoHeaders),
            audioUrl
              ? fetchPlaylist(
                  audioUrl,
                  stripHopByHopHeaders(hlsRow.audio?.http_headers ?? {})
                )
              : Promise.resolve(undefined),
          ])
          const hlsJob = await deps.dispatchHls({
            taskId: newTaskId(),
            saveDir: deps.saveDir,
            finalName,
            video: { url: hlsRow.video.url, text: videoText },
            ...(audioUrl && audioText !== undefined
              ? { audio: { url: audioUrl, text: audioText } }
              : {}),
            headers: videoHeaders,
            ...(search.durationSec !== undefined
              ? { durationSec: search.durationSec }
              : {}),
          })
          outcome.started += 1
          outcome.firstTaskId ??= hlsJob.taskId
          continue
        } catch (error) {
          // With plain files too, try those. Otherwise report this error.
          if (streams.length === 0) throw error
        }
      }
      if (streams.length === 1) {
        // One plain file (other sites): the engine downloads it with many connections.
        const only = streams[0]
        if (!only?.url || !deps.dispatchAudio) {
          throw new Error('This row cannot be downloaded.')
        }
        const single = await deps.dispatchAudio({
          taskId: newTaskId(),
          saveDir: deps.saveDir,
          finalName,
          url: admitHttpSource(only.url),
          headers: stripHopByHopHeaders(only.http_headers ?? {}),
          ...(search.durationSec !== undefined
            ? { durationSec: search.durationSec }
            : {}),
        })
        outcome.started += 1
        outcome.firstTaskId ??= single.taskId
        continue
      }
      if (!video?.url || !audio?.url) {
        throw new Error('This row cannot be downloaded.')
      }
      const adapted: AdaptedMux = {
        kind: 'mux',
        taskId: newTaskId(),
        saveDir: deps.saveDir,
        finalName,
        videoUrl: admitHttpSource(video.url),
        audioUrl: admitHttpSource(audio.url),
        sanitizedHeaders: stripHopByHopHeaders(video.http_headers ?? {}),
        // The name already ends in .webm or .mp4, so this value is not used for the name.
        container: mode === 'webm' ? 'mkv' : 'mp4',
        sourceMeta: null,
        ...(search.durationSec !== undefined
          ? { durationSec: search.durationSec }
          : {}),
      }
      const { taskId } = await deps.dispatch(adapted)
      outcome.started += 1
      outcome.firstTaskId ??= taskId
    } catch (error) {
      outcome.failed += 1
      outcome.firstError ??= error
    }
  }
  return outcome
}
