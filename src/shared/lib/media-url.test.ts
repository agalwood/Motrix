import { describe, expect, it } from 'vitest'
import { classifyMediaUrl, isMediaSiteUrl, isYouTubeUrl } from './media-url'

describe('desktop media URL routing', () => {
  it.each([
    'https://www.youtube.com/watch?v=K0HIAZJ5tsA',
    'https://music.youtube.com/watch?v=K0HIAZJ5tsA&list=more',
    'https://youtu.be/K0HIAZJ5tsA?t=12',
    'https://www.youtube-nocookie.com/embed/K0HIAZJ5tsA',
    'https://m.youtube.com/shorts/K0HIAZJ5tsA',
    'https://www.bilibili.com/video/BV1test/',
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
    'https://other.example/watch?v=abc',
    'https://notyoutube.com/watch?v=x',
    'ftp://youtube.com/my.mp4',
    'bad url',
    'https://www.youtube.com/login?continue=/watch?v=test',
  ])('leaves other pages outside automatic extraction %s', (url) => {
    expect(classifyMediaUrl(url)).toBe('unknown')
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
