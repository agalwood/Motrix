import { describe, expect, it } from 'vitest'
import {
  isHttpTrackerUrl,
  magnetUriForMetadataFetch,
} from './magnet-metadata-uri'

describe('magnetUriForMetadataFetch', () => {
  it('strips UDP trackers and keeps HTTP(S) native trackers', () => {
    const input =
      'magnet:?xt=urn:btih:ab920af5b2a6de5f660b621202483f08dd420808' +
      '&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce' +
      '&tr=https%3A%2F%2Ftracker.opentrackr.org%3A443%2Fannounce' +
      '&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce' +
      '&tr=http%3A%2F%2Ftracker.openbittorrent.com%3A80%2Fannounce'
    const out = new URL(magnetUriForMetadataFetch(input))
    expect(out.searchParams.get('xt')).toBe(
      'urn:btih:ab920af5b2a6de5f660b621202483f08dd420808'
    )
    expect(out.searchParams.getAll('tr')).toEqual([
      'https://tracker.opentrackr.org:443/announce',
      'http://tracker.openbittorrent.com:80/announce',
    ])
  })

  it('returns the original string when the URI cannot be parsed', () => {
    expect(magnetUriForMetadataFetch('not-a-magnet')).toBe('not-a-magnet')
  })
})

describe('isHttpTrackerUrl', () => {
  it('accepts http and https only', () => {
    expect(isHttpTrackerUrl('https://tracker.opentrackr.org:443/announce')).toBe(
      true
    )
    expect(isHttpTrackerUrl('udp://tracker.opentrackr.org:1337/announce')).toBe(
      false
    )
  })
})
