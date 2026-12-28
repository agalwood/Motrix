import { describe, expect, it } from 'vitest'
import { locateYtdlp } from './ytdlp-locator'
import { resolveWithYtdlp } from './ytdlp-resolver'

/**
 * Live yt-dlp check. Opt-in because it needs both the yt-dlp binary and
 * outbound network access to a video site:
 *
 *   MOTRIX_LIVE_NETWORK_TESTS=1 pnpm exec vitest run src/core/media/ytdlp/ytdlp-resolver.integration.test.ts
 */
const liveEnabled = process.env.MOTRIX_LIVE_NETWORK_TESTS === '1'
const location = liveEnabled ? await locateYtdlp({ env: process.env }) : null

describe.skipIf(!liveEnabled || !location?.available)(
  'resolveWithYtdlp (live)',
  {
    timeout: 120_000,
  },
  () => {
    it('resolves a YouTube watch page into a mux pair', async () => {
      const outcome = await resolveWithYtdlp(
        'https://www.youtube.com/watch?v=jNQXAC9IVRw',
        { binaryPath: location?.binaryPath ?? 'yt-dlp' }
      )
      expect(outcome.status).toBe('resolved')
      if (outcome.status !== 'resolved') return
      const result = outcome.resolution
      if (result.kind === 'segments') {
        expect(result.video.httpChunks).toBeDefined()
        expect(result.audio?.httpChunks).toBeDefined()
        for (const plan of [result.video, result.audio]) {
          expect(plan?.segments.length).toBeGreaterThan(0)
          expect(plan?.segments[0].url).toMatch(/^https:\/\//)
          expect(plan?.segments[0].expectedBytes).toBeGreaterThan(0)
        }
      } else {
        expect(result.kind).toBe('mux')
        if (result.kind !== 'mux') return
        expect(result.videoUrl).toMatch(/^https:\/\//)
        expect(result.audioUrl).toMatch(/^https:\/\//)
      }
      expect(result.container).toMatch(/^(mp4|mkv)$/)
      expect(outcome.resolution.title).toBe('Me at the zoo')
    })

    it('reports unsupported for a page no extractor claims', async () => {
      const outcome = await resolveWithYtdlp(
        'https://example.com/definitely-not-a-video',
        { binaryPath: location?.binaryPath ?? 'yt-dlp' }
      )
      expect(outcome.status).not.toBe('resolved')
    })
  }
)
