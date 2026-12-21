import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  MEDIA_AUDIO_SEGMENTS,
  MEDIA_VIDEO_SEGMENTS,
  mediaFixture,
  startMediaOrigin,
} from '@test-utils/media-fixture'
import { binary, listen, start } from '@test-utils/taiji'
import { describe, expect, it } from 'vitest'
import type { MediaPreview } from './taiji-rpc-client'

type Engine = Awaited<ReturnType<typeof start>>

interface RawTrack {
  label: string
  segmentsDone: number
}
interface RawMediaStatus {
  status: string
  completedLength: string
  media?: { tracks: RawTrack[] }
}

const bytes = (segments: readonly Buffer[]) =>
  segments.reduce((sum, segment) => sum + segment.length, 0)

async function until<T>(what: string, probe: () => Promise<T | undefined>) {
  for (let n = 0; n < 1600; n++) {
    const value = await probe()
    if (value !== undefined) return value
    await delay(25)
  }
  throw new Error(`The media task did not reach ${what}`)
}

/** `EXT-X-BYTERANGE:<length>@<offset>` spans of a preview playlist. */
function spans(playlist: string) {
  return [...playlist.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)].map(
    (match) => ({ length: Number(match[1]), offset: Number(match[2]) })
  )
}

describe.skipIf(!process.env.MOTRIX_TAIJI_BIN && !existsSync(binary))(
  'native media preview',
  () => {
    it('reports what is playable while an HLS task downloads, then the product', async (ctx) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), 'motrix-media-preview-')
      )
      const origin = await startMediaOrigin(listen)
      const fixture = mediaFixture()
      let engine: Engine | undefined
      try {
        engine = await start(directory)
        if (!engine.adapter.supportsMediaPreview()) {
          // An engine built before the preview method exists.
          ctx.skip()
          return
        }
        await engine.rpc.changeGlobalOption({
          'media-allow-private-key-url': 'true',
        })
        const gid = await engine.rpc.addMedia(origin.url('/master.m3u8'), {
          dir: directory,
          'media-allow-private-key-url': 'true',
        })
        const staging = path.join(directory, '.taiji-b', gid)
        const current = engine!
        const previewTrack = (tracks: MediaPreview['tracks'], label: string) =>
          tracks.find((track) => track.label === label)
        const status = async () =>
          (await current.rpc.tellStatus(gid)) as unknown as RawMediaStatus

        // Audio renditions download first: the whole rendition is on
        // disk while no video segment is, and nothing is playable yet.
        const pending = await until('the pending preview', async () => {
          const preview = await current.adapter.getMediaPreview(gid)
          return preview.status === 'pending' &&
            previewTrack(preview.tracks, 'a')?.segmentsDelivered ===
              MEDIA_AUDIO_SEGMENTS
            ? preview
            : undefined
        })
        expect(pending.reason).not.toBeNull()
        expect(pending.playlist).toBeNull()
        const before = await status()
        expect(
          before.media?.tracks.find((t) => t.label === 'a')?.segmentsDone
        ).toBe(MEDIA_AUDIO_SEGMENTS)
        expect(
          before.media?.tracks.find((t) => t.label === 'v')?.segmentsDone
        ).toBe(0)
        // Progress moves per segment, not at track boundaries.
        expect(Number(before.completedLength)).toBe(bytes(fixture.audio))

        // Three video segments: a master playlist over both renditions
        // whose every span is the byte range the origin served.
        origin.release(3)
        const ready = await until('the ready preview', async () => {
          const preview = await current.adapter.getMediaPreview(gid)
          return preview.status === 'ready' &&
            previewTrack(preview.tracks, 'v')?.segmentsDelivered === 3
            ? preview
            : undefined
        })
        expect(ready.reason).toBeNull()
        expect(ready.complete).toBe(false)
        expect(ready.durationMs).toBe(297)
        expect(ready.totalDurationMs).toBe(792)
        expect(ready.playlist).toBe(path.join(staging, 'preview.m3u8'))
        expect(await readFile(ready.playlist!, 'utf8')).toBe(
          [
            '#EXTM3U',
            '#EXT-X-VERSION:7',
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="preview-a.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=320x240,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio"',
            'preview-v.m3u8',
            '',
          ].join('\n')
        )
        for (const [track, segments, name] of [
          ['v', fixture.video, 'archive-v.m4s'],
          ['a', fixture.audio, 'archive-a.m4s'],
        ] as const) {
          const listed = spans(
            await readFile(path.join(staging, `preview-${track}.m3u8`), 'utf8')
          )
          expect(listed).toHaveLength(track === 'v' ? 3 : MEDIA_AUDIO_SEGMENTS)
          const archive = await readFile(path.join(staging, name))
          for (const [index, span] of listed.entries())
            expect(
              archive.subarray(span.offset, span.offset + span.length),
              `${name} segment ${index}`
            ).toEqual(segments[index])
        }
        const during = await status()
        expect(
          during.media?.tracks.find((t) => t.label === 'v')?.segmentsDone
        ).toBe(3)
        expect(Number(during.completedLength)).toBe(
          bytes(fixture.audio) + bytes(fixture.video.slice(0, 3))
        )

        // The rest of the video: the task completes, the staging tree
        // goes with it, and the reply names the product.
        origin.release(MEDIA_VIDEO_SEGMENTS)
        await until('completion', async () =>
          (await status()).status === 'complete' ? true : undefined
        )
        const finished = await current.adapter.getMediaPreview(gid)
        expect(finished.status).toBe('finished')
        expect(finished.complete).toBe(true)
        expect(finished.outputPath).not.toBeNull()
        expect(path.dirname(finished.outputPath!)).toBe(directory)
        expect(existsSync(finished.outputPath!)).toBe(true)
        expect(existsSync(ready.playlist!)).toBe(false)
      } catch (error) {
        throw new Error(
          `media preview failed: ${String(error)}; diagnostics: ${engine?.diagnostics()}`,
          { cause: error }
        )
      } finally {
        await engine?.close()
        await origin.close()
        await rm(directory, { recursive: true, force: true })
      }
    }, 60000)

    it('refuses a task that is not a media task', async () => {
      const directory = await mkdtemp(
        path.join(tmpdir(), 'motrix-media-preview-plain-')
      )
      const origin = await startMediaOrigin(listen)
      let engine: Engine | undefined
      try {
        engine = await start(directory)
        if (!engine.adapter.supportsMediaPreview()) return
        const gid = await engine.adapter.createDownload({
          uris: [origin.url('/master.m3u8')],
          saveDir: directory,
        })
        await expect(engine.adapter.getMediaPreview(gid)).rejects.toThrow(
          /is not a media task/
        )
      } finally {
        await engine?.close()
        await origin.close()
        await rm(directory, { recursive: true, force: true })
      }
    })
  }
)
