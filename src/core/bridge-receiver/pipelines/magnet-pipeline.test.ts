import { describe, expect, it, vi } from 'vitest'
import type { AdaptedMagnet } from '../submit-download-adapter'
import { MagnetPipeline } from './magnet-pipeline'

const adapted: AdaptedMagnet = {
  kind: 'magnet',
  saveDir: '/tmp/save',
  uri: 'magnet:?xt=urn:btih:abc',
  sourceMeta: {
    kind: 'magnet',
    extensionId: 'e',
    browser: 'chromium',
    sessionKey: 'chromium:e',
    pageUrl: 'https://example.com/p',
    pageTitle: 'demo',
    qualityLabel: 'file',
    durationSec: null,
    submittedAt: 1,
  },
}

describe('MagnetPipeline.dispatch', () => {
  it('uses the owned metadata fetch and preserves bridge provenance', async () => {
    const submitMagnet = vi.fn(async () => 'meta-task-1')
    const pipeline = new MagnetPipeline({
      removeTask: vi.fn(async () => {}),
      submitMagnet,
    })

    const out = await pipeline.dispatch(adapted)

    expect(out).toEqual({ taskId: 'meta-task-1' })
    expect(submitMagnet).toHaveBeenCalledWith(
      'magnet:?xt=urn:btih:abc',
      '/tmp/save',
      adapted.sourceMeta
    )
  })
})
