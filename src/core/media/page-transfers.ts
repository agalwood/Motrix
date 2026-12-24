import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { MuxPipeline } from '@core/bridge-receiver/pipelines/mux-pipeline'
import {
  type SegmentAria2,
  SegmentDownloader,
} from '@core/download/segment-downloader'
import { FfmpegService } from '@core/ffmpeg/ffmpeg-service'
import {
  type MediaCoordinatorDeps,
  MediaTaskCoordinator,
} from '@core/task/media-task-coordinator'
import { assembleSegments } from './segment-assembler'
import { SegmentDecryptor } from './segment-decryptor'

export function createPageTransfers(
  deps: Omit<
    MediaCoordinatorDeps,
    | 'makeDownloader'
    | 'decryptor'
    | 'assemble'
    | 'makeFfmpeg'
    | 'resumeTmpRoot'
    | 'checkpointStatus'
  > & { segmentAria2: SegmentAria2; tmpRoot: string }
) {
  const coordinator = new MediaTaskCoordinator({
    ...deps,
    // Pieces of an engine yt-dlp download live here, so Resume can find them.
    resumeTmpRoot: deps.tmpRoot,
    checkpointStatus: (outputPath: string) =>
      deps.segmentAria2.getCheckpointStatus?.(outputPath) ??
      Promise.resolve(null),
    makeDownloader: (tmpDir) =>
      new SegmentDownloader({ aria2: deps.segmentAria2, tmpDir }),
    decryptor: new SegmentDecryptor(),
    assemble: assembleSegments,
    makeFfmpeg: () => new FfmpegService(),
    mkdtemp: async () => {
      await mkdir(deps.tmpRoot, { recursive: true })
      return mkdtemp(path.join(deps.tmpRoot, 'motrix-media-'))
    },
  })
  const mux = new MuxPipeline({
    coordinator,
    assertFfmpegAvailable: async () => {
      if (!(await deps.resolveFfmpegBinaryPath()))
        throw new Error('FFmpeg unavailable')
    },
  })
  return { coordinator, mux }
}
export type PageTransfers = ReturnType<typeof createPageTransfers>
