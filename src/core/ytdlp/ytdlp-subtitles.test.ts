import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { SpawnLike } from '@core/media/ytdlp/ytdlp-locator'
import { describe, expect, it, vi } from 'vitest'
import type { YtdlpDownloadDeps } from './ytdlp-download'
import { searchYtdlp } from './ytdlp-runner'
import { downloadSubtitles, withSubtitles } from './ytdlp-subtitles'

function fakeSpawn(stdout = '') {
  const calls: { args: readonly string[]; input: string }[] = []
  const spawn = vi.fn((_command: string, args: readonly string[]) => {
    const call = { args, input: '' }
    calls.push(call)
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    })
    child.stdin.on('data', (chunk) => {
      call.input += String(chunk)
    })
    setTimeout(() => {
      child.stdout.end(stdout)
      setTimeout(() => child.emit('close', 0), 5)
    }, 5)
    return child
  }) as unknown as SpawnLike
  return { spawn, calls }
}

const job = {
  exe: 'yt-dlp',
  pageUrl: 'https://example.com/v',
  saveDir: '/tmp/out',
  finalName: 'Video 100% [720p].mp4',
  tracks: [{ language: 'en', automatic: false }],
}

describe('yt-dlp subtitles', () => {
  it('runs with the safe options and sends the link on stdin', async () => {
    const { spawn, calls } = fakeSpawn()
    await downloadSubtitles(job, spawn)
    const args = calls[0]?.args ?? []
    expect(args).toEqual(
      expect.arrayContaining([
        '--no-cookies',
        '--no-cookies-from-browser',
        '--skip-download',
        '--write-subs',
      ])
    )
    expect(args).not.toContain('--write-auto-subs')
    expect(args).not.toContain(job.pageUrl)
    expect(args[args.indexOf('-o') + 1]).toMatch(
      /Video 100%% \[720p\]\.%\(ext\)s$/
    )
    expect(calls[0]?.input).toBe('https://example.com/v\n')
  })

  it('does not run with a password proxy', async () => {
    const { spawn, calls } = fakeSpawn()
    await downloadSubtitles(
      { ...job, proxy: 'http://user:secret@127.0.0.1:8080' },
      spawn
    )
    expect(calls).toHaveLength(0)
  })

  it('fetches once, named like the first row that starts', async () => {
    const onFirstStart = vi.fn()
    const deps = withSubtitles(
      {
        saveDir: '/tmp/out',
        pickName: async (_dir, name) => name,
        dispatch: async () => ({ taskId: 't1' }),
        dispatchAudio: async () => ({ taskId: 't2' }),
      } as YtdlpDownloadDeps,
      onFirstStart
    )
    await deps.dispatchAudio?.({ finalName: 'a.mp3' } as never)
    await deps.dispatch({ finalName: 'b.mp4' } as never)
    expect(onFirstStart.mock.calls).toEqual([['a.mp3']])
  })

  it('lists manual and automatic tracks in the search result', async () => {
    const { spawn } = fakeSpawn(
      JSON.stringify({
        title: 'Video',
        extractor_key: 'Generic',
        formats: [
          {
            format_id: '1',
            url: 'https://example.com/v.mp4',
            ext: 'mp4',
            height: 720,
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
          },
        ],
        subtitles: { en: [{ ext: 'vtt' }], live_chat: [{ ext: 'json' }] },
        automatic_captions: { fr: [{ ext: 'vtt' }] },
      })
    )
    const result = await searchYtdlp(
      'yt-dlp',
      'https://example.com/v',
      undefined,
      spawn
    )
    expect(result).toMatchObject({
      ok: true,
      subtitles: [{ key: 'm:en' }, { key: 'a:fr' }],
    })
    expect(result.ok && result.subtitles).toHaveLength(2)
  })
})
