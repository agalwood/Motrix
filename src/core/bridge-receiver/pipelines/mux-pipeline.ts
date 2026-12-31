import { parseHlsMedia } from '@core/media/hls-parser'
import type { MediaManifest } from '@core/task/media-meta-store'
import type {
  MediaJob,
  MediaTaskCoordinator,
} from '@core/task/media-task-coordinator'
import type { SourceMeta } from '@shared/types/task'
import type { YtdlpRestartInfo } from '@shared/types/ytdlp-restart'
import type { AdaptedMux } from '../submit-download-adapter'
import { ensureMediaExtension } from './media-final-name'

export interface MuxPipelineDeps {
  coordinator: Pick<MediaTaskCoordinator, 'submit'>
  /** Reject before fetching manifests or creating a task if FFmpeg is absent. */
  assertFfmpegAvailable?: () => Promise<void>
}

/**
 * A resolved best-audio stream awaiting MP3 extraction. Built by the bridge
 * receiver when the submitter's quality hint was `mp3` — mirrors AdaptedMux
 * but with a single audio leg instead of a video + audio pair.
 */
export interface AdaptedAudioExtract {
  taskId: string
  saveDir: string
  /** Final name including the `.mp3` extension. */
  finalName: string
  audioUrl: string
  sanitizedHeaders: Record<string, string>
  sourceMeta: SourceMeta
  durationSec?: number
}

/**
 * Pipeline for `kind: 'mux'` adapted selections. Builds two single-part
 * SegmentPlans (container: 'single') and hands them to MediaTaskCoordinator.
 */
export class MuxPipeline {
  constructor(private readonly deps: MuxPipelineDeps) {}

  async isAvailable(): Promise<boolean> {
    if (!this.deps.assertFfmpegAvailable) return true
    try {
      await this.deps.assertFfmpegAvailable()
      return true
    } catch {
      return false
    }
  }

  async dispatch(adapted: AdaptedMux): Promise<{ taskId: string }> {
    await this.deps.assertFfmpegAvailable?.()
    const job: MediaJob = {
      taskId: adapted.taskId,
      kind: 'mux',
      ...(adapted.createdAt !== undefined
        ? { createdAt: adapted.createdAt }
        : {}),
      ...(adapted.taskProxy ? { taskProxy: adapted.taskProxy } : {}),
      video: {
        container: 'single',
        connections: adapted.connections,
        streamBytes: adapted.videoBytes,
        segments: [{ url: adapted.videoUrl, index: 0 }],
        isComplete: true,
      },
      audio: {
        container: 'single',
        connections: adapted.connections,
        streamBytes: adapted.audioBytes,
        segments: [{ url: adapted.audioUrl, index: 0 }],
        isComplete: true,
      },
      headers: adapted.sanitizedHeaders,
      saveDir: adapted.saveDir,
      // ffmpeg needs an output extension or it can't pick a muxer (exit 234).
      finalName: ensureMediaExtension(adapted.finalName, adapted.container),
      sourceMeta: adapted.sourceMeta,
      ...(adapted.receipt ? { receipt: adapted.receipt } : {}),
      ...(adapted.durationSec !== undefined
        ? { durationSec: adapted.durationSec }
        : {}),
      ...(adapted.ytdlpRestart ? { ytdlpRestart: adapted.ytdlpRestart } : {}),
    }
    return this.deps.coordinator.submit(job)
  }

  /** One audio stream only (the yt-dlp opus row). Sent as the video slot, no audio plan. */
  async dispatchAudioOnly(input: {
    taskId: string
    saveDir: string
    finalName: string
    url: string
    headers: Record<string, string>
    durationSec?: number
    ytdlpRestart?: YtdlpRestartInfo
  }): Promise<{ taskId: string }> {
    await this.deps.assertFfmpegAvailable?.()
    const job: MediaJob = {
      taskId: input.taskId,
      kind: 'mux',
      video: {
        container: 'single',
        segments: [{ url: input.url, index: 0 }],
        isComplete: true,
      },
      headers: input.headers,
      saveDir: input.saveDir,
      finalName: ensureMediaExtension(input.finalName, 'mp4'),
      sourceMeta: null,
      ...(input.durationSec !== undefined
        ? { durationSec: input.durationSec }
        : {}),
      ...(input.ytdlpRestart ? { ytdlpRestart: input.ytdlpRestart } : {}),
    }
    return this.deps.coordinator.submit(job)
  }

  /**
   * HLS from the yt-dlp tab. yt-dlp has already picked the quality, so the
   * caller gives the text of one video playlist and, for a video-only stream,
   * one audio playlist. A playlist the engine cannot read (live, encrypted
   * with an unsupported method, no segments) throws BEFORE any task is made,
   * so the caller can fall back to yt-dlp itself.
   */
  async dispatchHlsPlaylists(input: {
    taskId: string
    saveDir: string
    finalName: string
    video: { url: string; text: string }
    audio?: { url: string; text: string }
    headers: Record<string, string>
    durationSec?: number
    ytdlpRestart?: YtdlpRestartInfo
  }): Promise<{ taskId: string }> {
    await this.deps.assertFfmpegAvailable?.()
    const video = parseHlsMedia(input.video.text, input.video.url)
    const audio = input.audio
      ? parseHlsMedia(input.audio.text, input.audio.url)
      : undefined
    if (video.segments.length === 0 || audio?.segments.length === 0) {
      throw new Error('The HLS playlist has no segments.')
    }
    const manifests: MediaManifest[] = [
      { name: 'video.m3u8', url: input.video.url, text: input.video.text },
    ]
    if (input.audio) {
      manifests.push({
        name: 'audio.m3u8',
        url: input.audio.url,
        text: input.audio.text,
      })
    }
    const job: MediaJob = {
      taskId: input.taskId,
      kind: 'hls',
      manifests,
      video,
      ...(audio ? { audio } : {}),
      headers: input.headers,
      saveDir: input.saveDir,
      finalName: ensureMediaExtension(input.finalName, 'mp4'),
      sourceMeta: null,
      ...(input.durationSec !== undefined
        ? { durationSec: input.durationSec }
        : {}),
      ...(input.ytdlpRestart ? { ytdlpRestart: input.ytdlpRestart } : {}),
    }
    return this.deps.coordinator.submit(job)
  }

  /**
   * Dispatch the MP3 extraction job: the audio stream is downloaded as a
   * single-segment plan through the normal media coordinator, then the mux
   * phase re-encodes it to `finalName` instead of copy-remuxing.
   */
  async dispatchExtract(
    adapted: AdaptedAudioExtract
  ): Promise<{ taskId: string }> {
    await this.deps.assertFfmpegAvailable?.()
    const job: MediaJob = {
      taskId: adapted.taskId,
      kind: 'mux',
      extractAudio: true,
      video: {
        container: 'single',
        segments: [{ url: adapted.audioUrl, index: 0 }],
        isComplete: true,
      },
      headers: adapted.sanitizedHeaders,
      saveDir: adapted.saveDir,
      finalName: adapted.finalName,
      sourceMeta: adapted.sourceMeta,
      ...(adapted.durationSec !== undefined
        ? { durationSec: adapted.durationSec }
        : {}),
    }
    return this.deps.coordinator.submit(job)
  }
}
