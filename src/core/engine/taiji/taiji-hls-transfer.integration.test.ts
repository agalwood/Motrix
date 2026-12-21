import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { HlsDashPipeline } from '@core/bridge-receiver/pipelines/hls-dash-pipeline'
import { Aria2SegmentClient } from '@core/download/aria2-segment-client'
import { newTaskId } from '@core/lib/ids'
import { fetchManifest } from '@core/media/manifest-fetcher'
import { createPageTransfers } from '@core/media/page-transfers'
import { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import { MediaMetaStoreImpl } from '@core/task/media-meta-store'
import { TaskManager } from '@core/task/task-manager'
import { DEFAULT_ENGINE_SETTINGS } from '@shared/schemas/engine-settings'
import { TaskStatus } from '@shared/types/task'
import {
  MEDIA_VIDEO_SEGMENTS,
  startMediaOrigin,
} from '@test-utils/media-fixture'
import { binary, listen, start } from '@test-utils/taiji'
import { expect, it, vi } from 'vitest'
import { createTaijiHlsTransfer } from './taiji-hls-transfer'

it.skipIf(!existsSync(binary)).each(['complete', 'cancel'])(
  'keeps a single Motrix HLS parent through authenticated preview and %s',
  async (outcome) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'motrix-native-hls-'))
    const identity = {
      token: 'fixture-token',
      userAgent: 'Motrix-test',
      referer: 'https://example.test/watch',
    }
    const origin = await startMediaOrigin(listen, identity)
    const engine = await start(directory)
    const manager = new TaskManager()
    const taskId = newTaskId()
    const route = new AppliedDownloadProxyPolicy({ noProxy: '' })
    const { coordinator } = createPageTransfers({
      taskManager: manager,
      activityRecorder: {
        recordSubmitted: vi.fn(),
        recordDownloadCompleted: vi.fn(),
      },
      mediaMetaStore: new MediaMetaStoreImpl(path.join(directory, 'metadata')),
      eventBus: { emit: vi.fn() },
      publishTaskUpdate: vi.fn(),
      publishTaskUpdateNow: vi.fn(),
      persist: vi.fn(async () => {}),
      pickName: async (_, name) => name,
      segmentAria2: new Aria2SegmentClient(engine.rpc, engine.adapter),
      resolveFfmpegBinaryPath: async () => null,
      tmpRoot: path.join(directory, 'tmp'),
      makeHlsTransfer: createTaijiHlsTransfer(
        engine.rpc,
        route,
        () => DEFAULT_ENGINE_SETTINGS,
        () => engine.adapter.supportsMediaPreview()
      ),
    })
    try {
      await engine.rpc.changeGlobalOption({
        'media-allow-private-key-url': 'true',
      })
      const pipeline = new HlsDashPipeline({ coordinator, fetchManifest })
      origin.release(3)
      await pipeline.dispatch({
        taskId,
        kind: 'hls',
        saveDir: directory,
        finalName: 'Film.mp4',
        container: 'mp4',
        manifestUrl: origin.url('/master.m3u8'),
        sanitizedHeaders: {
          Referer: identity.referer,
          'User-Agent': identity.userAgent,
          'X-Token': identity.token,
        },
        sourceMeta: {
          kind: 'hls',
          extensionId: 'fixture',
          browser: 'chromium',
          sessionKey: 'fixture',
          pageUrl: identity.referer,
          pageTitle: 'Film',
          qualityLabel: 'HD',
          durationSec: null,
          submittedAt: Date.now(),
        },
      })
      const task = () => manager.getById(taskId)!
      await expect
        .poll(() => task().mediaProgress?.canPreview || task().errorMessage, {
          timeout: 10000,
        })
        .toBe(true)
      expect(manager.getAll()).toHaveLength(1)
      expect(task().instances[0].payload.nativeMediaGid).toBe(
        coordinator.getActiveSegmentGids(taskId)[0]
      )
      expect(task().downloadedBytes).toBeGreaterThan(0)
      expect(JSON.stringify(task())).not.toContain(identity.token)
      const [gid] = coordinator.getActiveSegmentGids(taskId)
      expect(gid).toMatch(/^[a-f0-9]{16}$/)
      if (outcome === 'complete') {
        await engine.adapter.pauseTask(gid)
        await expect
          .poll(async () => (await engine.rpc.tellStatus(gid)).status)
          .toBe('paused')
        await engine.adapter.resumeTask(gid)
        await expect
          .poll(async () => (await engine.rpc.tellStatus(gid)).status)
          .toBe('active')
      }
      const playlist = await coordinator.previewPlaylist(taskId)
      expect(await readFile(playlist!, 'utf8')).toContain('#EXTM3U')
      expect(await coordinator.previewPlaylist(newTaskId())).toBeNull()
      if (outcome === 'cancel') {
        await coordinator.cancel(taskId)
        expect(task().status).toBe(TaskStatus.Error)
        expect(existsSync(path.join(directory, 'Film.mp4'))).toBe(false)
      } else {
        origin.release(MEDIA_VIDEO_SEGMENTS)
        await expect
          .poll(() => task().status, { timeout: 10000 })
          .toBe(TaskStatus.Completed)
        const output = await readFile(path.join(directory, 'Film.mp4'))
        expect(output.toString('ascii', 4, 8)).toBe('ftyp')
        expect(existsSync(path.join(directory, 'Film.mp4.motrix'))).toBe(false)
      }
      expect(await coordinator.previewPlaylist(taskId)).toBeNull()
      expect(origin.seen().every((request) => request.identity)).toBe(true)
      await expect(engine.rpc.tellStatus(gid)).rejects.toThrow()
    } finally {
      origin.release(MEDIA_VIDEO_SEGMENTS)
      await coordinator.stopAndDrain()
      await engine.close()
      await origin.close()
      await rm(directory, { recursive: true, force: true })
    }
  },
  30000
)
