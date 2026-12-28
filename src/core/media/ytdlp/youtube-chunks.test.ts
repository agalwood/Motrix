import { describe, expect, it, vi } from 'vitest'
import { parsePageStream } from './page-stream'
import { youtubeChunks } from './youtube-chunks'

const url =
  'https://cdn.googlevideo.com/videoplayback?source=youtube&xtags=drc%3D1&itag=251&clen=10&sig=a%2fb'
const track = {
  format_id: '251-drc',
  filesize: 10,
  ext: 'webm',
  acodec: 'opus',
  vcodec: 'none',
  language: 'en',
  url,
  downloader_options: { http_chunk_size: 4 },
  http_headers: { 'User-Agent': 'media', 'X-Private': 'secret' },
}
const stream = parsePageStream(track, false)!
const next = { ...track, url: url.replace('a%2fb', 'c%2Fd') }
describe('YouTube HTTP chunks', () => {
  it('honors the extractor limit, preserves signed bytes and includes the exact tail', async () => {
    const renew = vi.fn(async () => ({ id: 'media', formats: [next] }))
    const plan = youtubeChunks(stream, 'media', renew)!
    expect(plan.segments.map((s) => s.url)).toEqual(
      ['0-3', '4-7', '8-9'].map((range) => `${url}&range=${range}`)
    )
    expect(plan.segments.map((s) => s.expectedBytes)).toEqual([4, 4, 2])
    expect(plan.httpChunks?.headers).toEqual({ 'User-Agent': 'media' })
    expect(renew).not.toHaveBeenCalled()
    const updated = await plan.httpChunks?.refresh(new AbortController().signal)
    expect(updated?.segments[2].url).toBe(`${next.url}&range=8-9`)
  })
  it.each([
    { ...next, format_id: '251' },
    { ...next, language: 'ja' },
    { ...next, filesize: 11 },
    { ...next, url: next.url.replace('drc%3D1', 'drc%3D0') },
    { ...next, url: next.url.replace('clen=10', 'clen=20') },
    {
      ...next,
      url: next.url.replace('googlevideo.com', 'googlevideo.com.example.test'),
    },
  ])('refuses mismatched or ambiguous refreshed data %#', async (changed) => {
    const plan = youtubeChunks(stream, 'media', async () => ({
      id: 'media',
      formats: [changed],
    }))
    expect(
      await plan?.httpChunks?.refresh(new AbortController().signal)
    ).toBeUndefined()
  })
  it('never edits already ranged or signed range parameters', () => {
    for (const suffix of [
      '&range=0-3',
      '&sparams=expire%2Crange',
      '&lsparams=range',
    ]) {
      const p = youtubeChunks(
        { ...stream, url: url + suffix },
        'id',
        async () => undefined
      )
      expect(p).toBeUndefined()
    }
  })
})
