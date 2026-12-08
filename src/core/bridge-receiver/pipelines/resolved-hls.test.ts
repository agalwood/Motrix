import type { ResolvedHls } from '@core/plugin/resolve-to-hls'
import { describe, expect, it, vi } from 'vitest'
import { HlsDashPipeline } from './hls-dash-pipeline'

const playlist = '#EXTM3U\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST\n'

function fixture(patch: Partial<ResolvedHls> = {}) {
  const resolved: ResolvedHls = {
    kind: 'hls',
    playlist,
    baseUrl: 'https://cdn.test/video/list.m3u8',
    container: 'mp4',
    requestPolicy: { hostPermissions: ['https://cdn.test/*'] },
    ...patch,
  }
  const submit = vi.fn().mockResolvedValue({ taskId: 'native-hls' })
  const fetchManifest = vi.fn()
  const assertFfmpegAvailable = vi.fn().mockResolvedValue(undefined)
  const pipeline = new HlsDashPipeline({
    coordinator: { submit },
    fetchManifest,
    assertFfmpegAvailable,
  })
  return {
    resolved,
    submit,
    fetchManifest,
    assertFfmpegAvailable,
    dispatch: () =>
      pipeline.dispatchResolved({
        taskId: 'native-hls',
        saveDir: '/downloads',
        finalName: 'Episode',
        sourceMeta: null,
        resolved,
      }),
  }
}

describe('resolved HLS native handoff', () => {
  it('parses inline video/audio and preserves manifests, headers, range, keys and receipt without refetching', async () => {
    const { dispatch, fetchManifest, submit } = fixture({
      playlist:
        '#EXTM3U\n#EXT-X-MAP:URI="init.mp4",BYTERANGE="16@0"\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-BYTERANGE:32@16\n#EXTINF:1,\nmedia.mp4\n#EXT-X-ENDLIST\n',
      audio: { playlist, baseUrl: 'https://cdn.test/audio/list.m3u8' },
      headers: {
        Cookie: 'media=session',
        Referer: 'https://page.test/',
        Host: 'evil.test',
        Range: 'bytes=0-0',
      },
      keyHeaders: { Authorization: 'Bearer key-session' },
    })
    expect(await dispatch()).toEqual({ taskId: 'native-hls' })
    expect(fetchManifest).not.toHaveBeenCalled()
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'native-hls',
        kind: 'hls',
        finalName: 'Episode.mp4',
        headers: { Cookie: 'media=session', Referer: 'https://page.test/' },
        keyHeaders: { Authorization: 'Bearer key-session' },
        video: expect.objectContaining({
          init: expect.objectContaining({
            url: 'https://cdn.test/video/init.mp4',
            byteRange: { offset: 0, length: 16 },
          }),
          segments: [
            expect.objectContaining({
              url: 'https://cdn.test/video/media.mp4',
              byteRange: { offset: 16, length: 32 },
              key: expect.objectContaining({
                uri: 'https://cdn.test/video/key.bin',
              }),
            }),
          ],
        }),
        audio: expect.objectContaining({
          segments: [
            expect.objectContaining({ url: 'https://cdn.test/audio/part.ts' }),
          ],
        }),
        manifests: [
          expect.objectContaining({ name: 'video.m3u8' }),
          expect.objectContaining({ name: 'audio.m3u8' }),
        ],
      })
    )
  })

  it.each([
    playlist.replace('part.ts', 'https://denied.test/part.ts'),
    playlist.replace(
      '#EXTINF',
      '#EXT-X-MAP:URI="https://denied.test/init.mp4"\n#EXTINF'
    ),
    playlist.replace(
      '#EXTINF',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://denied.test/key"\n#EXTINF'
    ),
    playlist.replace('#EXTINF', '#EXT-X-BYTERANGE:-1@0\n#EXTINF'),
    playlist.replace('#EXTINF', '#EXT-X-BYTERANGE:10@NaN\n#EXTINF'),
    playlist.replace('#EXT-X-ENDLIST', ''),
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nmedia.m3u8\n#EXT-X-ENDLIST\n',
    '#EXTM3U\n#EXT-X-ENDLIST\n',
  ])(
    'rejects an invalid or unauthorized playlist before task creation: %s',
    async (text) => {
      const { dispatch, submit, fetchManifest } = fixture({ playlist: text })
      await expect(dispatch()).rejects.toThrow()
      expect(submit).not.toHaveBeenCalled()
      expect(fetchManifest).not.toHaveBeenCalled()
    }
  )

  it('rejects expired input and a missing FFmpeg runtime before creating a task', async () => {
    const expired = fixture({
      requestPolicy: { hostPermissions: ['https://cdn.test/*'], expiresAt: 1 },
    })
    await expect(expired.dispatch()).rejects.toMatchObject({
      code: 'auth-expired',
    })
    expect(expired.submit).not.toHaveBeenCalled()
    const unavailable = fixture()
    unavailable.assertFfmpegAvailable.mockRejectedValue(
      new Error('unavailable')
    )
    await expect(unavailable.dispatch()).rejects.toThrow('unavailable')
    expect(unavailable.submit).not.toHaveBeenCalled()
  })
})
