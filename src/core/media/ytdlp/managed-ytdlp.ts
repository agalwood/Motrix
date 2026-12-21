import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { downloadGithubReleaseAsset } from '@core/lib/github-release-download'
import type { YtdlpInstallStatus } from '@shared/types/ytdlp-install'
import { YTDLP_VERSION, type YtdlpReleaseAsset } from './ytdlp-release'

type Failure = NonNullable<YtdlpInstallStatus['error']>

interface ManagedYtdlpOptions {
  userDataDir: string
  asset: YtdlpReleaseAsset | null
  filename: string
  prepareRuntime: (signal?: AbortSignal) => Promise<boolean>
  probeVersion: (file: string, signal: AbortSignal) => Promise<string | null>
  onStatus: (status: YtdlpInstallStatus) => void
}

async function safeDirectory(dir: string, create: boolean) {
  if (create) {
    try {
      await mkdir(dir, { mode: 0o700 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
  const st = await lstat(dir)
  if (
    !st.isDirectory() ||
    (process.platform !== 'win32' &&
      (st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0))
  ) {
    throw new Error('Invalid managed tools directory')
  }
}

export class ManagedYtdlp {
  readonly root: string
  readonly binary: string
  private readonly directories: string[]
  private state: YtdlpInstallStatus
  private flight: Promise<YtdlpInstallStatus> | null = null
  private controller: AbortController | null = null
  private verifiedIdentity: string | undefined

  constructor(private readonly options: ManagedYtdlpOptions) {
    const binaries = path.resolve(options.userDataDir, 'binaries')
    this.root = path.join(binaries, 'yt-dlp')
    const versionDirectory = path.join(this.root, YTDLP_VERSION)
    this.directories = [binaries, this.root, versionDirectory]
    this.binary = path.join(versionDirectory, options.filename)
    this.state = {
      supported: options.asset !== null,
      phase: 'idle',
      bytesReceived: 0,
      bytesTotal: options.asset?.size ?? 0,
      error: null,
    }
  }

  private publish(patch: Partial<YtdlpInstallStatus>) {
    this.state = { ...this.state, ...patch }
    this.options.onStatus({ ...this.state })
  }

  /** Revalidate if a managed executable was replaced or changed since the last probe. */
  async verifiedPath(): Promise<string | null> {
    const asset = this.options.asset
    if (!asset) return null
    try {
      for (const dir of this.directories) await safeDirectory(dir, false)
      const st = await lstat(this.binary, { bigint: true })
      if (
        !st.isFile() ||
        st.size !== BigInt(asset.size) ||
        (process.platform !== 'win32' &&
          (Number(st.uid) !== process.getuid?.() || (st.mode & 0o022n) !== 0n))
      )
        return null
      const identity = [st.dev, st.ino, st.mtimeNs, st.ctimeNs, st.size].join(
        ':'
      )
      if (identity !== this.verifiedIdentity) {
        const handle = await open(
          this.binary,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
        )
        try {
          const actual = await handle.stat({ bigint: true })
          if (
            st.ino !== actual.ino ||
            st.dev !== actual.dev ||
            st.ctimeNs !== actual.ctimeNs
          )
            return null
          const hex = createHash('sha256')
            .update(await handle.readFile())
            .digest('hex')
          if (hex !== asset.sha256) return null
          this.verifiedIdentity = identity
        } finally {
          await handle.close()
        }
      }
      return this.binary
    } catch {
      return null
    }
  }

  async status(): Promise<YtdlpInstallStatus> {
    const snapshot = this.state
    if (snapshot.phase !== 'idle' && snapshot.phase !== 'installed')
      return { ...snapshot }
    const file = await this.verifiedPath()
    let phase: YtdlpInstallStatus['phase'] = 'idle'
    let error: Failure | null = null
    if (file) {
      const signal = AbortSignal.timeout(12_000)
      try {
        if (!(await this.options.prepareRuntime(signal)))
          error = 'python-unavailable'
        else if (
          (await this.options.probeVersion(file, signal)) !== YTDLP_VERSION
        )
          error = 'verification'
        phase = error ? 'failed' : 'installed'
      } catch {
        phase = 'failed'
        error = 'verification'
      }
    }
    // A status query opened before an install must not overwrite its live progress.
    if (snapshot !== this.state) return { ...this.state }
    return {
      ...snapshot,
      phase,
      error,
      bytesReceived: phase === 'installed' ? snapshot.bytesTotal : 0,
    }
  }

  cancel(): void {
    if (this.state.phase === 'downloading') this.controller?.abort()
  }

  install(fetcher: typeof fetch): Promise<YtdlpInstallStatus> {
    if (this.flight) return this.flight
    const controller = new AbortController()
    this.controller = controller
    this.flight = this.perform(controller.signal, fetcher).finally(() => {
      this.flight = null
      this.controller = null
    })
    return this.flight
  }

  private async perform(
    cancel: AbortSignal,
    fetcher: typeof fetch
  ): Promise<YtdlpInstallStatus> {
    const asset = this.options.asset
    if (!asset) {
      this.publish({ phase: 'failed', error: 'unsupported' })
      return { ...this.state }
    }
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(180_000)])
    let stage: string | undefined
    let failure: Failure = 'install'
    try {
      this.publish({ phase: 'downloading', bytesReceived: 0, error: null })
      if (!(await this.options.prepareRuntime(signal))) {
        failure = 'python-unavailable'
        throw new Error('Python unavailable')
      }
      signal.throwIfAborted()
      const current = await this.verifiedPath()
      if (
        current &&
        (await this.options.probeVersion(current, signal)) === YTDLP_VERSION
      ) {
        signal.throwIfAborted()
        this.publish({ phase: 'installed', bytesReceived: asset.size })
        return { ...this.state }
      }
      failure = 'download'
      const url = `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${asset.name}`
      const bytes = await downloadGithubReleaseAsset(
        url,
        asset.size,
        fetcher,
        signal,
        (bytesReceived) => this.publish({ bytesReceived })
      )
      signal.throwIfAborted()
      failure = 'verification'
      this.publish({ phase: 'verifying' })
      if (
        bytes.length !== asset.size ||
        createHash('sha256').update(bytes).digest('hex') !== asset.sha256
      ) {
        throw new Error('Unverified yt-dlp release asset')
      }
      failure = 'install'
      this.publish({ phase: 'installing' })
      for (const dir of this.directories) await safeDirectory(dir, true)
      stage = await mkdtemp(path.join(path.dirname(this.binary), '.install-'))
      const candidate = path.join(stage, this.options.filename)
      await writeFile(candidate, bytes, { flag: 'wx', mode: 0o600 })
      if (process.platform !== 'win32' && !candidate.endsWith('.pyz'))
        await chmod(candidate, 0o700)
      failure = 'verification'
      if (
        (await this.options.probeVersion(candidate, signal)) !== YTDLP_VERSION
      ) {
        throw new Error('Unexpected yt-dlp binary version')
      }
      signal.throwIfAborted()
      failure = 'install'
      await rename(candidate, this.binary)
      this.verifiedIdentity = undefined
      this.publish({ phase: 'installed', bytesReceived: asset.size })
    } catch {
      this.publish(
        cancel.aborted
          ? { phase: 'cancelled', error: null }
          : { phase: 'failed', error: failure }
      )
    } finally {
      if (stage)
        await rm(stage, { recursive: true, force: true }).catch(() => {})
    }
    return { ...this.state }
  }
}
