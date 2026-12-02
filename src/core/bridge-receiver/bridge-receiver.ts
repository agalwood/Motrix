import type { BridgeEventBus } from '@core/bridge/bridge-event-bus'
import { IdempotencyCache } from '@core/bridge/idempotency-cache'
import type { MdxpSessionContext } from '@core/bridge/mdxp-session-context'
import {
  isStoreExcludedSubmission,
  isStoreExtension,
} from '@core/bridge/store-media-policy'
import type { SegmentAria2 } from '@core/download/segment-downloader'
import { newTaskId } from '@core/lib/ids'
import { fetchManifest } from '@core/media/manifest-fetcher'
import { createPageTransfers } from '@core/media/page-transfers'
import type {
  DirectResolution,
  MediaResolver,
} from '@core/media/ytdlp/media-resolver'
import { parseQualityHint } from '@core/media/ytdlp/quality-hint'
import type { ResolvedHls } from '@core/plugin/resolve-to-hls'
import type { MediaTaskCoordinator } from '@core/task/media-task-coordinator'
import { admitHttpSource } from '@core/task/source-admission'
import type { TaskManager } from '@core/task/task-manager'
import {
  type DownloadSubmitParams,
  ErrorCodes,
  makeMdxpError,
} from '@motrix/mdxp'
import { classifyMediaUrl, isYouTubeUrl } from '@shared/lib/media-url'
import { clientKey } from '@shared/protocol/bridge'
import { Events } from '@shared/protocol/events'
import type { DownloadTask } from '@shared/types/task'
import type { TaskActivityRecorder } from '@shared/types/task-activity'
import type { BridgeErrorCode } from './errors'
import { BridgeReceiverError } from './errors'
import { mediaRequestHeaders, stripHopByHopHeaders } from './header-replay'
import { DirectPipeline } from './pipelines/direct-pipeline'
import { HlsDashPipeline } from './pipelines/hls-dash-pipeline'
import { MagnetPipeline } from './pipelines/magnet-pipeline'
import {
  ensureMediaExtension,
  ensureMp3Extension,
} from './pipelines/media-final-name'
import { MuxPipeline } from './pipelines/mux-pipeline'
import {
  dispatchTaskUpdates,
  type TaskNotificationSink,
} from './progress-mapping'
import { ProgressPublisher } from './progress-publisher'
import {
  type AdaptedDirect,
  type AdaptedMux,
  type AdapterDeps,
  SubmitDownloadAdapter,
  sanitizeFilename,
} from './submit-download-adapter'

/**
 * Point an adapted direct submit at a resolved single-stream media URL.
 *
 * The submitted URL is a page or an expired CDN link; the resolver hands back
 * the stream URL plus the headers the CDN checks (Referer, User-Agent).
 * Resolved headers are written first so any header the extension already sent
 * keeps priority. Returns the input unchanged when there is nothing to swap.
 */
function rewriteDirectAdapted(
  adapted: Extract<
    Awaited<ReturnType<SubmitDownloadAdapter['adapt']>>,
    { kind: 'direct' }
  >,
  resolved: DirectResolution
): typeof adapted {
  const resolvedUrl = admitHttpSource(resolved.url)
  if (resolvedUrl === adapted.primaryUrl && !resolved.headers) return adapted
  const resolvedHeaders = resolved.headers
    ? stripHopByHopHeaders(resolved.headers)
    : {}
  const desired = resolved.filename
    ? sanitizeFilename(resolved.filename).trim()
    : ''
  const crossOrigin =
    new URL(adapted.primaryUrl).origin !== new URL(resolvedUrl).origin
  return {
    ...adapted,
    primaryUrl: resolvedUrl,
    // The direct pipeline uses pageUrl as the fallback Referer. Keep only the
    // origin when extraction handed the task to a different host.
    ...(crossOrigin && URL.canParse(adapted.pageUrl)
      ? { pageUrl: `${new URL(adapted.pageUrl).origin}/` }
      : {}),
    sanitizedHeaders: mediaRequestHeaders(
      adapted.primaryUrl,
      resolvedUrl,
      adapted.sanitizedHeaders,
      resolvedHeaders
    ),
    ...(crossOrigin ? { cookies: [] } : {}),
    ...(desired ? { finalName: desired, discoverFilename: undefined } : {}),
  }
}

/**
 * Serialize a list of Cookie objects (from @motrix/mdxp Resource.cookies) into
 * a ready-to-send Cookie header string: `name=value; name=value`.
 * Empty array → empty string. Caller should treat '' as "no cookies".
 */
export function serializeCookieHeader(
  cookies: ReadonlyArray<{ name: string; value: string }>
): string {
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ')
}

export interface BridgeReceiverDeps {
  sharedMedia?: import('@core/media/page-transfers').PageTransfers
  mediaMetaStore: ConstructorParameters<
    typeof MediaTaskCoordinator
  >[0]['mediaMetaStore']
  getDefaultSaveDir: AdapterDeps['getDefaultSaveDir']
  resolveSaveDir?: AdapterDeps['resolveSaveDir']
  recordDirectory?: (path: string) => Promise<unknown>
  pickName: AdapterDeps['pickName']
  createTask: ConstructorParameters<typeof DirectPipeline>[0]['createTask']
  removeTask: ConstructorParameters<typeof DirectPipeline>[0]['removeTask']
  submitMagnetForFileSelection: ConstructorParameters<
    typeof MagnetPipeline
  >[0]['submitMagnetForFileSelection']
  isMagnetFileSelectionEnabled: ConstructorParameters<
    typeof MagnetPipeline
  >[0]['isMagnetFileSelectionEnabled']
  eventBus: {
    on(event: string, listener: (payload: unknown) => void): unknown
    off(event: string, listener: (payload: unknown) => void): unknown
    emit?(event: string, payload: unknown): void
  }
  bridgeBus: BridgeEventBus
  localize: (code: BridgeErrorCode) => string
  /** Static fallback for shells without a live FFmpeg resolver. */
  ffmpegBinaryPath: string | null
  /**
   * Live resolver used before accepting media and immediately before muxing.
   * Providing it enables the pipeline even if FFmpeg is absent at startup.
   * Defaults to the startup path for shells/tests without dynamic resolution.
   */
  resolveFfmpegBinaryPath?: () => Promise<string | null>
  taskManager: TaskManager
  activityRecorder: TaskActivityRecorder
  /** Coalesced / immediate TaskUpdated publication (TaskUpdatePublisher),
   *  threaded into the MediaTaskCoordinator this receiver constructs. */
  publishTaskUpdate: () => void
  publishTaskUpdateNow: () => void
  segmentAria2: SegmentAria2
  tmpRoot: string
  /**
   * Durable-save hook for the media coordinator's completion flip (media
   * tasks bypass the aria2 poll loop's transition saves). Wired to the main
   * shell's persistTask; optional so tests and the Node shell can omit it.
   */
  persistTask: (task: DownloadTask) => Promise<void>
  /**
   * Persist a media task and (when non-null) its terminal occurrence in a
   * single durable transaction — used INSTEAD OF `persistTask` whenever a
   * status transition qualifies for one. Optional; absence degrades to
   * plain `persistTask`.
   */
  persistTaskWithOccurrence?: ConstructorParameters<
    typeof MediaTaskCoordinator
  >[0]['persistTaskWithOccurrence']
  /** Delivers a just-committed terminal occurrence to in-process consumers. */
  occurrenceDispatcher?: ConstructorParameters<
    typeof MediaTaskCoordinator
  >[0]['occurrenceDispatcher']
  /**
   * Inspector Activity parent-row barrier for coordinator-owned media tasks.
   * The task must not enter TaskManager until this resolves.
   */
  parentTaskCreated?: ConstructorParameters<
    typeof MediaTaskCoordinator
  >[0]['parentTaskCreated']
  /**
   * Exact post-durable lifecycle recorder for media status transitions.
   */
  recordTransition?: ConstructorParameters<
    typeof MediaTaskCoordinator
  >[0]['recordTransition']
  runTaskMutation?: ConstructorParameters<
    typeof MediaTaskCoordinator
  >[0]['runTaskMutation']
  /**
   * Optional override for manifest fetching. Defaults to the real fetchManifest.
   * Inject a stub in tests to avoid network calls.
   */
  fetchManifest?: (
    url: string,
    opts: { headers?: Record<string, string> }
  ) => Promise<string>
  /**
   * Optional submit-path pre-resolver. When present and the adapted URL is a
   * YouTube watch page or bilibili page, this is called before kind-routing.
   * If it returns a mux pair the direct submit is transparently re-routed to
   * the MuxPipeline. Absent or returning null → direct download proceeds.
   * An unavailable result rejects the submission before creating a task.
   * An optional cookieHeader (2nd arg) is forwarded when the submit carries
   * cookies (bilibili HD path). Omitted for YouTube and desktop submits.
   */
  resolveMedia?: MediaResolver
  /**
   * Optional startup gate awaited before any submit reaches a pipeline.
   * The bootstrap resolves it once engine start + SessionManager.restore()
   * have settled. Without it, a submit racing startup restore gets its
   * freshly-registered task wiped by restore's clear() and re-adopted as an
   * engine orphan: name keeps the `.motrix` placeholder, source flips to
   * 'user', sourceMeta is lost, and the taskId already acked to the
   * extension points at a task that no longer exists. Absent ⇒ no gate
   * (tests, Node shell back-compat).
   */
  waitForReady?: () => Promise<void>
}

/**
 * Entry point of subsystem ③. Implements SubmitDownloadHandler from
 * src/core/bridge/web-socket-bridge-server.ts:45 — synchronously returns
 * { taskId } so the server can ack the extension immediately. All
 * progress / completion / error events flow asynchronously via
 * BridgeEventBus.
 */
export class BridgeReceiver {
  private readonly adapter: SubmitDownloadAdapter
  private readonly direct: DirectPipeline
  private readonly magnet: MagnetPipeline
  private readonly publisher: ProgressPublisher
  private readonly hlsDash: HlsDashPipeline | undefined
  private readonly mux: MuxPipeline | undefined
  private readonly coordinator: MediaTaskCoordinator | undefined
  // Terminal-transition dedup for the WS push (same harness as the SSE source).
  private readonly terminalEmitted = new Map<string, string>()
  /**
   * In-flight and settled download/submit results keyed by
   * [authenticated installation key, idempotencyKey]. A retransmit of the same
   * logical submit (lost response, reconnect replay) awaits or receives the original
   * result instead of creating a duplicate task — dedup semantics live in
   * IdempotencyCache (failure eviction, settled-only capacity eviction).
   */
  private readonly submitsByKey = new IdempotencyCache<{
    taskId: string
    requestedSaveDir?: string
  }>()

  constructor(private readonly deps: BridgeReceiverDeps) {
    this.adapter = new SubmitDownloadAdapter({
      getDefaultSaveDir: deps.getDefaultSaveDir,
      resolveSaveDir: deps.resolveSaveDir,
      pickName: deps.pickName,
      mintTaskId: newTaskId,
    })
    this.direct = new DirectPipeline({
      createTask: deps.createTask,
      removeTask: deps.removeTask,
    })
    this.magnet = new MagnetPipeline({
      createTask: deps.createTask,
      removeTask: deps.removeTask,
      submitMagnetForFileSelection: deps.submitMagnetForFileSelection,
      isMagnetFileSelectionEnabled: deps.isMagnetFileSelectionEnabled,
    })
    this.publisher = new ProgressPublisher(deps.bridgeBus, deps.localize)

    if (deps.resolveFfmpegBinaryPath || deps.ffmpegBinaryPath !== null) {
      const resolveFfmpegBinaryPath =
        deps.resolveFfmpegBinaryPath ??
        (() => Promise.resolve(deps.ffmpegBinaryPath))
      const assertFfmpegAvailable = async () => {
        if (!(await resolveFfmpegBinaryPath())) {
          throw new BridgeReceiverError(
            'unsupported-kind',
            'ffmpeg is unavailable; configure it in Settings and retry'
          )
        }
      }
      const eventBusWithEmit = deps.eventBus as {
        on(event: string, listener: (payload: unknown) => void): unknown
        off(event: string, listener: (payload: unknown) => void): unknown
        emit(event: string, payload: unknown): void
      }
      const tmpRoot = deps.tmpRoot
      const coordinator =
        deps.sharedMedia?.coordinator ??
        createPageTransfers({
          mediaMetaStore: deps.mediaMetaStore,
          taskManager: deps.taskManager,
          activityRecorder: deps.activityRecorder,
          eventBus: eventBusWithEmit,
          publishTaskUpdate: deps.publishTaskUpdate,
          publishTaskUpdateNow: deps.publishTaskUpdateNow,
          resolveFfmpegBinaryPath,
          pickName: deps.pickName,
          persist: deps.persistTask,
          persistTaskWithOccurrence: deps.persistTaskWithOccurrence,
          occurrenceDispatcher: deps.occurrenceDispatcher,
          parentTaskCreated: deps.parentTaskCreated,
          recordTransition: deps.recordTransition,
          runTaskMutation: deps.runTaskMutation,
          segmentAria2: deps.segmentAria2,
          tmpRoot,
        }).coordinator
      this.coordinator = coordinator
      const resolvedFetchManifest = deps.fetchManifest ?? fetchManifest
      this.hlsDash =
        deps.sharedMedia?.hls ??
        new HlsDashPipeline({
          fetchManifest: resolvedFetchManifest,
          coordinator,
          assertFfmpegAvailable,
        })
      this.mux = new MuxPipeline({ coordinator, assertFfmpegAvailable })
    }
  }

  /**
   * Read-only access to the shared MuxPipeline. Used by the desktop
   * Add-Task path (main/index.ts createDeps) to reuse the same
   * coordinator/mux-pipeline instance — avoids the SP-1 phantom-task
   * bug that would arise from constructing a second coordinator.
   * Undefined only when this shell provides no media runtime. Availability
   * is checked from the live resolver on every dispatch.
   */
  get muxPipeline(): MuxPipeline | undefined {
    return this.mux
  }

  async isMuxAvailable(): Promise<boolean> {
    if (!this.mux) return false
    return this.mux.isAvailable()
  }

  get hlsPipeline(): HlsDashPipeline | undefined {
    return this.hlsDash
  }

  pauseMedia(
    taskId: string,
    pauseGid: (gid: string) => Promise<void>
  ): Promise<boolean> {
    return this.coordinator?.pause(taskId, pauseGid) ?? Promise.resolve(false)
  }

  resumeMedia(
    taskId: string,
    resumeGid: (gid: string) => Promise<void>
  ): Promise<boolean> {
    return this.coordinator?.resume(taskId, resumeGid) ?? Promise.resolve(false)
  }

  /**
   * Active aria2 segment gids for a coordinator-managed media task (kind
   * Mux/Hls). These ARE real aria2 gids — unlike the task's empty engineTaskId
   * — so pause/resume can act on them. Returns [] when the task is unknown, is
   * past the download phase, or this shell has no media runtime.
   */
  getMediaSegmentGids(taskId: string): string[] {
    return this.coordinator?.getActiveSegmentGids(taskId) ?? []
  }

  /** SubmitDownloadHandler: the bridge dispatcher injects this. */
  async handle(
    params: DownloadSubmitParams,
    ctx: MdxpSessionContext
  ): Promise<{ taskId: string }> {
    // download/submit is extension-only. The agent-facing gate already keeps a
    // cli off this method at the unary layer; this is the defense-in-depth
    // guard so the receiver never reads extensionId/browser off a cli identity.
    if (ctx.identity.kind !== 'extension') {
      throw makeMdxpError(
        ErrorCodes.CapabilityNotSupported,
        `download/submit is not available to ${ctx.identity.kind} clients`
      )
    }
    const identity = ctx.identity
    if (isStoreExtension(identity) && isStoreExcludedSubmission(params)) {
      throw makeMdxpError(
        ErrorCodes.CapabilityNotSupported,
        'Store extension does not support YouTube media'
      )
    }
    const sessionKey = ctx.sessionKey ?? clientKey(identity)
    const key = params.idempotencyKey
    if (!key) return this.dispatchSubmit(params, identity, sessionKey)

    const result = await this.submitsByKey.run(
      JSON.stringify([sessionKey, key]),
      async () => ({
        ...(await this.dispatchSubmit(params, identity, sessionKey)),
        requestedSaveDir: params.saveDir,
      })
    )
    if (result.requestedSaveDir !== params.saveDir) {
      throw makeMdxpError(
        ErrorCodes.InvalidParams,
        'Submission key was already used with another directory'
      )
    }
    return { taskId: result.taskId }
  }

  private async dispatchSubmit(
    params: DownloadSubmitParams,
    identity: Extract<MdxpSessionContext['identity'], { kind: 'extension' }>,
    sessionKey: string
  ): Promise<{ taskId: string }> {
    // Hold the submit until startup restore has settled (see the dep doc).
    // Awaited before adapt so even the name pick sees the
    // final on-disk state left by restore/recovery.
    if (this.deps.waitForReady) {
      await this.deps.waitForReady()
    }
    const adapted = await this.adapter.adapt(params, {
      extensionId: identity.extensionId,
      browser: identity.browser,
      sessionKey,
    })

    const result = await this.dispatchAdapted(adapted, params)
    // A history-write failure must never turn an accepted task into a retry.
    void Promise.resolve()
      .then(() => this.deps.recordDirectory?.(adapted.saveDir))
      .catch(() => {})
    return result
  }

  private async dispatchAdapted(
    adapted: Awaited<ReturnType<SubmitDownloadAdapter['adapt']>>,
    params: DownloadSubmitParams
  ): Promise<{ taskId: string }> {
    if (adapted.kind === 'hls' && this.deps.resolveMedia) {
      const cookies =
        serializeCookieHeader(
          params.selection.kind === 'hls'
            ? params.selection.primary.cookies
            : []
        ) || undefined
      const resolved = await this.deps.resolveMedia(
        adapted.manifestUrl,
        cookies,
        { sourceKind: 'hls' }
      )
      if (resolved?.kind === 'unavailable')
        throw makeMdxpError(
          ErrorCodes.CapabilityNotSupported,
          resolved.message,
          { retryable: true }
        )
      if (resolved?.kind === 'hls')
        return this.dispatchResolvedHls(adapted, resolved)
    }

    // Submit-path pre-resolve: if the adapted result is a direct download and
    // a resolveMedia factory is wired (bootstrap only), call it. On a non-null
    // mux pair the direct submit is transparently re-routed to MuxPipeline.
    // A declined URL proceeds as direct; an identified media page cannot.
    //
    // Cookie handoff (bilibili HD): when the extension submits a direct download
    // with cookies (e.g. SESSDATA for bilibili), serialize them into a Cookie
    // header string and pass it as the 2nd arg to resolveMedia. The resolver
    // attaches the header ONLY to api.bilibili.com calls — never to CDN URLs.
    //
    // Quality selection: the grab overlay's picked format rides the existing
    // meta.qualityLabel field ('1080p', 'mp3'). A recognized hint means the
    // client chose from THIS url's own format list, so an unresolvable URL
    // must abort with a retriable capability error — falling through would
    // download the page document instead of the media.
    const qualityHint =
      adapted.kind === 'direct'
        ? parseQualityHint(params.meta.qualityLabel)
        : undefined
    // Older grabbers used auto for page selections as well as captured resources.
    const pageIntent =
      adapted.kind === 'direct' &&
      (params.meta.qualityLabel === 'page-auto' ||
        (params.meta.qualityLabel === 'auto' &&
          isYouTubeUrl(adapted.primaryUrl) &&
          adapted.primaryUrl === params.source.pageUrl &&
          classifyMediaUrl(adapted.primaryUrl) === 'video-page'))
    if ((qualityHint || pageIntent) && !this.deps.resolveMedia) {
      throw new BridgeReceiverError(
        'unsupported-kind',
        'quality selection requires the media resolver'
      )
    }
    if (adapted.kind === 'direct' && this.deps.resolveMedia) {
      const rawCookies =
        params.selection.kind === 'direct'
          ? params.selection.primary.cookies
          : []
      const serialized = serializeCookieHeader(rawCookies)
      const cookieHeader = serialized || undefined
      const resolved = await this.deps.resolveMedia(
        adapted.primaryUrl,
        cookieHeader,
        qualityHint
          ? { qualityHint }
          : pageIntent
            ? { pageIntent: true }
            : undefined
      )
      if (resolved?.kind === 'hls')
        return this.dispatchResolvedHls(adapted, resolved)
      if (resolved?.kind === 'unavailable') {
        // Extensions recognize this rejection as occurring before task creation.
        throw makeMdxpError(
          ErrorCodes.CapabilityNotSupported,
          resolved.message,
          {
            retryable: true,
          }
        )
      }
      if (!resolved && (qualityHint || pageIntent)) {
        throw new BridgeReceiverError(
          'unsupported-kind',
          'requested quality is unavailable for this url'
        )
      }
      if (qualityHint?.audioOnly && resolved?.kind === 'direct') {
        return this.dispatchAudioExtract(adapted, resolved)
      }
      const rewritten =
        resolved?.kind === 'direct'
          ? rewriteDirectAdapted(adapted, resolved)
          : adapted
      const m = resolved?.kind === 'mux' ? resolved : null
      if (m) {
        if (!this.mux) {
          throw new BridgeReceiverError(
            'unsupported-kind',
            'ffmpeg unavailable — mux pipeline not active'
          )
        }
        // Prefer the resolver's human title over the URL-derived name (a bvid
        // like BV1xxx is meaningless). Sanitize, append the container
        // extension, THEN dedup — the pick must run on the on-disk name.
        const titleBase = m.title ? sanitizeFilename(m.title).trim() : ''
        const finalName = titleBase
          ? await this.deps.pickName(
              adapted.saveDir,
              ensureMediaExtension(titleBase, m.container)
            )
          : adapted.finalName
        const durationSec = m.durationSec ?? adapted.sourceMeta.durationSec
        const muxAdapted: AdaptedMux = {
          kind: 'mux',
          taskId: adapted.taskId,
          saveDir: adapted.saveDir,
          finalName,
          videoUrl: admitHttpSource(m.videoUrl),
          audioUrl: admitHttpSource(m.audioUrl),
          sanitizedHeaders: m.headers
            ? stripHopByHopHeaders(m.headers)
            : mediaRequestHeaders(
                adapted.primaryUrl,
                m.audioUrl,
                mediaRequestHeaders(
                  adapted.primaryUrl,
                  m.videoUrl,
                  adapted.sanitizedHeaders
                )
              ),
          container: m.container,
          sourceMeta: adapted.sourceMeta,
          ...(durationSec != null ? { durationSec } : {}),
        }
        return this.mux.dispatch(muxAdapted)
      }
      if (rewritten !== adapted) {
        return this.direct.dispatch(rewritten)
      }
    }

    if (adapted.kind === 'magnet') {
      return this.magnet.dispatch(adapted)
    }
    if (adapted.kind === 'hls' || adapted.kind === 'dash') {
      if (!this.hlsDash) {
        throw new BridgeReceiverError(
          'unsupported-kind',
          'ffmpeg unavailable — hls/dash pipeline not active'
        )
      }
      return this.hlsDash.dispatch(adapted)
    }
    if (adapted.kind === 'mux') {
      if (!this.mux) {
        throw new BridgeReceiverError(
          'unsupported-kind',
          'ffmpeg unavailable — mux pipeline not active'
        )
      }
      return this.mux.dispatch(adapted)
    }
    return this.direct.dispatch(adapted)
  }

  private async dispatchResolvedHls(
    adapted: Extract<
      Awaited<ReturnType<SubmitDownloadAdapter['adapt']>>,
      { kind: 'direct' | 'hls' }
    >,
    resolved: ResolvedHls
  ): Promise<{ taskId: string }> {
    if (!this.hlsDash)
      throw new BridgeReceiverError(
        'unsupported-kind',
        'HLS pipeline is unavailable'
      )
    const titleBase = resolved.title
      ? sanitizeFilename(resolved.title).trim()
      : ''
    const finalName = titleBase
      ? await this.deps.pickName(
          adapted.saveDir,
          ensureMediaExtension(titleBase, resolved.container)
        )
      : adapted.finalName
    return this.hlsDash.dispatchResolved({
      taskId: adapted.taskId,
      saveDir: adapted.saveDir,
      finalName,
      sourceMeta: adapted.sourceMeta,
      resolved,
    })
  }

  /**
   * Route an `mp3` quality selection: the resolver handed back a single
   * best-audio stream, which downloads through the media coordinator like
   * any other single-segment job and is re-encoded to `.mp3` in the mux
   * phase. The output name prefers the resolver's title (the page URL /
   * suggested filename rarely names audio) and is deduplicated on disk
   * before dispatch, exactly like the mux path.
   */
  private async dispatchAudioExtract(
    adapted: AdaptedDirect,
    resolved: DirectResolution
  ): Promise<{ taskId: string }> {
    if (!this.mux) {
      throw new BridgeReceiverError(
        'unsupported-kind',
        'ffmpeg unavailable — mp3 extraction not active'
      )
    }
    const titleBase = resolved.title
      ? sanitizeFilename(resolved.title).trim()
      : ''
    const finalName = await this.deps.pickName(
      adapted.saveDir,
      ensureMp3Extension(titleBase || adapted.finalName)
    )
    const durationSec = resolved.durationSec ?? adapted.sourceMeta.durationSec
    return this.mux.dispatchExtract({
      taskId: adapted.taskId,
      saveDir: adapted.saveDir,
      finalName,
      audioUrl: admitHttpSource(resolved.url),
      sanitizedHeaders: resolved.headers
        ? stripHopByHopHeaders(resolved.headers)
        : adapted.sanitizedHeaders,
      sourceMeta: adapted.sourceMeta,
      ...(durationSec != null ? { durationSec } : {}),
    })
  }

  private readonly sink: TaskNotificationSink = {
    onProgress: (task) => this.publisher.onTaskUpdated(task),
    onCompleted: (task) => this.publisher.onTaskCompleted(task),
    onError: (task, code) => this.publisher.onTaskFailed(task, code),
  }

  // Stored so stop() can unsubscribe the exact reference.
  private readonly handleTaskUpdated = (payload: unknown): void => {
    if (!Array.isArray(payload)) return
    dispatchTaskUpdates(
      payload as DownloadTask[],
      this.terminalEmitted,
      this.sink
    )
  }

  /**
   * Subscribe to the core EventBus. The only reliable task signal is
   * `Events.TaskUpdated`, which carries the FULL task list each poll tick
   * (TaskCompleted/TaskFailed are never emitted on the core bus). So iterate the
   * array through the shared `dispatchTaskUpdates` harness — it emits progress
   * per task and DERIVES completed/error from terminal status (deduped) — and
   * let `ProgressPublisher` apply the `source==='bridge'` filter + per-session
   * routing. Same derivation the SSE firehose uses.
   */
  start(): void {
    this.deps.eventBus.on(Events.TaskUpdated, this.handleTaskUpdated)
  }

  /**
   * Unsubscribe from the core EventBus. Called from the bootstrap shutdown so a
   * re-enabled bridge doesn't leak this (now dead) receiver instance — the core
   * EventBus is a process-lifetime singleton.
   */
  stop(): void {
    this.deps.eventBus.off(Events.TaskUpdated, this.handleTaskUpdated)
    this.terminalEmitted.clear()
  }

  /**
   * Stop publishing and cancel/drain every coordinator-owned media run.
   * Direct/aria2 downloads remain owned by the engine lifecycle; only the
   * long-lived HLS/DASH/mux processes created by this receiver are joined here.
   */
  async stopAndDrain(): Promise<void> {
    this.stop()
    if (!this.deps.sharedMedia) await this.coordinator?.stopAndDrain()
  }

  /** Extension-initiated cancel. `taskId` is the MDXP public id
   *  (== DownloadTask.id), not an aria2 gid. The receiver does not know
   *  which subsystem owns the task, so both the direct pipeline and the
   *  media coordinator are tried defensively; not-found is silently swallowed. */
  async cancel(taskId: string): Promise<void> {
    await Promise.allSettled([
      this.direct.cancel(taskId),
      this.coordinator?.cancel(taskId),
    ])
  }

  /**
   * Tear down ONLY a coordinator-managed media task's in-flight run (segment
   * downloaders + ffmpeg + temp dir). No-op once the run has finished. Unlike
   * cancel(), this deliberately does NOT touch the DirectPipeline:
   * DirectPipeline.cancel routes back into removeTask, and this method is
   * invoked FROM removeTask's media-teardown branch — going through cancel()
   * would recurse (removeTask → cancelMedia → direct.cancel → removeTask → …).
   */
  async cancelMedia(taskId: string): Promise<void> {
    await this.coordinator?.cancel(taskId)
  }

  /**
   * On startup, revive any bridge-sourced state that survives a restart.
   * v1.0 needs nothing here: the aria2 session resumes in-flight tasks and
   * start() arms the EventBus subscriptions. Kept as the v1.1+ hook for
   * HLS / mux segment revival.
   */
  async restoreInflight(): Promise<void> {}
}
