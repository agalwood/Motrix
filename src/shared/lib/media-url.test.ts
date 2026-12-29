import { describe, expect, it } from 'vitest'
import {
  classifyMediaUrl,
  isMediaSiteUrl,
  isYouTubeUrl,
  mediaLinkIntent,
} from './media-url'

describe('desktop media URL routing', () => {
  it.each([
    'https://www.youtube.com/watch?v=K0HIAZJ5tsA',
    'https://music.youtube.com/watch?v=K0HIAZJ5tsA&list=more',
    'https://youtu.be/K0HIAZJ5tsA?t=12',
    'https://www.youtube-nocookie.com/embed/K0HIAZJ5tsA',
    'https://m.youtube.com/shorts/K0HIAZJ5tsA',
    'https://www.bilibili.com/video/BV1test/',
    'https://b23.tv/xT4z6AB?share_source=copy_web',
    'https://b23.tv/abcdefg',
    'https://x.com/user_name/status/12345?s=20',
    'https://mobile.twitter.com/person/status/13839036312/video/1',
    'https://twitter.com/i/web/status/12345',
    'https://player.bilibili.com/player.html?aid=12',
    'https://vimeo.com/123/abc123',
    'https://player.vimeo.com/video/12345',
    'https://www.dailymotion.com/video/x9abc',
    'https://www.twitch.tv/videos/12',
    'https://www.tiktok.com/@example/video/123',
    'https://www.instagram.com/reel/AbC123/',
  ])('recognizes a playback route %s', (url) => {
    expect(classifyMediaUrl(url)).toBe('video-page')
    expect(isMediaSiteUrl(url)).toBe(true)
  })

  it.each([
    'https://www.youtube.com/assets/file.zip?next=/watch',
    'https://cdn.example/downloads/download%2Emp4?token=abc',
    'https://example.com/release.tar.gz',
    'https://github.com/example/tool/releases/download/v1/utility-linux',
    'https://example.com/file.TORRENT',
    'https://example.com/artwork.webp',
    'https://example.com/playlist.m3u8',
    'https://rr.example.googlevideo.com/videoplayback?id=test',
  ])('sends an identifiable file directly to the engine %s', (url) => {
    expect(classifyMediaUrl(url)).toBe('direct-file')
  })

  it.each([
    'https://youtube.com',
    'https://youtube.com/@a',
    'https://youtube.com/watch',
    'https://youtube.com/results?search_query=example',
    'https://youtube.com/playlist?list=test',
    'https://bilibili.com/',
    'https://vimeo.com/help',
    'https://instagram.com/p/abc',
    'https://t.co/a',
    'https://b23.tv/short',
    'https://b23.tv/search',
    'https://b23.tv.example.org/xT4z6AB',
    'https://x.com/user_name',
    'https://twitter.com/user_name/status/12345/photo/1',
    'https://x.com/search?q=/someone/status/23',
    'https://x.com.example.com/person/status/12345',
    'https://other.example/watch?v=abc',
    'https://notyoutube.com/watch?v=x',
    'ftp://youtube.com/my.mp4',
    'bad url',
    'https://www.youtube.com/login?continue=/watch?v=test',
  ])('leaves other pages outside automatic extraction %s', (url) => {
    expect(classifyMediaUrl(url)).toBe('unknown')
  })

  it('keeps direct links and credentials outside the opt-in and gives a manual decision priority', () => {
    const known = 'https://youtu.be/v'
    const other = 'https://news.example/path'
    expect(mediaLinkIntent(known, true)).toBe('auto')
    expect(mediaLinkIntent(known, false)).toBe('off')
    expect(mediaLinkIntent(known, true, false)).toBe('off')
    expect(mediaLinkIntent(known, false, true)).toBe('manual')
    expect(mediaLinkIntent(other, true)).toBe('off')
    expect(mediaLinkIntent(other, false, true)).toBe('manual')
    for (const link of [
      'https://user:pass@x.com/foo/status/123',
      'https://b23.tv/abc.zip',
      'magnet:?xt=urn:btih:abc',
      'ftp://x.com/clip',
    ])
      expect(mediaLinkIntent(link, true, true)).toBeNull()
  })

  it('keeps broad host eligibility for explicitly requested extension format discovery', () => {
    expect(isMediaSiteUrl('https://vimeo.com/channels/')).toBe(true)
    expect(isMediaSiteUrl('https://www.vimeo.com.example/watch')).toBe(false)
    expect(isMediaSiteUrl('magnet:?xt=urn:btih:abc')).toBe(false)
  })
  it('recognizes YouTube origins independently of path and rejects look-alikes', () => {
    expect(isYouTubeUrl('https://music.youtube.com/channel/x')).toBe(true)
    expect(isYouTubeUrl('https://www.youtube-nocookie.com/')).toBe(true)
    expect(isYouTubeUrl('https://youtu.be/')).toBe(true)
    expect(isYouTubeUrl('https://youtube.com.example/watch?v=x')).toBe(false)
  })
})
