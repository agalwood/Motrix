import path from 'node:path'
import {
  Aria2SegmentClient,
  isMediaDirectory,
} from '@core/download/aria2-segment-client'
import type { FfmpegDetectionResult } from '@core/plugin/capabilities/ffmpeg-detect'

/** Process-lifetime media resources shared by bridge restarts and task polling. */
export function createServerMediaRuntime(opts: {
  rpcClient: ConstructorParameters<typeof Aria2SegmentClient>[0]
  adapter: ConstructorParameters<typeof Aria2SegmentClient>[1]
  tempDir: string
  detectFfmpeg: () => Promise<FfmpegDetectionResult>
}) {
  const tmpRoot = path.join(opts.tempDir, 'motrix-media')
  const segmentAria2 = new Aria2SegmentClient(opts.rpcClient, opts.adapter)
  const resolveFfmpegBinaryPath = async (): Promise<string | null> =>
    (await opts.detectFfmpeg()).active?.path ?? null

  return {
    tmpRoot,
    segmentAria2,
    resolveFfmpegBinaryPath,
    ffmpegAvailable: async () => (await resolveFfmpegBinaryPath()) !== null,
    isSegmentTask: (task: { gid: string; dir: string }): boolean => {
      if (segmentAria2.isSegmentGid(task.gid)) return true
      return isMediaDirectory(tmpRoot, task.dir)
    },
  }
}
