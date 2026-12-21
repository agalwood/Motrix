// Digests come from the upstream release’s signed SHA2-256SUMS; sizes are
// the byte lengths from the GitHub release asset metadata for the same tag.
// https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.23
export const YTDLP_VERSION = '2026.11.23'

export interface YtdlpReleaseAsset {
  readonly name: string
  readonly sha256: string
  readonly size: number
}

// The upstream Mach-O is ad-hoc signed. On macOS use the official zipapp
// with a system- or user-provided Python 3.11+ interpreter.
const MACOS: YtdlpReleaseAsset = {
  name: 'yt-dlp',
  sha256: 'e8665ed64d6b9172773e812f891fb707a0cb1ee8d9ef4fc1acb00cabee4c5256',
  size: 3_073_120,
}

const WINDOWS = {
  x64: {
    name: 'yt-dlp.exe',
    sha256: '622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c',
    size: 23_627_865,
  },
  arm64: {
    name: 'yt-dlp_arm64.exe',
    sha256: '9bb324203d02970b70dab6c9f6a48bd5ff185db7859d562cdacd1dc655ccb72a',
    size: 22_824_772,
  },
} satisfies Record<'x64' | 'arm64', YtdlpReleaseAsset>

type LinuxLibc = 'gnu' | 'musl'

const LINUX = {
  gnu: {
    x64: {
      name: 'yt-dlp_linux',
      sha256:
        '249ddb058234276bc449b9cd9492aad9f133bda5923c61a9e39983ae114ef17d',
      size: 41_184_064,
    },
    arm64: {
      name: 'yt-dlp_linux_aarch64',
      sha256:
        'fb847a2e4a9ddc8cf5fcfb4bb7f42ba8969ecf72068def0278074f9d300bd13c',
      size: 40_807_480,
    },
  },
  musl: {
    x64: {
      name: 'yt-dlp_musllinux',
      sha256:
        '2c8e854c85f713bee8fa654ba40f39952f0885d9581b90fe7c911ffa56ee2366',
      size: 41_238_000,
    },
    arm64: {
      name: 'yt-dlp_musllinux_aarch64',
      sha256:
        'af5ea01471dc4ba7df0093ab089c27c156fc2ee9d0210e2bb3a498c13b44f16b',
      size: 40_544_760,
    },
  },
} satisfies Record<LinuxLibc, Record<'x64' | 'arm64', YtdlpReleaseAsset>>

function hostLinuxLibc(): LinuxLibc {
  const report = process.report.getReport() as {
    header: { glibcVersionRuntime?: string }
  }
  return report.header.glibcVersionRuntime ? 'gnu' : 'musl'
}

export function getYtdlpReleaseAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  libc?: LinuxLibc
): YtdlpReleaseAsset | null {
  if (arch !== 'x64' && arch !== 'arm64') return null
  if (platform === 'darwin') return MACOS
  if (platform === 'win32') return WINDOWS[arch]
  if (platform === 'linux') {
    const abi = libc ?? (process.platform === 'linux' ? hostLinuxLibc() : 'gnu')
    return LINUX[abi][arch]
  }
  return null
}
