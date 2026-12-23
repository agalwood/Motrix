import { expect, it } from 'vitest'
import {
  createTorrentRequestSchema,
  createTorrentResultSchema,
} from './create-torrent'

it.each(['trackers', 'webSeeds'] as const)(
  'preserves 64 URLs and rejects 65 instead of discarding %s',
  (key) => {
    const urls = Array.from(
      { length: 64 },
      (_, i) => `https://example.org/${i}`
    )
    expect(createTorrentRequestSchema.parse({ [key]: urls })[key]).toEqual(urls)
    expect(
      createTorrentRequestSchema.safeParse({ [key]: [...urls, urls[0]] })
        .success
    ).toBe(false)
  }
)
it('requires a tracker for private torrents and HTTP(S) web seeds', () => {
  expect(createTorrentRequestSchema.safeParse({ private: true }).success).toBe(
    false
  )
  expect(
    createTorrentRequestSchema.safeParse({
      private: true,
      trackers: ['udp://tracker.example:1337'],
    }).success
  ).toBe(true)
  expect(
    createTorrentRequestSchema.safeParse({ webSeeds: ['file:///etc/passwd'] })
      .success
  ).toBe(false)
})

it('defaults to v1, rejects unknown formats and checks the two hybrid identities', () => {
  expect(createTorrentRequestSchema.parse({}).format).toBe('v1')
  expect(createTorrentRequestSchema.safeParse({ format: 'v3' }).success).toBe(
    false
  )
  const summary = {
    id: '156164bf-0b95-467b-bb9d-649abf432fde',
    name: 'files',
    fileCount: 1,
    pieceCount: 1,
    pieceLength: 32768,
    totalSize: 10,
  }
  const infoHash = 'a'.repeat(40),
    infoHashV2 = 'b'.repeat(64)
  const parse = (fields: Record<string, string>) =>
    createTorrentResultSchema.safeParse({ ...summary, ...fields }).success
  expect(parse({ format: 'v2', infoHash })).toBe(false)
  expect(parse({ format: 'v2', infoHash: infoHashV2 })).toBe(true)
  expect(parse({ format: 'hybrid', infoHash })).toBe(false)
  expect(parse({ format: 'hybrid', infoHash, infoHashV2 })).toBe(true)
  expect(parse({ format: 'hybrid', infoHash, infoHashV2: infoHash })).toBe(
    false
  )
})
