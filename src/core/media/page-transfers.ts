import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { BridgeReceiverError } from '@core/bridge-receiver/errors'
import { HlsDashPipeline } from '@core/bridge-receiver/pipelines/hls-dash-pipeline'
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
import { fetchManifest } from './manifest-fetcher'
import { assembleSegments } from './segment-assembler'
import { SegmentDecryptor } from './segment-decryptor'

export function createPageTransfers(
  deps: Omit<
    MediaCoordinatorDeps,
    'makeDownloader' | 'decryptor' | 'assemble' | 'makeFfmpeg'
  > & { segmentAria2: SegmentAria2; tmpRoot: string }
) {
  const coordinator = new MediaTaskCoordinator({
    ...deps,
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
  const hls = new HlsDashPipeline({
    coordinator,
    fetchManifest,
    assertFfmpegAvailable: async () => {
      if (!(await deps.resolveFfmpegBinaryPath()))
        throw new BridgeReceiverError('unsupported-kind', 'FFmpeg unavailable')
    },
  })
  return { coordinator, mux, hls }
}
export type PageTransfers = ReturnType<typeof createPageTransfers>
