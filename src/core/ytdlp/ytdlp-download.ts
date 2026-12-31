import { stripHopByHopHeaders } from '@core/bridge-receiver/header-replay'
import {
  type AdaptedMux,
  sanitizeFilename,
} from '@core/bridge-receiver/submit-download-adapter'
import { newTaskId } from '@core/lib/ids'
import { admitHttpSource } from '@core/task/source-admission'
import type { YtdlpRestartInfo } from '@shared/types/ytdlp-restart'
import type { YtdlpDirectJob } from './ytdlp-direct-coordinator'
import { fetchPlaylistText } from './ytdlp-playlist'
import type { StoredSearch } from './ytdlp-session-store'

export interface YtdlpAudioJob {
  taskId: string
  saveDir: string
  finalName: string
  url: string
  headers: Record<string, string>
  durationSec?: number
  ytdlpRestart?: YtdlpRestartInfo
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
  ytdlpRestart?: YtdlpRestartInfo
}

/** A download that yt-dlp.exe runs itself, because the engine cannot. */
export type YtdlpDirectRequest = Omit<
  YtdlpDirectJob,
  'exe' | 'ffmpegPath' | 'proxy'
>

export interface YtdlpDownloadDeps {
  saveDir: string
  pickName: (saveDir: string, desired: string) => Promise<string>
  dispatch: (adapted: AdaptedMux) => Promise<{ taskId: string }>
  dispatchAudio?: (job: YtdlpAudioJob) => Promise<{ taskId: string }>
  /** Resume folder of the task being restarted, so its pieces are reused. */
  resumeTmpDirName?: string
  dispatchDirect?: (job: YtdlpDirectRequest) => Promise<{ taskId: string }>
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
  // Saved with each engine download, so Resume can search the page again.
  const restartFor = (rowId: string) =>
    search.url
      ? {
          ytdlpRestart: {
            pageUrl: search.url,
            mode,
            rowId,
            ...(deps.resumeTmpDirName
              ? { tmpDirName: deps.resumeTmpDirName }
              : {}),
          },
        }
      : {}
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
        const audioPlan = audioChoice?.direct
        if (audioPlan) {
          // Converted audio (mp3): yt-dlp.exe downloads and ffmpeg converts.
          if (!deps.dispatchDirect || !search.url) {
            throw new Error('This row cannot be downloaded.')
          }
          const directName = await deps.pickName(
            deps.saveDir,
            `${base} [${audioPlan.audioFormat ?? 'audio'}].${audioPlan.ext}`
          )
          const directJob = await deps.dispatchDirect({
            taskId: newTaskId(),
            saveDir: deps.saveDir,
            finalName: directName,
            pageUrl: search.url,
            formatSpec: audioPlan.formatSpec,
            audioOnly: true,
            mode,
            expectedBytes: audioChoice?.row.size ?? 0,
            rowId: id,
            ...(audioPlan.audioFormat
              ? { audioFormat: audioPlan.audioFormat }
              : {}),
            ...(audioPlan.fragments ? { fragments: audioPlan.fragments } : {}),
          })
          outcome.started += 1
          outcome.firstTaskId ??= directJob.taskId
          continue
        }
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
          ...restartFor(id),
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
      // unsupported encryption, a fetch problem), it is tried another way below.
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
            ...restartFor(id),
            ...(search.durationSec !== undefined
              ? { durationSec: search.durationSec }
              : {}),
          })
          outcome.started += 1
          outcome.firstTaskId ??= hlsJob.taskId
          continue
        } catch (error) {
          // Try plain files or yt-dlp.exe. Otherwise report this error.
          if (streams.length === 0 && !choice.direct) throw error
        }
      }
      // The engine cannot take it (no plain files): yt-dlp.exe does it.
      const plainFiles = streams.length > 0 && streams.every((v) => v.url)
      if (!plainFiles) {
        const plan = choice.direct
        const formatSpec =
          plan?.formatSpec ??
          (video?.format_id && audio?.format_id
            ? `${video.format_id}+${audio.format_id}`
            : '')
        if (!deps.dispatchDirect || !search.url || !formatSpec) {
          throw new Error('This row cannot be downloaded.')
        }
        const direct = await deps.dispatchDirect({
          taskId: newTaskId(),
          saveDir: deps.saveDir,
          finalName,
          pageUrl: search.url,
          formatSpec,
          audioOnly: false,
          mode: plan ? 'mp4' : mode,
          expectedBytes: choice.row.size ?? 0,
          rowId: id,
          ...(plan?.fragments ? { fragments: plan.fragments } : {}),
        })
        outcome.started += 1
        outcome.firstTaskId ??= direct.taskId
        continue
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
          ...restartFor(id),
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
        ...restartFor(id),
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
