import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ManagedYtdlp } from './managed-ytdlp'
import { YTDLP_VERSION } from './ytdlp-release'

describe('managed yt-dlp', () => {
  const bytes = 'official release fixture'
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'yt-dlp-install-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })
  function options() {
    return {
      userDataDir: root,
      filename: 'tool.pyz',
      asset: {
        name: 'yt-dlp',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
      fetcher: vi.fn<typeof fetch>(async () => new Response(bytes)),
      prepareRuntime: vi.fn(async () => true),
      probeVersion: vi.fn(
        async (_file: string) => YTDLP_VERSION as string | null
      ),
      onStatus: vi.fn(),
    }
  }
  it('verifies, probes, and atomically publishes a release shared by concurrent installs', async () => {
    const deps = options()
    const install = new ManagedYtdlp(deps)
    const first = install.install(deps.fetcher)
    expect(install.install(deps.fetcher)).toBe(first)
    expect((await first).phase).toBe('installed')
    expect(await readFile(install.binary, 'utf8')).toBe(bytes)
    expect(deps.fetcher).toHaveBeenCalledTimes(1)
    expect(deps.probeVersion.mock.calls[0]?.[0]).not.toBe(install.binary)
    expect((await new ManagedYtdlp(deps).status()).phase).toBe('installed')
    deps.prepareRuntime.mockResolvedValueOnce(false)
    expect(await new ManagedYtdlp(deps).status()).toMatchObject({
      phase: 'failed',
      error: 'python-unavailable',
    })
    expect((await install.install(deps.fetcher)).phase).toBe('installed')
    expect(deps.fetcher).toHaveBeenCalledTimes(1)
    await writeFile(install.binary, bytes.toUpperCase())
    expect(await install.verifiedPath()).toBeNull()
    expect((await install.status()).phase).toBe('idle')
  })
  it('never runs an unverified download or publishes a tool whose runtime probe failed', async () => {
    const deps = options()
    const install = new ManagedYtdlp(deps)
    deps.fetcher.mockResolvedValueOnce(new Response(bytes.toUpperCase()))
    expect(await install.install(deps.fetcher)).toMatchObject({
      phase: 'failed',
      error: 'verification',
    })
    expect(deps.probeVersion).not.toHaveBeenCalled()
    deps.probeVersion.mockResolvedValue(null)
    expect(await install.install(deps.fetcher)).toMatchObject({
      phase: 'failed',
      error: 'verification',
    })
    expect(await readFile(install.binary).catch(() => null)).toBeNull()
  })
  it('checks runtime availability before contacting the release server', async () => {
    const deps = options()
    deps.prepareRuntime.mockResolvedValue(false)
    expect(await new ManagedYtdlp(deps).install(deps.fetcher)).toMatchObject({
      phase: 'failed',
      error: 'python-unavailable',
    })
    expect(deps.fetcher).not.toHaveBeenCalled()
  })
  it('cancels the in-flight request and permits a fresh retry', async () => {
    const deps = options()
    const started = Promise.withResolvers<void>()
    deps.fetcher.mockImplementationOnce(async (_url, init) => {
      started.resolve()
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('cancelled')),
          { once: true }
        )
      })
    })
    const install = new ManagedYtdlp(deps)
    const operation = install.install(deps.fetcher)
    await started.promise
    install.cancel()
    expect(await operation).toMatchObject({ phase: 'cancelled', error: null })
    expect(deps.probeVersion).not.toHaveBeenCalled()
    expect((await install.install(deps.fetcher)).phase).toBe('installed')
  })
})
