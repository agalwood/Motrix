import fs from 'node:fs'
import path from 'node:path'
import { getLogger } from '@core/logger'
import {
  executionEnvironment,
  killProcessTree,
} from '@core/media/ytdlp/ytdlp-execution'
import type { SpawnLike } from '@core/media/ytdlp/ytdlp-locator'
import {
  buildTerminalOccurrence,
  persistWithOccurrenceOrWarn,
  type TaskTransitionRecordInput,
  terminalSnapshotFromTask,
} from '@core/task/actions/shared'
import { setMediaProgress } from '@core/task/media-task-progress'
import type { OccurrenceDispatcher } from '@core/task/occurrences/occurrence-dispatcher'
import {
  applyTerminalStatusToTask,
  completeTaskAfterRename,
} from '@core/task/task-instance'
import type { TaskManager } from '@core/task/task-manager'
import type {
  MediaPhase,
  MediaProgressSnapshot,
} from '@shared/schemas/media-progress'
import {
  type DownloadTask,
  makeDownloadTask,
  type TaskInstance,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import type { TaskActivityRecorder } from '@shared/types/task-activity'
import type { TaskOccurrence } from '@shared/types/task-occurrence'
import { registerYtdlpDirectController } from './ytdlp-direct-registry'
import { cleanText, cleanYtDlpError } from './ytdlp-runner'

const log = getLogger('ytdlp-direct')
const TICK_MS = 1000

export interface YtdlpDirectJob {
  taskId: string
  exe: string
  ffmpegPath: string
  pageUrl: string
  /** yt-dlp -f value, for example "137+140" or "251". */
  formatSpec: string
  audioOnly: boolean
  mode: 'mp4' | 'webm'
  saveDir: string
  finalName: string
  expectedBytes: number
  /** Parallel pieces for chunked (HLS/DASH) streams: yt-dlp -N. */
  fragments?: number
  /** Audio rows: what yt-dlp converts to. Default opus. */
  audioFormat?: 'opus' | 'mp3'
  /** Proxy URL for yt-dlp. Not saved with the task; read again at each start. */
  proxy?: string
  rowId?: string
}

export interface YtdlpDirectDeps {
  taskManager: TaskManager
  activityRecorder: TaskActivityRecorder
  persistTask: (task: DownloadTask) => Promise<void>
  persistTaskWithOccurrence?: (
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ) => Promise<void>
  occurrenceDispatcher?: Pick<OccurrenceDispatcher, 'dispatch'>
  recordTransition?: (input: TaskTransitionRecordInput) => void | Promise<void>
  runTaskMutation?: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
  parentTaskCreated?: (
    task: DownloadTask,
    persistParent: () => void | Promise<void>
  ) => Promise<void>
  publishTaskUpdate: () => void
  publishTaskUpdateNow: () => void
  /** Runs yt-dlp. The same spawner the search uses. */
  spawn: SpawnLike
  /** Finds yt-dlp and ffmpeg again, for a resume after the app was restarted. */
  resolveTools: () => Promise<{
    exe: string
    ffmpegPath: string
    proxy?: string
  }>
}

interface RunState {
  child: ReturnType<SpawnLike> | null
  timer: NodeJS.Timeout | null
  cancelled: boolean
  finished: boolean
  paused: boolean
  /** Most bytes seen so far, kept across pause and resume so progress never goes back. */
  peak: number
  /** Resolves when the yt-dlp process has really ended. */
  closed: Promise<void>
  resolveClosed: () => void
  base: number
  lastDownloaded: number
  downloaded: number
  total: number
  speed: number
  eta: number
  /** Last speed sample: bytes seen and time. sampleBytes is -1 until bytes arrive. */
  sampleBytes: number
  sampleAt: number
  /** Chunked streams: bytes seen in the last few seconds, for an averaged speed. */
  samples: Array<{ at: number; bytes: number }>
  /** Chunked streams: bytes of the streams that are finished, and the current one. */
  streamBase: number
  streamMax: number
}

function newRun(peak: number): RunState {
  let resolveClosed: () => void = () => {}
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  return {
    child: null,
    timer: null,
    cancelled: false,
    finished: false,
    paused: false,
    peak,
    closed,
    resolveClosed,
    base: 0,
    lastDownloaded: 0,
    downloaded: 0,
    total: 0,
    speed: 0,
    eta: 0,
    sampleBytes: -1,
    sampleAt: 0,
    samples: [],
    streamBase: 0,
    streamMax: 0,
  }
}

/** One-part media snapshot: the screens read size and phase from here. */
function buildSnapshot(
  phase: MediaPhase,
  progress: number,
  totalBytes: number | null,
  outputBytes: number | null,
  progressUnknown = false
): MediaProgressSnapshot {
  const done = progress >= 1
  return {
    version: 1,
    phase,
    download: {
      progress,
      completedParts: done ? 1 : 0,
      totalParts: 1,
      totalBytes,
      ...(progressUnknown ? { progressUnknown: true } : {}),
    },
    muxProgress: null,
    outputBytes,
  }
}

const num = (s: string | undefined): number => {
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function parseProgress(line: string) {
  if (!line.startsWith('MTX ')) return null
  const [, d, t, te, sp, eta] = line.trim().split(/\s+/)
  return {
    downloaded: num(d),
    total: num(t) || num(te),
    speed: num(sp),
    eta: num(eta),
  }
}

function buildArgs(job: YtdlpDirectJob): string[] {
  const esc = (s: string) => s.replace(/%/g, '%%')
  const stem = job.finalName.replace(/\.[^.]+$/, '')
  const args = [
    // Same safe options as the search: no config files, plugins or cookies.
    '--ignore-config',
    '--no-config-locations',
    '--no-cookies',
    '--no-cookies-from-browser',
    '--no-cache-dir',
    '--no-plugin-dirs',
    '--no-remote-components',
    '--no-playlist',
    '--no-warnings',
    '--no-mtime',
    '--newline',
    '--progress-template',
    'download:MTX %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s',
    '-f',
    job.formatSpec,
    '--ffmpeg-location',
    job.ffmpegPath,
    // Explicitly empty disables HTTP_PROXY and similar from the system.
    '--proxy',
    job.proxy ?? '',
  ]
  // Chunked streams (HLS/DASH): download several pieces at the same time.
  if (job.fragments && job.fragments > 1) {
    args.push('-N', String(Math.min(job.fragments, 32)))
  }
  if (job.audioOnly) {
    const audioFormat = job.audioFormat ?? 'opus'
    args.push('-x', '--audio-format', audioFormat)
    if (audioFormat === 'mp3') args.push('--audio-quality', '0')
    args.push('-o', `${esc(path.join(job.saveDir, stem))}.%(ext)s`)
  } else {
    args.push(
      '--merge-output-format',
      job.mode,
      '-o',
      esc(path.join(job.saveDir, job.finalName))
    )
  }
  // The link goes through stdin, not the command line.
  args.push('--batch-file', '-')
  return args
}

/** The part of a job that is saved with the task, so a restart can rebuild it. */
type SavedJob = Omit<YtdlpDirectJob, 'taskId' | 'exe' | 'ffmpegPath' | 'proxy'>

function readSavedJob(task: DownloadTask): SavedJob | null {
  for (const instance of task.instances) {
    const raw = instance.payload?.ytdlpJob
    if (!raw || typeof raw !== 'object') continue
    const j = raw as Record<string, unknown>
    if (
      typeof j.pageUrl === 'string' &&
      typeof j.formatSpec === 'string' &&
      typeof j.saveDir === 'string' &&
      typeof j.finalName === 'string' &&
      (j.mode === 'mp4' || j.mode === 'webm')
    ) {
      return {
        pageUrl: j.pageUrl,
        formatSpec: j.formatSpec,
        audioOnly: j.audioOnly === true,
        mode: j.mode,
        saveDir: j.saveDir,
        finalName: j.finalName,
        expectedBytes:
          typeof j.expectedBytes === 'number' ? j.expectedBytes : 0,
        ...(typeof j.fragments === 'number' && j.fragments > 1
          ? { fragments: j.fragments }
          : {}),
        ...(j.audioFormat === 'mp3' || j.audioFormat === 'opus'
          ? { audioFormat: j.audioFormat }
          : {}),
        ...(typeof j.rowId === 'string' && j.rowId ? { rowId: j.rowId } : {}),
      }
    }
  }
  return null
}

export class YtdlpDirectCoordinator {
  private readonly running = new Map<string, RunState>()
  private readonly jobs = new Map<string, YtdlpDirectJob>()
  private readonly suspended = new Map<
    string,
    { job: YtdlpDirectJob; peak: number; closed: Promise<void> }
  >()
  private sweepTimer: NodeJS.Timeout | null = null

  constructor(private readonly deps: YtdlpDirectDeps) {
    registerYtdlpDirectController({
      pause: (id) => this.pause(id),
      resume: (id) => this.resume(id),
    })
  }

  async start(job: YtdlpDirectJob): Promise<{ taskId: string }> {
    const now = Date.now()
    const diskPath = path.join(job.saveDir, job.finalName)
    // The HlsSegment phase is where setMediaProgress keeps its saved snapshot,
    // so size and progress survive a restart. The payload marker tells the
    // action rules that this task has no engine handle (no pause).
    const instance: TaskInstance = {
      instanceId: `${job.taskId}-0`,
      motrixId: job.taskId,
      gid: null,
      phase: TaskInstancePhase.HlsSegment,
      status: TaskStatus.Downloading,
      progress: 0,
      totalBytes: job.expectedBytes,
      downloadedBytes: 0,
      uploadedBytes: 0,
      diskPath,
      transitionPhase: TransitionPhase.Idle,
      uris: [job.pageUrl],
      uriHash: null,
      payload: {
        ytdlpDirect: true,
        ytdlpJob: {
          pageUrl: job.pageUrl,
          formatSpec: job.formatSpec,
          audioOnly: job.audioOnly,
          mode: job.mode,
          saveDir: job.saveDir,
          finalName: job.finalName,
          expectedBytes: job.expectedBytes,
          ...(job.fragments ? { fragments: job.fragments } : {}),
          ...(job.audioFormat ? { audioFormat: job.audioFormat } : {}),
          ...(job.rowId ? { rowId: job.rowId } : {}),
        },
      },
      createdAt: now,
      updatedAt: now,
    }
    const task = makeDownloadTask({
      id: job.taskId,
      name: job.finalName,
      kind: TaskKind.Mux,
      type: TaskType.Http,
      status: TaskStatus.Downloading,
      saveDir: job.saveDir,
      createdAt: now,
      updatedAt: now,
      uris: [job.pageUrl],
      fileCount: 1,
      filename: job.finalName,
      finalName: job.finalName,
      finalPath: diskPath,
      diskPath,
      source: 'user',
      sourceMeta: null,
      instances: [instance],
    })
    setMediaProgress(
      task,
      buildSnapshot(
        'preparing',
        0,
        job.expectedBytes > 0 ? job.expectedBytes : null,
        null
      )
    )
    if (this.deps.parentTaskCreated) {
      await this.deps.parentTaskCreated(task, () => this.deps.persistTask(task))
    }
    const run = newRun(0)
    this.running.set(job.taskId, run)
    this.jobs.set(job.taskId, job)
    this.deps.taskManager.add(task)
    this.deps.activityRecorder.recordSubmitted({
      taskId: task.id,
      occurredAt: task.createdAt,
    })
    // Tell Activity the task is downloading now, so Active time and Average
    // speed count it (the engine path does the same).
    try {
      await this.deps.recordTransition?.({
        taskId: task.id,
        previousStatus: TaskStatus.Queued,
        nextStatus: TaskStatus.Downloading,
        occurredAt: now,
        monotonicAt: performance.now(),
        accuracy: 'exact',
        errorCode: task.errorCode,
        errorMessage: task.errorMessage,
        errorDetailKey: task.errorDetailKey,
        errorDetailParams: task.errorDetailParams,
        occurrenceId: null,
      })
    } catch (err) {
      log.error({ err, taskId: task.id }, 'yt-dlp start transition failed')
    }
    this.deps.publishTaskUpdateNow()
    this.launch(job, run)
    return { taskId: job.taskId }
  }

  /** Stop every running yt-dlp process (app quit). Partial files stay for the next start. */
  stopAll(): void {
    for (const run of this.running.values()) {
      run.paused = true
      if (run.timer) clearInterval(run.timer)
      if (run.child) {
        killProcessTree(run.child)
        try {
          run.child.kill()
        } catch {
          // already gone
        }
      }
    }
  }

  /** Stop yt-dlp but keep the partial files, so resume can continue from them. */
  async pause(taskId: string): Promise<boolean> {
    const run = this.running.get(taskId)
    const job = this.jobs.get(taskId)
    if (!run || !job || run.paused) return false
    run.paused = true
    if (run.timer) clearInterval(run.timer)
    this.running.delete(taskId)
    this.suspended.set(taskId, {
      job,
      peak: Math.max(run.downloaded, run.peak),
      closed: run.closed,
    })
    // Only killProcessTree: calling child.kill() right after it can end the parent
    // before taskkill finds its children, and yt-dlp keeps downloading.
    if (run.child) killProcessTree(run.child)
    this.startSweep()
    return true
  }

  /** Start yt-dlp again with the same command; it continues from the .part files. */
  async resume(taskId: string): Promise<boolean> {
    const entry = this.suspended.get(taskId)
    if (!entry) return this.resumeAfterRestart(taskId)
    this.suspended.delete(taskId)
    // The old process must be gone first, or it still holds the files.
    await Promise.race([
      entry.closed,
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ])
    const run = newRun(entry.peak)
    this.running.set(taskId, run)
    this.launch(entry.job, run)
    return true
  }

  /** The app was closed and opened again: rebuild the job from the task and start it. */
  private async resumeAfterRestart(taskId: string): Promise<boolean> {
    if (this.running.has(taskId)) return false
    const task = this.deps.taskManager.getById(taskId)
    if (!task || task.status !== TaskStatus.Paused) return false
    const saved = readSavedJob(task)
    if (!saved) return false
    const tools = await this.deps.resolveTools()
    const job: YtdlpDirectJob = { taskId, ...saved, ...tools }
    const download = task.mediaProgress?.download
    const total = download?.totalBytes ?? saved.expectedBytes
    const peak = Math.max(
      task.downloadedBytes || 0,
      Math.round((download?.progress ?? 0) * total)
    )
    const run = newRun(peak)
    this.running.set(taskId, run)
    this.jobs.set(taskId, job)
    this.launch(job, run)
    return true
  }

  /** A paused task that was removed leaves partial files: clean them up. */
  private startSweep(): void {
    if (this.sweepTimer) return
    this.sweepTimer = setInterval(() => {
      for (const [taskId, entry] of this.suspended) {
        if (this.deps.taskManager.getById(taskId)) continue
        this.suspended.delete(taskId)
        this.jobs.delete(taskId)
        void entry.closed.then(() => this.cleanupPartial(entry.job))
      }
      if (this.suspended.size === 0 && this.sweepTimer) {
        clearInterval(this.sweepTimer)
        this.sweepTimer = null
      }
    }, 3000)
  }

  private launch(job: YtdlpDirectJob, run: RunState): void {
    let stderr = ''
    let buffer = ''
    let child: ReturnType<SpawnLike>
    try {
      const args = buildArgs(job)
      child = this.deps.spawn(job.exe, args, {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        env: executionEnvironment(args),
      })
    } catch (error) {
      run.resolveClosed()
      void this.fail(job, run, cleanText((error as Error).message))
      return
    }
    run.child = child
    run.timer = setInterval(() => this.tick(job, run), TICK_MS)

    child.stdin?.on?.('error', () => {})
    child.stdin?.end(`${job.pageUrl}\n`)
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk)
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        // Chunked streams: yt-dlp prints "[download] Destination: ..." when a new
        // stream (video, then audio) starts. That is the only safe sign of a new
        // stream: with parallel pieces the byte counter and the piece number both
        // jump up and down, so they cannot tell it.
        if (
          job.fragments &&
          job.fragments > 1 &&
          line.startsWith('[download] Destination:')
        ) {
          run.streamBase += run.streamMax
          run.streamMax = 0
          continue
        }
        const p = parseProgress(line)
        if (!p) continue
        if (job.fragments && job.fragments > 1) {
          // Never count a dip of the counter as new bytes.
          run.streamMax = Math.max(run.streamMax, p.downloaded)
          run.downloaded = run.streamBase + run.streamMax
          run.speed = p.speed
          run.eta = p.eta
          continue
        }
        // A second stream starts from zero again: keep what the first one did.
        if (p.downloaded < run.lastDownloaded) run.base += run.lastDownloaded
        run.lastDownloaded = p.downloaded
        run.downloaded = run.base + p.downloaded
        run.total = p.total > 0 ? run.base + p.total : run.total
        run.speed = p.speed
        run.eta = p.eta
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-65536)
    })
    child.on('error', (error) => {
      if (run.paused) return
      void this.fail(job, run, cleanText(error.message))
    })
    child.on('close', (code) => {
      run.resolveClosed()
      void this.onClose(job, run, code, stderr)
    })
  }

  private tick(job: YtdlpDirectJob, run: RunState): void {
    const task = this.deps.taskManager.getById(job.taskId)
    if (!task) {
      // The user removed the task: stop yt-dlp and delete the partial files.
      run.cancelled = true
      if (run.timer) clearInterval(run.timer)
      if (run.child) killProcessTree(run.child)
      return
    }
    if (task.status !== TaskStatus.Downloading) return
    // After a resume yt-dlp may restart its counter; never show less than before.
    const downloaded = Math.max(run.downloaded, run.peak)
    run.peak = downloaded
    const chunked = Boolean(job.fragments && job.fragments > 1)
    const known = job.expectedBytes > 0 ? job.expectedBytes : run.total
    // No usable total, or the file is clearly bigger than the table said
    // (more than 2%): show no percent and no size, like the size column does.
    const sizeUnknown = known <= 0 || downloaded > known * 1.02
    const total = sizeUnknown ? 0 : Math.max(known, downloaded)
    const progress = total > 0 ? Math.min(0.99, downloaded / total) : 0
    setMediaProgress(
      task,
      buildSnapshot(
        downloaded > 0 ? 'downloading' : 'preparing',
        progress,
        total > 0 ? total : null,
        null,
        sizeUnknown && downloaded > 0
      )
    )
    // Real speed from the bytes seen since the last tick. yt-dlp's own speed
    // is smoothed, so it draws a slow ramp instead of the real shape.
    const nowMs = Date.now()
    let speed = 0
    if (chunked) {
      // yt-dlp reports bytes in bursts when it downloads pieces in parallel,
      // so a one-second speed jumps between 0 and a huge number. Average the
      // last 6 seconds instead.
      if (run.downloaded > 0) {
        run.samples.push({ at: nowMs, bytes: run.downloaded })
        while (
          run.samples.length > 1 &&
          nowMs - (run.samples[0]?.at ?? nowMs) > 6000
        ) {
          run.samples.shift()
        }
        const first = run.samples[0]
        const seconds = first ? (nowMs - first.at) / 1000 : 0
        if (first && seconds >= 1 && run.downloaded > first.bytes) {
          speed = Math.round((run.downloaded - first.bytes) / seconds)
        }
      }
    } else if (run.sampleBytes < 0) {
      // Wait for the first bytes, so a resume does not count the old part.
      if (run.downloaded > 0) {
        run.sampleBytes = run.downloaded
        run.sampleAt = nowMs
      }
    } else {
      const seconds = (nowMs - run.sampleAt) / 1000
      const delta = run.downloaded - run.sampleBytes
      if (seconds > 0 && delta > 0) speed = Math.round(delta / seconds)
      run.sampleBytes = run.downloaded
      run.sampleAt = nowMs
    }
    run.speed = speed
    task.downloadedBytes = downloaded
    task.downloadSpeed = speed
    task.etaSeconds =
      speed > 0 && total > downloaded
        ? Math.round((total - downloaded) / speed)
        : 0
    task.connections = downloaded > 0 ? 1 : 0
    task.updatedAt = Date.now()
    this.deps.taskManager.set(job.taskId, task)
    this.deps.publishTaskUpdate()
  }

  private async onClose(
    job: YtdlpDirectJob,
    run: RunState,
    code: number | null,
    stderr: string
  ): Promise<void> {
    if (run.finished) return
    run.finished = true
    if (run.timer) clearInterval(run.timer)
    // A paused run keeps its partial files and must not touch the newer run.
    if (run.paused) return
    this.running.delete(job.taskId)
    this.jobs.delete(job.taskId)
    if (run.cancelled) {
      await this.cleanupPartial(job)
      return
    }
    if (code !== 0) {
      await this.fail(
        job,
        run,
        cleanText(cleanYtDlpError(stderr)) || `yt-dlp exited with code ${code}`
      )
      return
    }
    const finalPath = path.join(job.saveDir, job.finalName)
    let size = 0
    try {
      size = (await fs.promises.stat(finalPath)).size
    } catch {
      await this.fail(job, run, 'yt-dlp finished but the file is missing.')
      return
    }
    const completedAt = Date.now()
    await this.commit(
      job.taskId,
      (t) => {
        setMediaProgress(t, buildSnapshot('downloading', 1, size, size))
        t.downloadedBytes = size
        t.downloadSpeed = 0
        t.etaSeconds = 0
        t.connections = 0
        completeTaskAfterRename(
          t,
          finalPath,
          completedAt,
          this.deps.activityRecorder
        )
      },
      completedAt
    )
  }

  private async fail(
    job: YtdlpDirectJob,
    run: RunState,
    message: string
  ): Promise<void> {
    if (run.paused) return
    run.finished = true
    if (run.timer) clearInterval(run.timer)
    this.running.delete(job.taskId)
    this.jobs.delete(job.taskId)
    await this.cleanupPartial(job)
    await this.commit(
      job.taskId,
      (t) => {
        t.downloadSpeed = 0
        t.etaSeconds = 0
        t.connections = 0
        applyTerminalStatusToTask(t, TaskStatus.Error, {
          errorMessage: message,
        })
      },
      Date.now()
    )
  }

  private commit(
    taskId: string,
    mutate: (task: DownloadTask) => void,
    occurredAt: number
  ): Promise<boolean> {
    const run = () => this.commitSerialized(taskId, mutate, occurredAt)
    return this.deps.runTaskMutation
      ? this.deps.runTaskMutation([taskId], run)
      : run()
  }

  private async commitSerialized(
    taskId: string,
    mutate: (task: DownloadTask) => void,
    occurredAt: number
  ): Promise<boolean> {
    const previous = this.deps.taskManager.getById(taskId)
    if (!previous) return false
    const next = structuredClone(previous)
    mutate(next)
    next.updatedAt = Date.now()
    const occurrence = buildTerminalOccurrence(
      terminalSnapshotFromTask(next),
      previous.status,
      'media'
    )
    try {
      await persistWithOccurrenceOrWarn(
        { persistTaskWithOccurrence: this.deps.persistTaskWithOccurrence, log },
        next,
        occurrence,
        'ytdlpDirect',
        (t) => this.deps.persistTask(t)
      )
    } catch (err) {
      log.warn({ taskId, err }, 'persist after yt-dlp transition failed')
    }
    this.deps.taskManager.set(taskId, next)
    try {
      await this.deps.recordTransition?.({
        taskId,
        previousStatus: previous.status,
        nextStatus: next.status,
        occurredAt,
        monotonicAt: performance.now(),
        accuracy: 'exact',
        errorCode: next.errorCode,
        errorMessage: next.errorMessage,
        errorDetailKey: next.errorDetailKey,
        errorDetailParams: next.errorDetailParams,
        occurrenceId: occurrence?.occurrenceId ?? null,
      })
    } catch (err) {
      log.error({ err, taskId }, 'yt-dlp Activity transition recording failed')
    }
    this.deps.publishTaskUpdateNow()
    if (occurrence) await this.deps.occurrenceDispatcher?.dispatch(occurrence)
    return true
  }

  /** Delete only yt-dlp leftovers that belong to this download. */
  private async cleanupPartial(job: YtdlpDirectJob): Promise<void> {
    const stem = job.finalName.replace(/\.[^.]+$/, '')
    let names: string[] = []
    try {
      names = await fs.promises.readdir(job.saveDir)
    } catch {
      return
    }
    for (const name of names) {
      const mine =
        name === job.finalName ||
        (name.startsWith(`${stem}.`) &&
          (/(\.part|\.ytdl|\.temp)$/.test(name) ||
            /\.part-Frag\d+(\.part)?$/.test(name) ||
            /\.f[\w-]+\.[A-Za-z0-9]+(\.part)?$/.test(name) ||
            (job.audioOnly &&
              /\.(webm|m4a|mp4|mka|ogg|ogv|opus|aac|avi|flv|mov|mkv|wav|flac)(\.part)?$/.test(
                name
              ))))
      if (!mine) continue
      await fs.promises
        .rm(path.join(job.saveDir, name), { force: true })
        .catch(() => {})
    }
  }
}
