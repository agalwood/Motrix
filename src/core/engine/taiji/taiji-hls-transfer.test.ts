import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseHlsMedia } from '@core/media/hls-parser'
import { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import type { MediaManifest } from '@core/task/media-meta-store'
import type { MediaJob } from '@core/task/media-task-coordinator'
import { DEFAULT_ENGINE_SETTINGS } from '@shared/schemas/engine-settings'
import { expect, it, vi } from 'vitest'
import { createTaijiHlsTransfer } from './taiji-hls-transfer'
import type { TaijiRpcClient } from './taiji-rpc-client'

const master: MediaManifest = {
  name: 'master.m3u8',
  url: 'https://cdn.example/master.m3u8',
  text: `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="audio"
hd.m3u8`,
}
const video: MediaManifest = {
  name: 'video.m3u8',
  url: 'https://cdn.example/hd.m3u8',
  text: `#EXTM3U
#EXT-X-MAP:URI="vinit.mp4"
#EXTINF:2,
video.m4s
#EXT-X-ENDLIST`,
}
const audio: MediaManifest = {
  name: 'audio.m3u8',
  url: 'https://cdn.example/en.m3u8',
  text: `#EXTM3U
#EXT-X-MAP:URI="ainit.mp4"
#EXTINF:2,
audio.m4s
#EXT-X-ENDLIST`,
}
const job: MediaJob = {
  kind: 'hls',
  video: parseHlsMedia(video.text, video.url),
  audio: parseHlsMedia(audio.text, audio.url),
  manifests: [master, video, audio],
  headers: {},
  saveDir: '/downloads',
  finalName: 'Film.mp4',
  sourceMeta: null,
}

function factory(rpc = {}) {
  return createTaijiHlsTransfer(
    rpc as TaijiRpcClient,
    new AppliedDownloadProxyPolicy({ noProxy: '' }),
    () => DEFAULT_ENGINE_SETTINGS,
    () => true
  )
}

it('leaves independently selected HLS playlists to the segment pipeline', () => {
  const transfer = factory()
  expect(
    transfer({ ...job, manifests: [video, audio] }, '/tmp')
  ).toBeUndefined()
  expect(
    transfer({ ...job, manifests: [video], audio: undefined }, '/tmp')
  ).toBeDefined()
})

it('only delegates a master that selects the requested renditions', () => {
  const transfer = factory()
  expect(transfer(job, '/tmp')).toBeDefined()
  expect(
    transfer({ ...job, manifests: [master, audio, video] }, '/tmp')
  ).toBeDefined()
  for (const text of [
    master.text.replace('en.m3u8', 'fr.m3u8'),
    master.text.replace('hd.m3u8', 'sd.m3u8'),
    master.text.replace('AUDIO="audio"', 'AUDIO="other"'),
    video.text,
  ]) {
    expect(
      transfer(
        { ...job, manifests: [{ ...master, text }, video, audio] },
        '/tmp'
      )
    ).toBeUndefined()
  }
})

it.each(['video', 'audio'])(
  'rejects a completed native transfer that only returned %s',
  async (kind) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'motrix-hls-track-'))
    try {
      await writeFile(path.join(dir, 'output.mp4'), kind)
      const removeDownloadResult = vi.fn(async () => {})
      const transfer = factory({
        addMedia: async (_url: string, options: { gid: string }) => options.gid,
        tellStatus: async () => ({
          status: 'complete',
          completedLength: 10,
          downloadSpeed: 0,
          media: { tracks: [{ kind, segmentsDone: 1 }] },
        }),
        removeDownloadResult,
      })(job, dir)
      const publish = vi.fn()
      await expect(transfer?.run(publish)).rejects.toThrow('mux-failed')
      expect(publish).not.toHaveBeenCalled()
      expect(removeDownloadResult).toHaveBeenCalledWith(transfer?.gid)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
)
