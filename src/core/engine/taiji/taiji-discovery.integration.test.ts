import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { encode } from '@motrix/torrent'
import { startMetadataPeer } from '@test-utils/metadata-peer'
import { binary, listen, start } from '@test-utils/taiji'
import { expect, it } from 'vitest'

it.skipIf(!existsSync(binary)).for([false, true])(
  'edits discovery live, isolates globals and restores the override before releasing the queue (private=%s)',
  { timeout: 20000 },
  async (isPrivate) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'motrix-discovery-'))
    const peer = await startMetadataPeer(
      Buffer.from(
        encode({
          name: 'metadata.bin',
          length: 512,
          'piece length': 16384,
          pieces: createHash('sha1').update(Buffer.alloc(512, 9)).digest(),
          private: isPrivate ? 1 : 0,
        })
      )
    )
    const hits: string[] = []
    const tracker = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (
        url.searchParams.has('info_hash') &&
        url.searchParams.get('event') !== 'stopped'
      )
        hits.push(url.pathname)
      response.end(
        encode({
          interval: 3600,
          peers:
            url.pathname === '/gateway'
              ? Buffer.from([127, 0, 0, 1, peer.port >> 8, peer.port & 255])
              : Buffer.alloc(0),
        })
      )
    })
    let engine: Awaited<ReturnType<typeof start>> | undefined
    try {
      const port = await listen(tracker)
      const base = `http://127.0.0.1:${port}`
      const original = `${base}/original`
      const replacement = `${base}/replacement`
      engine = await start(directory)
      expect(
        (await engine.rpc.getNativeCapabilities()).rpcExtensions
      ).toContain('taiji.setMagnetTrackers')
      await engine.rpc.changeGlobalOption({ 'bt-tracker': `${base}/ambient` })
      const gid = await engine.adapter.fetchMagnetMetadata({
        uri:
          'magnet:?xt=urn:btih:' +
          peer.hash +
          '&tr=' +
          encodeURIComponent(original),
        saveDir: directory,
      })
      await expect
        .poll(
          async () =>
            (await engine?.adapter.getMagnetResolution(gid))?.discovery?.empty
        )
        .toBe(1)
      const first = await engine.adapter.getMagnetResolution(gid)
      expect(first?.trackerRevision).toBe(0)
      expect(await engine.adapter.getMagnetTrackers(gid)).toEqual([original])
      expect(hits).toEqual(['/original'])
      expect(await engine.adapter.getTrackerReports(gid)).toEqual([
        { url: original, status: 'working' },
      ])
      const edit = {
        taskId: 'fixture',
        engineGid: gid,
        trackers: [replacement],
        attemptId: first!.attemptId,
        trackerRevision: 0,
      }
      await engine.adapter.setMagnetTrackers(edit)
      await expect.poll(() => hits).toContain('/replacement')
      expect((await engine.adapter.getMagnetResolution(gid))?.attemptId).toBe(
        edit.attemptId
      )
      await expect(
        engine.adapter.setMagnetTrackers({ ...edit, trackers: [original] })
      ).rejects.toThrow()
      await engine.rpc.pause(gid)
      await expect
        .poll(async () => (await engine!.rpc.tellStatus(gid)).status)
        .toBe('paused')
      await engine.rpc.saveSession()
      await engine.close()
      hits.length = 0
      engine = await start(directory, true)
      const page = await engine.rpc.listStartupTasks()
      expect(page.tasks).toContainEqual({ gid, resume: false })
      expect(await engine.adapter.getMagnetTrackers(gid)).toEqual([replacement])
      expect(hits).toEqual([])
      await engine.rpc.releaseStartupTasks(page.sessionId, [gid])
      await engine.rpc.unpause(gid)
      await expect.poll(() => hits).toContain('/replacement')
      const resumed = await engine.adapter.getMagnetResolution(gid)
      expect(resumed?.trackerRevision).toBe(1)
      await expect(
        engine.adapter.setMagnetTrackers({
          ...edit,
          trackerRevision: 1,
          trackers: [original],
        })
      ).rejects.toThrow()
      await engine.adapter.setMagnetTrackers({
        ...edit,
        attemptId: resumed!.attemptId,
        trackerRevision: 1,
        trackers: [replacement, `${base}/gateway`],
      })
      await expect
        .poll(
          async () => (await engine!.adapter.getMagnetResolution(gid))?.state,
          { timeout: 5000 }
        )
        .toBe('ready')
      expect(hits).toEqual(['/replacement', '/gateway'])
      const meta = await engine.adapter.getTorrentMetadata(gid)
      expect(meta.manifest.isPrivate).toBe(isPrivate)
      expect(meta.awaitingSelection).toBe(true)
      const artifact = Buffer.from(meta.data, 'base64')
      expect(artifact.includes(original)).toBe(true)
      expect(artifact.includes('/gateway')).toBe(false)
      expect(artifact.includes('/replacement')).toBe(false)
      expect(peer.payloadRequests()).toEqual([])
      await expect(engine.adapter.setMagnetTrackers(edit)).rejects.toThrow()
      const missing =
        'magnet:?xt=urn:btih:1234567890abcdef1234567890abcdef12345678'
      const unavailable = await engine.adapter.fetchMagnetMetadata({
        uri: missing,
        saveDir: directory,
      })
      await expect
        .poll(
          async () =>
            (await engine!.adapter.getMagnetResolution(unavailable))?.noSources
        )
        .toBe(true)
      await expect
        .poll(async () => (await engine!.rpc.tellStatus(unavailable)).status)
        .toBe('error')
      await engine.rpc.removeDownloadResult(unavailable)
      const next = await engine.adapter.fetchMagnetMetadata({
        uri: missing,
        saveDir: directory,
        discoveryTrackers: [replacement],
      })
      expect(await engine.adapter.getMagnetTrackers(next)).toEqual([
        replacement,
      ])
      await engine.adapter.removeTask(next)
    } finally {
      await engine?.close()
      tracker.closeAllConnections()
      tracker.close()
      await peer.close()
      await rm(directory, { recursive: true, force: true })
    }
  }
)
