import { describe, expect, it } from 'vitest'
import { getYtdlpReleaseAsset } from './ytdlp-release'

describe('getYtdlpReleaseAsset', () => {
  it.each([
    ['darwin', 'x64', undefined, 'yt-dlp'],
    ['darwin', 'arm64', undefined, 'yt-dlp'],
    ['win32', 'x64', undefined, 'yt-dlp.exe'],
    ['win32', 'arm64', undefined, 'yt-dlp_arm64.exe'],
    ['linux', 'x64', 'gnu', 'yt-dlp_linux'],
    ['linux', 'arm64', 'gnu', 'yt-dlp_linux_aarch64'],
    ['linux', 'x64', 'musl', 'yt-dlp_musllinux'],
    ['linux', 'arm64', 'musl', 'yt-dlp_musllinux_aarch64'],
  ] as const)(
    'selects the %s %s %s release asset',
    (platform, arch, libc, name) => {
      expect(getYtdlpReleaseAsset(platform, arch, libc)?.name).toBe(name)
    }
  )

  it.each([
    ['darwin', 'ia32'],
    ['linux', 'arm'],
    ['win32', 'ia32'],
    ['freebsd', 'x64'],
  ] as const)('declines unsupported desktop target %s %s', (platform, arch) => {
    expect(getYtdlpReleaseAsset(platform, arch)).toBeNull()
  })
})
