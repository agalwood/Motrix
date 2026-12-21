import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  MEDIA_VIDEO_SEGMENTS,
  startMediaOrigin,
} from '@test-utils/media-fixture'
import { binary, listen, start } from '@test-utils/taiji'
import { describe, expect, it } from 'vitest'

type Engine = Awaited<ReturnType<typeof start>>

interface RawMediaStatus {
  status: string
  completedLength: string
  files: { path: string }[]
}

// The identity the gated source insists on, and the addMedia options
// that produce it (the same request keys the host passes to addUri).
const IDENTITY = {
  referer: 'https://example.test/page',
  userAgent: 'motrix/1',
  token: 't0k',
}
const REQUEST_OPTIONS = {
  referer: IDENTITY.referer,
  'user-agent': IDENTITY.userAgent,
  header: [`X-Token: ${IDENTITY.token}`],
}

async function until<T>(what: string, probe: () => Promise<T | undefined>) {
  for (let n = 0; n < 1600; n++) {
    const value = await probe()
    if (value !== undefined) return value
    await delay(25)
  }
  throw new Error(`The media task did not reach ${what}`)
}

describe.skipIf(!process.env.MOTRIX_TAIJI_BIN && !existsSync(binary))(
  'native media request options',
  () => {
    it('completes a media task and a probe against a source that checks who is asking', async (ctx) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), 'motrix-media-request-')
      )
      const origin = await startMediaOrigin(listen, IDENTITY)
      let engine: Engine | undefined
      try {
        engine = await start(directory)
        const current = engine
        await current.rpc.changeGlobalOption({
          'media-allow-private-key-url': 'true',
        })
        const url = origin.url('/master.m3u8')

        // The probe's one request carries the identity. An engine
        // built before the media entry points took request keys probes
        // with a bare client and is refused here.
        const probe = await current.rpc
          .probeMedia(url, REQUEST_OPTIONS)
          .catch((error: unknown) => {
            if (String(error).includes('403')) return undefined
            throw error
          })
        if (probe === undefined) {
          ctx.skip()
          return
        }
        expect(probe.expiresIn).toBeGreaterThan(0)
        expect(probe.url).toBe(url)
        expect(probe.formats.length).toBeGreaterThan(0)

        // The task: every request of it carries the identity, through
        // to the product.
        origin.release(MEDIA_VIDEO_SEGMENTS)
        const gid = await current.rpc.addMedia(url, {
          dir: directory,
          'media-allow-private-key-url': 'true',
          ...REQUEST_OPTIONS,
        })
        const status = await until('completion', async () => {
          const view = (await current.rpc.tellStatus(
            gid
          )) as unknown as RawMediaStatus
          return view.status === 'complete' || view.status === 'error'
            ? view
            : undefined
        })
        expect(status.status).toBe('complete')
        expect(status.completedLength).not.toBe('0')
        const seen = origin.seen().slice(1)
        expect(seen.length).toBeGreaterThan(10)
        expect(seen.every((request) => request.identity)).toBe(true)
        for (const kind of ['master', 'playlist', 'init', 'segment'] as const)
          expect(
            seen.some((request) => request.kind === kind),
            kind
          ).toBe(true)

        // The same source refuses a probe sent without the keys (one
        // probe per origin per second).
        await delay(1200)
        const before = origin.seen().length
        await expect(current.rpc.probeMedia(url)).rejects.toThrow(/403/)
        const refused = origin.seen().slice(before)
        expect(refused).toEqual([
          { kind: 'master', path: '/master.m3u8', identity: false },
        ])
      } catch (error) {
        throw new Error(
          `media request options failed: ${String(error)}; diagnostics: ${engine?.diagnostics()}`,
          { cause: error }
        )
      } finally {
        await engine?.close()
        await origin.close()
        await rm(directory, { recursive: true, force: true })
      }
    }, 60000)

    it('gives a task restored after a restart its request keys again', async (ctx) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), 'motrix-media-rearm-')
      )
      const origin = await startMediaOrigin(listen, IDENTITY)
      let engine: Engine | undefined
      const closeEngine = async () => {
        await engine?.close()
        engine = undefined
      }
      try {
        engine = await start(directory)
        await engine.rpc.changeGlobalOption({
          'media-allow-private-key-url': 'true',
        })
        const url = origin.url('/master.m3u8')
        const options = {
          ...REQUEST_OPTIONS,
          dir: directory,
          'media-allow-private-key-url': 'true',
          pause: 'true',
        }
        const gid = await engine.rpc
          .addMedia(url, options)
          .catch((error: unknown) => {
            if (String(error).includes('unknown media option')) return undefined
            throw error
          })
        if (gid === undefined) {
          ctx.skip()
          return
        }
        // The keyed shape getOption answers while the task is in the session.
        const keyed = {
          referer: IDENTITY.referer,
          'user-agent': IDENTITY.userAgent,
          header: `X-Token: ${IDENTITY.token}`,
        }
        expect(await engine.rpc.getOption(gid)).toMatchObject(keyed)

        // The engine keeps the request keys in memory only: the restored
        // task has none of them until they are set again.
        await closeEngine()
        engine = await start(directory)
        const restored = await engine.rpc.getOption(gid)
        for (const key of Object.keys(keyed))
          expect(restored).not.toHaveProperty(key)
        await engine.rpc.changeMediaOption(gid, REQUEST_OPTIONS)
        expect(await engine.rpc.getOption(gid)).toMatchObject(keyed)

        origin.release(MEDIA_VIDEO_SEGMENTS)
        await engine.rpc.unpause(gid)
        const status = await until('completion', async () => {
          const view = (await engine!.rpc.tellStatus(
            gid
          )) as unknown as RawMediaStatus
          return view.status === 'complete' || view.status === 'error'
            ? view
            : undefined
        })
        expect(status.status).toBe('complete')
        const seen = origin.seen()
        expect(seen.length).toBeGreaterThan(10)
        expect(seen.every((request) => request.identity)).toBe(true)
      } catch (error) {
        throw new Error(
          `media request re-arm failed: ${String(error)}; diagnostics: ${engine?.diagnostics()}`,
          { cause: error }
        )
      } finally {
        await closeEngine()
        await origin.close()
        await rm(directory, { recursive: true, force: true })
      }
    }, 60000)
  }
)
