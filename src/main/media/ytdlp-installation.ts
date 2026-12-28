import { spawn as nodeSpawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { ManagedYtdlp } from '@core/media/ytdlp/managed-ytdlp'
import {
  spawnResolve,
  throwIfYtdlpAborted,
} from '@core/media/ytdlp/ytdlp-execution'
import { probeYtdlp, type SpawnLike } from '@core/media/ytdlp/ytdlp-locator'
import { getYtdlpReleaseAsset } from '@core/media/ytdlp/ytdlp-release'
import type { YtdlpInstallStatus } from '@shared/types/ytdlp-install'

/** Finder may omit Homebrew and python.org installations from the application's PATH. */
async function findPython(signal?: AbortSignal): Promise<string | null> {
  const directories = new Set([
    ...(process.env.PATH ?? '')
      .split(path.delimiter)
      .filter((dir) => path.isAbsolute(dir)),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Library/Frameworks/Python.framework/Versions/Current/bin',
  ])
  for (const dir of directories) {
    throwIfYtdlpAborted(signal)
    const candidate = await realpath(path.join(dir, 'python3')).catch(
      () => null
    )
    // Apple's developer-tools launcher may open an installation prompt even for --version.
    if (!candidate || candidate === '/usr/bin/python3') continue
    try {
      const result = await spawnResolve(
        candidate,
        [
          '-I',
          '-c',
          'import sys; print(sys.implementation.name, sys.version_info.major, sys.version_info.minor)',
        ],
        3000,
        nodeSpawn as unknown as SpawnLike,
        { input: '', signal }
      )
      const version = /^cpython (\d+) (\d+)$/.exec(result.stdout.trim())
      if (
        result.code === 0 &&
        version &&
        Number(version[1]) === 3 &&
        Number(version[2]) >= 11
      )
        return candidate
    } catch {
      throwIfYtdlpAborted(signal)
    }
  }
  return null
}

// Finder-launched apps may see only /usr/bin and /bin. Preserve an existing
// runtime on PATH and pass only the executable to yt-dlp, never a wider PATH.
export async function findMacDenoFallback(
  searchPath: string,
  home: string,
  standardDirs: readonly string[] = ['/opt/homebrew/bin', '/usr/local/bin'],
  signal?: AbortSignal
): Promise<string | null> {
  const onPath = new Set(
    searchPath.split(path.delimiter).filter((dir) => path.isAbsolute(dir))
  )
  const candidates = new Set([
    ...onPath,
    ...standardDirs,
    path.join(home, '.deno', 'bin'),
    path.join(home, '.local', 'bin'),
  ])
  for (const dir of candidates) {
    throwIfYtdlpAborted(signal)
    const file = path.join(dir, 'deno')
    try {
      if (!(await stat(file)).isFile()) continue
      await access(file, constants.X_OK)
      return onPath.has(dir) ? null : file
    } catch {
      // Continue past missing, inaccessible or non-executable candidates.
    }
  }
  return null
}

export function createYtdlpInstallation(
  userDataDir: string,
  onStatus: (status: YtdlpInstallStatus) => void
) {
  let python: string | null = null
  let deno: string | null = null
  const usePython = process.platform === 'darwin'
  const prepareRuntime = async (signal?: AbortSignal) => {
    if (!usePython) return true
    python = await findPython(signal)
    return python !== null
  }
  const root = path.resolve(userDataDir, 'binaries', 'yt-dlp')
  const isReservedPath = (candidate: string) => {
    if (!path.isAbsolute(candidate)) return false
    const relative = path.relative(root, candidate)
    return (
      relative === '' ||
      (!relative.startsWith(`..${path.sep}`) &&
        relative !== '..' &&
        !path.isAbsolute(relative))
    )
  }
  const spawn: SpawnLike = (file, args, opts) => {
    const runtimeArgs =
      deno && !args.includes('--version') && !args.includes('--no-js-runtimes')
        ? ['--js-runtimes', `deno:${deno}`, ...args]
        : args
    if (usePython && isReservedPath(file)) {
      if (!python)
        throw new Error('Managed yt-dlp requires CPython 3.11 or later')
      return nodeSpawn(
        python,
        ['-I', file, ...runtimeArgs],
        opts
      ) as ReturnType<SpawnLike>
    }
    return nodeSpawn(file, runtimeArgs, opts) as ReturnType<SpawnLike>
  }
  const installer = new ManagedYtdlp({
    userDataDir,
    // Mac App Store apps cannot download executable program logic.
    asset: process.mas ? null : getYtdlpReleaseAsset(),
    filename: usePython
      ? 'yt-dlp.pyz'
      : process.platform === 'win32'
        ? 'yt-dlp.exe'
        : 'yt-dlp',
    prepareRuntime,
    probeVersion: async (file, signal) =>
      (await probeYtdlp(file, spawn, undefined, signal)).version,
    onStatus,
  })
  return {
    installer,
    spawn,
    isReservedPath,
    eligiblePath: async (signal?: AbortSignal) => {
      if (process.platform === 'darwin')
        deno = await findMacDenoFallback(
          process.env.PATH ?? '',
          homedir(),
          undefined,
          signal
        )
      const verified = await installer.verifiedPath()
      if (!verified || !usePython) return verified
      // A package manager may replace the interpreter while Motrix is running.
      if (
        python &&
        (await access(python, constants.X_OK).then(
          () => true,
          () => false
        ))
      )
        return verified
      return (await prepareRuntime(signal)) ? verified : null
    },
  }
}
export type YtdlpInstallation = ReturnType<typeof createYtdlpInstallation>
