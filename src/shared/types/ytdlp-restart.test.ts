import { describe, expect, it } from 'vitest'
import {
  isResumeDirName,
  readYtdlpRedownload,
  readYtdlpRestart,
} from './ytdlp-restart'

const task = (ytdlpRestart: unknown) =>
  ({ instances: [{ payload: { ytdlpRestart } }] }) as unknown as Parameters<
    typeof readYtdlpRestart
  >[0]

const saved = { pageUrl: 'https://example.com/v', mode: 'mp4', rowId: 'v-1' }

describe('readYtdlpRestart', () => {
  it('returns the saved restart info', () => {
    const info = { ...saved, tmpDirName: 'resume-abc123' }
    expect(readYtdlpRestart(task(info))).toEqual(info)
  })

  it('drops a folder name that could leave the temp folder', () => {
    const info = { ...saved, tmpDirName: 'resume-../other' }
    expect(readYtdlpRestart(task(info))).toEqual(saved)
  })

  it('returns null without restart info', () => {
    expect(readYtdlpRestart(task(undefined))).toBeNull()
    expect(readYtdlpRestart(task({ ...saved, mode: 'avi' }))).toBeNull()
  })

  it('accepts only resume- folder names', () => {
    expect(isResumeDirName('resume-abc_1')).toBe(true)
    expect(isResumeDirName('motrix-media-abc')).toBe(false)
  })
})

describe('readYtdlpRedownload', () => {
  it('reads an engine download', () => {
    expect(readYtdlpRedownload(task(saved))).toEqual(saved)
  })

  it('reads a yt-dlp.exe download', () => {
    const direct = {
      instances: [{ payload: { ytdlpJob: saved } }],
    } as unknown as Parameters<typeof readYtdlpRedownload>[0]
    expect(readYtdlpRedownload(direct)).toEqual(saved)
  })

  it('returns null for other downloads', () => {
    expect(readYtdlpRedownload(task(undefined))).toBeNull()
  })
})
