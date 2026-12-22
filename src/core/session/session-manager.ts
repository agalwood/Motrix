import fs from 'node:fs'
import path from 'node:path'
import { isNotFoundError } from '@core/engine/aria2/error-utils'
import { translateRawFile } from '@core/engine/aria2/translate'
import {
  getLegacyQuarantinedGids,
  hasLegacyImport,
  isInactiveLegacyTask,
} from '@core/legacy-import/legacy-task-policy'
import { newEngineTaskId, newTaskId } from '@core/lib/ids'
import { getLogger } from '@core/logger'
import type { StagedMetadataOp } from '@core/plugin/hooks/staged-effects'
import {
  NOOP_POST_DELIVERY_OBSERVABILITY,
  type PostDeliveryObservability,
  safeObserve,
} from '@core/plugin/post/delivery-observability'
import type { PostDeliveryAdmissionSummary } from '@core/plugin/post/delivery-retention'
import {
  reconcileBtFilePaths,
  trackedBtFilePaths,
} from '@core/task/bt-file-paths'
import { prepareBtReplay, replaySelection } from '@core/task/bt-replay'
import {
  finishStorageBinding,
  hasPendingStorage,
} from '@core/task/native-bt-storage'
import {
  admitDownloadSources,
  DownloadSourceError,
} from '@core/task/source-admission'
import {
  confirmPendingTorrentSelection,
  hasPendingTorrentSelection,
} from '@core/torrent/pending-torrent-selection'
import { parseDirectReplayRecipe } from '@shared/schemas/direct-replay-recipe'
import { sourceUrisSchema } from '@shared/schemas/task-sources'
import {
  mediaSelectionPhase,
  selectionInstancePhase,
} from '@shared/types/media-selection-task'
import type { DownloadTask, TaskFile } from '@shared/types/task'
import {
  makeDefaultBtExtension,
  makeDownloadTask,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import {
  hasRetainedHttpRequestContext,
  isMediaKind,
  isTorrentLike,
  isTorrentLikeType,
} from '@shared/types/task-actions'
import type { TaskOccurrence } from '@shared/types/task-occurrence'
import type { Aria2RpcClient } from '../engine/aria2/aria2-rpc-client'
import {
  computeEta,
  derivePathsFromRaw,
  extractUris,
  terminalErrorFields,
  translateBtExtension,
  translateRawToTask,
  translateStatus,
} from '../engine/aria2/translate'
import type { Aria2RawStatus } from '../engine/aria2/types'
import type {
  DirectResourceMetadataProfile,
  EngineAdapter,
} from '../engine/engine-adapter'
import type {
  EngineSessionRecoveryStore,
  EngineSessionTask,
  EngineSessionTaskFailure,
} from '../engine/engine-session-recovery'
import {
  buildTerminalOccurrence,
  terminalSnapshotFromTask,
} from '../task/actions/shared'
import {
  applyTerminalTransition,
  terminalFieldsFromRow,
} from '../task/apply-terminal-transition'
import {
  getBtStorageLayout,
  markBtDirectOutputFinalized,
} from '../task/bt-storage-layout'
import { unsettledBtUpload } from '../task/bt-upload-settlement'
import { isCompletedDirectOutput } from '../task/completed-direct-task-policy'
import {
  buildDirectMagnetIdentityPatch,
  extractResolvedBtNameFromRaw,
  needsDirectMagnetIdentityResolution,
} from '../task/direct-magnet-identity'
import { updateDirectReplayRetention } from '../task/direct-replay-recipe'
import {
  canMirrorAria2MetadataHeaders,
  type DirectResourceProxyOptionsProvider,
  DirectResourceValidatorService,
} from '../task/direct-resource-validator'
import { restoreMediaProgress } from '../task/media-task-progress'
import { isTempPath } from '../task/paths'
import { setTaskTransitionPhase } from '../task/task-instance'
import type { TaskManager } from '../task/task-manager'
import {
  restoredTaskFileCount,
  taskRowToDownloadTask,
} from '../task/task-row-to-download-task'
import { restoreTaskSaveDirectory } from '../task/task-save-directory'
import { isMagnetCleanupTombstoneHidden } from '../torrent/magnet-cleanup-quarantine'
import { getFollowedBtGid } from '../torrent/magnet-follow-reconciler'
import { computeUriHash, deriveInfoHash } from './content-key'
import {
  createEngineCheckpointProbe,
  DirectRecoveryPlanner,
} from './direct-recovery-planner'
import type {
  MotrixDatabase,
  TaskInstanceRow,
  TaskRow,
  TaskWithInstances,
  TerminalHookCommitInput,
} from './motrix-database'
import { indexStartupTasks } from './startup-task-index'

const log = getLogger('SessionManager')

async function fetchAll(
  fetcher: (offset: number, num: number) => Promise<Aria2RawStatus[]>,
  pageSize = 1000
): Promise<Aria2RawStatus[]> {
  const all: Aria2RawStatus[] = []
  let offset = 0
  while (true) {
    const page = await fetcher(offset, pageSize)
    all.push(...page)
    if (page.length < pageSize) break
    offset += pageSize
  }
  return all
}

/**
 * aria2's live task store and stopped-history store can contain the same GID
 * at the same time. This happens when a resumable HTTP task has a historical
 * error row but its current task row is paused/waiting. tellStopped is history,
 * not a newer lifecycle observation, so a stopped duplicate must never
 * overwrite the active/waiting row during restore.
 *
 * The caller supplies rows in fallback order: active, then waiting, then
 * stopped. Conflicting GIDs are re-read through tellStatus so a task that
 * genuinely completed during the concurrent list snapshots still settles to
 * its terminal state. First row wins only when that arbitration fails.
 */
const DUPLICATE_GID_ARBITRATION_CONCURRENCY = 16

async function resolveCurrentAria2Rows(
  rpc: Pick<Aria2RpcClient, 'tellStatus'>,
  activeTasks: readonly Aria2RawStatus[],
  waitingTasks: readonly Aria2RawStatus[],
  stoppedTasks: readonly Aria2RawStatus[]
): Promise<{
  tasks: Aria2RawStatus[]
  ignoredDuplicateCount: number
  duplicateGidCount: number
  arbitrationFailureCount: number
  ignoredDuplicateSample: Array<{
    gid: string
    keptStatus: string
    ignoredStatus: string
  }>
}> {
  const tasks: Aria2RawStatus[] = []
  const ignoredDuplicateSample: Array<{
    gid: string
    keptStatus: string
    ignoredStatus: string
  }> = []
  const currentStatusByGid = new Map<string, string>()
  const taskIndexByGid = new Map<string, number>()
  const duplicateGids = new Set<string>()
  let ignoredDuplicateCount = 0

  for (const group of [activeTasks, waitingTasks, stoppedTasks]) {
    for (const task of group) {
      const currentStatus = currentStatusByGid.get(task.gid)
      if (currentStatus !== undefined) {
        ignoredDuplicateCount += 1
        duplicateGids.add(task.gid)
        if (ignoredDuplicateSample.length < 20) {
          ignoredDuplicateSample.push({
            gid: task.gid,
            keptStatus: currentStatus,
            ignoredStatus: task.status,
          })
        }
        continue
      }
      currentStatusByGid.set(task.gid, task.status)
      taskIndexByGid.set(task.gid, tasks.length)
      tasks.push(task)
    }
  }

  // The three list RPCs above are concurrent snapshots. A task can complete
  // between tellActive and tellStopped, so fixed source priority alone could
  // discard a genuinely newer terminal row. Resolve only conflicting GIDs
  // through tellStatus, which is aria2's current authoritative view. Bound the
  // fan-out so a large retained history cannot create an RPC burst at startup.
  const gids = [...duplicateGids]
  let arbitrationFailureCount = 0
  for (
    let offset = 0;
    offset < gids.length;
    offset += DUPLICATE_GID_ARBITRATION_CONCURRENCY
  ) {
    const batch = gids.slice(
      offset,
      offset + DUPLICATE_GID_ARBITRATION_CONCURRENCY
    )
    const results = await Promise.allSettled(
      batch.map((gid) => rpc.tellStatus(gid))
    )
    for (let i = 0; i < results.length; i++) {
      const gid = batch[i]
      const result = results[i]
      const taskIndex = taskIndexByGid.get(gid)
      if (
        result.status === 'fulfilled' &&
        result.value.gid === gid &&
        taskIndex !== undefined
      ) {
        tasks[taskIndex] = result.value
      } else {
        arbitrationFailureCount += 1
      }
    }
  }

  for (const duplicate of ignoredDuplicateSample) {
    const taskIndex = taskIndexByGid.get(duplicate.gid)
    if (taskIndex !== undefined) {
      duplicate.keptStatus = tasks[taskIndex].status
    }
  }

  return {
    tasks,
    ignoredDuplicateCount,
    duplicateGidCount: duplicateGids.size,
    arbitrationFailureCount,
    ignoredDuplicateSample,
  }
}

// Trailing-edge debounce window for requestSave(). 50ms is large enough
// that a synchronous burst of identity/transition writes (e.g. pasting
// 100 URLs in AddTaskWindow → 100 createAndPersist calls in the same
// IPC tick) collapses into a single SQLite transaction, but small
// enough that a user-initiated single-task add still feels durable
// when the IPC call resolves.
const REQUEST_SAVE_DEBOUNCE_MS = 50

export class SessionManager {
  private autoSaveTimer: ReturnType<typeof setInterval> | null = null
  /**
   * Serializes every task persistence mutation. The tail is deliberately
   * converted back to a resolved promise after each operation so one failed
   * write cannot poison later saves or history deletion.
   */
  private persistenceTail: Promise<void> = Promise.resolve()
  // Auto-save is gated on engine activity. The periodic save only flushes
  // in-progress byte counts, which change exclusively while the engine has
  // active/seeding tasks (aria2 getGlobalStat.numActive > 0). Discrete state
  // changes (transitions, completion, discovery) persist immediately via
  // requestSave/persist, so while the engine is idle the periodic tick has
  // nothing to flush — arming it would just rewrite the whole task history
  // every interval for nothing.
  private autoSaveIntervalMs: number | null = null
  private engineActive = false
  // Pending requestSave promise. Multiple requestSave() calls inside
  // the 50ms window all `await` the same promise — guarantees
  // "function returned ⟹ a save covering at least your changes has
  // committed". Cleared as soon as the underlying save() resolves so
  // a subsequent burst opens a new window.
  private requestedSave: Promise<void> | null = null
  private requestedSaveTimer: ReturnType<typeof setTimeout> | null = null
  private resolveRequestedSave: (() => void) | null = null
  private stopping = false
  private stopPromise: Promise<void> | null = null
  private terminalOccurrencePersistence?: (
    task: DownloadTask,
    occurrence: TaskOccurrence
  ) => Promise<void>
  private postDeliveryObservability: PostDeliveryObservability =
    NOOP_POST_DELIVERY_OBSERVABILITY

  constructor(
    private taskManager: TaskManager,
    private rpc: Aria2RpcClient,
    private db: MotrixDatabase,
    private adapter: EngineAdapter,
    /**
     * Root dir under which media (hls/dash/mux) segment downloads are written
     * (app temp/motrix-media). Segment downloads run on the shared aria2 daemon
     * and get persisted in aria2's session; on restart `restore()` must skip
     * them so they are not adopted as phantom standalone tasks. Optional so test
     * and non-media callers can omit it.
     */
    private mediaTmpRoot?: string,
    // Checkpoints are probed through the engine, which alone knows whether it
    // keeps them in control files or in aria2.db (issue #2187).
    private directRecoveryPlanner: Pick<
      DirectRecoveryPlanner,
      'plan'
    > = new DirectRecoveryPlanner(undefined, undefined, () =>
      createEngineCheckpointProbe(adapter)
    ),
    private directResourceValidator: Pick<
      DirectResourceValidatorService,
      'verify'
    > = new DirectResourceValidatorService(),
    private getDirectResourceProxyOptions: DirectResourceProxyOptionsProvider = () =>
      null
  ) {}

  private authorizeRecoveryWrite?: (task: DownloadTask) => Promise<void>

  /** Host grants apply to automatic reconstruction as well as explicit resume. */
  setRecoveryWriteAuthorization(
    authorize: (task: DownloadTask) => Promise<void>
  ): void {
    this.authorizeRecoveryWrite = authorize
  }

  private async canRecoverWrite(pair: TaskWithInstances): Promise<boolean> {
    try {
      await this.authorizeRecoveryWrite?.(
        taskRowToDownloadTask(pair.task, pair.instances)
      )
      return true
    } catch {
      return false
    }
  }

  /**
   * Binds the shared plugin terminal boundary after the Hook runtime is built.
   * Session restore owns a few terminal transitions internally; routing those
   * through this callback prevents them from bypassing candidate admission.
   */
  bindTerminalOccurrencePersistence(
    persist: (task: DownloadTask, occurrence: TaskOccurrence) => Promise<void>
  ): void {
    if (
      this.terminalOccurrencePersistence &&
      this.terminalOccurrencePersistence !== persist
    ) {
      throw new Error('terminal occurrence persistence is already bound')
    }
    this.terminalOccurrencePersistence = persist
  }

  bindPostDeliveryObservability(
    observability: PostDeliveryObservability
  ): void {
    if (
      this.postDeliveryObservability !== NOOP_POST_DELIVERY_OBSERVABILITY &&
      this.postDeliveryObservability !== observability
    ) {
      throw new Error('post delivery observability is already bound')
    }
    this.postDeliveryObservability = observability
  }

  /**
   * Remove media-segment rows left by older versions before the engine is
   * published as Ready. Segment downloads are implementation details of a
   * parent media task, live only in the app temp tree, and must never survive
   * an aria2 restart as standalone work.
   */
  async purgeEphemeralMediaRows(): Promise<void> {
    if (!this.mediaTmpRoot) return

    try {
      const [activeTasks, waitingTasks, stoppedTasks] = await Promise.all([
        this.rpc.tellActive(),
        fetchAll((offset, num) => this.rpc.tellWaiting(offset, num)),
        fetchAll((offset, num) => this.rpc.tellStopped(offset, num)),
      ])
      const { tasks } = await resolveCurrentAria2Rows(
        this.rpc,
        activeTasks,
        waitingTasks,
        stoppedTasks
      )
      const mediaRows = tasks.filter((row) => this.isMediaSegmentRow(row))
      await Promise.all(
        mediaRows.map((row) =>
          this.evictEngineRow(
            row,
            'startup: failed to evict persisted media segment'
          )
        )
      )
      if (mediaRows.length > 0) {
        log.info(
          { count: mediaRows.length },
          'startup: evicted persisted media segments'
        )
      }
    } catch (err) {
      // Full restore repeats the row-level cleanup. A transient list failure
      // must not make the whole download engine unavailable.
      log.warn({ err }, 'startup: media segment sweep failed')
    }

    // 同步清理上次异常退出或强杀遗留在系统临时目录的孤儿媒体分片目录，避免长期占用系统盘空间
    await this.cleanupOrphanMediaTempDirs()
  }

  private async cleanupOrphanMediaTempDirs(): Promise<void> {
    if (!this.mediaTmpRoot) return
    try {
      const entries = await fs.promises.readdir(this.mediaTmpRoot, {
        withFileTypes: true,
      })
      let removed = 0
      for (const entry of entries) {
        // 仅清理本应用生成的 motrix-media-* 孤儿目录，绝不触碰符号链接或外部文件
        if (
          !entry.isDirectory() ||
          entry.isSymbolicLink() ||
          !entry.name.startsWith('motrix-media-')
        ) {
          continue
        }
        const target = path.join(this.mediaTmpRoot, entry.name)
        try {
          await fs.promises.rm(target, { recursive: true, force: true })
          removed++
        } catch (err) {
          log.warn(
            { err, target },
            'startup: failed to remove orphan media temp directory'
          )
        }
      }
      if (removed > 0) {
        log.info(
          { count: removed, mediaTmpRoot: this.mediaTmpRoot },
          'startup: cleaned orphan media temp directories'
        )
      }
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err ? err.code : undefined
      if (code !== 'ENOENT') {
        log.warn(
          { err, mediaTmpRoot: this.mediaTmpRoot },
          'startup: orphan media temp directory scan failed'
        )
      }
    }
  }

  runExclusivePersistence<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.stopping) {
      return Promise.reject(new Error('SessionManager is stopping'))
    }
    return this.enqueuePersistence(operation)
  }

  private enqueuePersistence<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.persistenceTail.then(operation)
    this.persistenceTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  save(): Promise<void> {
    if (this.stopping) return this.stopPromise ?? Promise.resolve()
    return this.runExclusivePersistence(() => this.saveNow())
  }

  /**
   * Persist a single task through the same serialized, rejecting barrier as
   * save(), without rebuilding the payload for every task in memory. Discrete
   * lifecycle transitions (completion, reseed, error, adopt) use this path.
   */
  saveTask(taskId: string): Promise<void> {
    if (this.stopping) {
      return Promise.reject(new Error('SessionManager is stopping'))
    }
    return this.runExclusivePersistence(async () => {
      // Re-read at the front of the persistence queue for the same reason
      // saveNow() does: a task deleted while this operation was queued must
      // not be resurrected from a stale snapshot.
      const task = this.taskManager.getById(taskId)
      if (
        !task ||
        task.status === TaskStatus.Removed ||
        mediaSelectionPhase(task)
      )
        return
      this.db.saveTaskWithInstances(
        await this.buildTaskPayload(task, Date.now())
      )
    })
  }

  /**
   * Durable barrier for a candidate that has not been published to
   * TaskManager yet. Core actions use this to make the order
   * engine mutation -> persistence -> publication observable and testable.
   */
  persistTask(task: DownloadTask): Promise<void> {
    if (this.stopping) {
      return Promise.reject(new Error('SessionManager is stopping'))
    }
    return this.runExclusivePersistence(async () => {
      if (task.status === TaskStatus.Removed) return
      this.db.saveTaskWithInstances(
        await this.buildTaskPayload(task, Date.now())
      )
    })
  }

  /** Called under the task mutation lane when a file panel observes a late commit. */
  async reconcileTaskFilePaths(
    snapshot: DownloadTask,
    files: readonly TaskFile[]
  ) {
    const task = this.taskManager.getById(snapshot.id)
    if (
      !task ||
      task.engineTaskId !== snapshot.engineTaskId ||
      task.storageOperation ||
      JSON.stringify(trackedBtFilePaths(task)) !==
        JSON.stringify(trackedBtFilePaths(snapshot))
    )
      return { task: task ?? snapshot, changed: false }
    const paths = trackedBtFilePaths(task)
    if (!paths) return { task, changed: false }
    const updated = reconcileBtFilePaths(task, files)
    const changed = updated !== task
    if (
      changed ||
      files.some(
        (file) =>
          file.index in paths &&
          this.db.getTaskFilePath(task.id, file.index) !== file.path
      )
    ) {
      this.taskManager.set(task.id, updated)
      try {
        await this.persistTaskFiles(updated, files)
      } catch (error) {
        log.warn(
          { err: error, taskId: task.id },
          'file path cache repair will retry'
        )
      }
    }
    return { task: updated, changed }
  }

  persistTaskFiles(
    task: DownloadTask,
    files: readonly TaskFile[]
  ): Promise<void> {
    return this.runExclusivePersistence(async () => {
      this.db.saveTaskWithInstancesAndFiles({
        ...(await this.buildTaskPayload(task, Date.now())),
        files: files.map((file) => ({
          fileIndex: file.index,
          path: file.path,
          size: file.size,
          selected: file.selected,
        })),
      })
    })
  }

  /**
   * Rejecting create barrier for a candidate that is not published yet. The
   * parent graph and all beforeCreate metadata mutations cross one SQLite
   * transaction, so a rejected metadata mutation cannot leave a bare task.
   */
  persistTaskWithPluginMetadata(
    task: DownloadTask,
    operations: readonly StagedMetadataOp[],
    beforeCommit?: () => void
  ): Promise<void> {
    if (this.stopping) {
      return Promise.reject(new Error('SessionManager is stopping'))
    }
    return this.runExclusivePersistence(async () => {
      if (task.status === TaskStatus.Removed) return
      const payload = await this.buildTaskPayload(task, Date.now())
      beforeCommit?.()
      this.db.persistTaskWithPluginMetadata(payload, operations)
    })
  }

  /**
   * Same durable barrier as `persistTask`, but additionally appends the
   * task's terminal occurrence (when non-null) to the outbox in the SAME
   * SQLite transaction — `MotrixDatabase.persistTaskWithOccurrence` is
   * synchronous, so the async `DownloadTask -> TaskWithInstances` conversion
   * (`buildTaskPayload`, which touches the filesystem for the info hash)
   * must happen here, one layer above the synchronous DB primitive.
   */
  persistTaskWithOccurrence(
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ): Promise<void> {
    if (this.stopping) {
      return Promise.reject(new Error('SessionManager is stopping'))
    }
    return this.runExclusivePersistence(async () => {
      if (task.status === TaskStatus.Removed) return
      this.db.persistTaskWithOccurrence(
        await this.buildTaskPayload(task, Date.now()),
        occurrence
      )
    })
  }

  /**
   * Serialized async-to-sync adapter for the complete terminal Hook boundary.
   * Payload construction may inspect torrent metadata, so it happens before
   * entering MotrixDatabase's synchronous SQLite transaction.
   */
  persistTerminalHookBoundary(
    task: DownloadTask,
    occurrence: TaskOccurrence,
    input: Omit<TerminalHookCommitInput, 'payload' | 'occurrence'>
  ): Promise<void> {
    if (this.stopping) {
      return Promise.reject(new Error('SessionManager is stopping'))
    }
    return this.runExclusivePersistence(async () => {
      if (task.status === TaskStatus.Removed) return
      const summary = this.db.commitTerminalHookBoundary({
        ...input,
        payload: await this.buildTaskPayload(task, Date.now()),
        occurrence,
      })
      this.observeAdmissionResults(input.postDeliveries ?? [], summary)
    })
  }

  /**
   * Holds the Session persistence lane across filesystem publication and lets
   * the finalize journal call the synchronous database boundary exactly once
   * after the target is durable.
   */
  persistFinalizedArtifact<T>(
    task: DownloadTask,
    occurrence: TaskOccurrence | null,
    input: Omit<
      TerminalHookCommitInput,
      'payload' | 'occurrence' | 'finalizeJournal'
    >,
    install: (
      commitDatabase: (
        journal: NonNullable<TerminalHookCommitInput['finalizeJournal']>
      ) => void
    ) => Promise<T>
  ): Promise<T> {
    if (this.stopping) {
      return Promise.reject(new Error('SessionManager is stopping'))
    }
    return this.runExclusivePersistence(async () => {
      if (task.status === TaskStatus.Removed) {
        throw new Error('cannot finalize a removed task')
      }
      const payload = await this.buildTaskPayload(task, Date.now())
      return install((finalizeJournal) => {
        const summary = this.db.commitTerminalHookBoundary({
          ...input,
          payload,
          occurrence,
          finalizeJournal,
        })
        this.observeAdmissionResults(input.postDeliveries ?? [], summary)
      })
    })
  }

  /** Rebind verified local files without emitting a second completion occurrence. */
  persistBtStorage(
    task: DownloadTask,
    sourceRoot: string,
    targetRoot: string
  ): Promise<void> {
    if (this.stopping)
      return Promise.reject(new Error('SessionManager is stopping'))
    return this.runExclusivePersistence(async () => {
      const payload = await this.buildTaskPayload(task, Date.now())
      this.db.commitTerminalHookBoundary({
        payload,
        occurrence: null,
        metadataOps: [],
        postDeliveries: [],
        fileRebase: { sourceRoot, targetRoot },
      })
      this.taskManager.set(task.id, structuredClone(task))
    })
  }

  private observeAdmissionResults(
    deliveries: NonNullable<TerminalHookCommitInput['postDeliveries']>,
    summary: PostDeliveryAdmissionSummary
  ): void {
    if (summary.rejected === 0) return
    const byId = new Map(
      deliveries.map((delivery) => [delivery.deliveryId, delivery] as const)
    )
    for (const result of summary.results) {
      if (result.kind !== 'rejected') continue
      const delivery = byId.get(result.deliveryId)
      if (!delivery) continue
      safeObserve(this.postDeliveryObservability, {
        type: 'plugin.post.admission_rejected',
        at: delivery.createdAt,
        pluginId: delivery.executable.pluginId,
        hook: delivery.hook,
        deliveryId: delivery.deliveryId,
        reason: result.reason,
        occurrenceId: delivery.occurrenceId,
      })
    }
  }

  private async saveNow(): Promise<void> {
    // Capture the task snapshot only after this operation reaches the front of
    // the persistence queue. Clear Stopped can therefore delete memory + DB
    // atomically without an older queued snapshot resurrecting the rows.
    const tasks = this.taskManager.getAll()
    const now = Date.now()

    const payloads: TaskWithInstances[] = await Promise.all(
      tasks
        .filter(
          (task) =>
            task.status !== TaskStatus.Removed && !mediaSelectionPhase(task)
        )
        .map((task) => this.buildTaskPayload(task, now))
    )

    this.db.saveTasksBatch(payloads)
  }

  async buildTaskPayload(
    task: DownloadTask,
    now: number
  ): Promise<TaskWithInstances> {
    return taskPersistenceGraph(task, now, await deriveInfoHash(task))
  }

  getCompletedDirectEngineTaskIds(): ReadonlySet<string> {
    return indexStartupTasks(this.db.getAllTasks()).completed
  }

  /** Bind the same pre-spawn recovery policy in both application hosts. */
  getEngineSessionRecoveryStore(): EngineSessionRecoveryStore {
    return {
      getContext: (task) => {
        const pairs = this.db.getAllTasks()
        const owners = this.sessionRecoveryOwners(task, pairs)
        return {
          retired: owners.some((pair) =>
            [TaskStatus.Error, TaskStatus.Completed].includes(
              pair.task.aggStatus
            )
          ),
          // Content identity is sufficient for metadata bytes, but never for
          // choosing which public task to retire. The engine validates hashes.
          metadataPaths: pairs.flatMap((pair) =>
            !hasLegacyImport(pair) &&
            pair.task.torrentMetaPath &&
            (owners.includes(pair) ||
              pair.task.infoHash?.toLowerCase() === task.infoHash)
              ? [pair.task.torrentMetaPath]
              : []
          ),
        }
      },
      quarantine: (tasks) => this.quarantineEngineSessionTasks(tasks),
    }
  }

  private sessionRecoveryOwners(
    task: EngineSessionTask,
    pairs = this.db.getAllTasks()
  ): TaskWithInstances[] {
    const owners = pairs.filter((pair) =>
      pair.instances.some(
        (instance) =>
          instance.gid === task.engineTaskId ||
          instance.gid === task.metadataTaskId
      )
    )
    if (
      owners.some(
        (pair) =>
          hasLegacyImport(pair) || !isTorrentLikeType(pair.task.taskType)
      )
    )
      throw new Error(
        'Engine session recovery conflicts with a protected task identity'
      )
    return owners
  }

  private async quarantineEngineSessionTasks(
    tasks: readonly EngineSessionTaskFailure[]
  ): Promise<void> {
    for (const failed of tasks) {
      const owners = this.sessionRecoveryOwners(failed)
      const candidates = owners.length
        ? owners.map((pair) =>
            this.adoptByPair(pair, pair.instances[0]?.gid ?? '')
          )
        : [
            makeDownloadTask({
              id: newTaskId(),
              engineTaskId: failed.engineTaskId,
              name: failed.infoHash,
              filename: failed.infoHash,
              type: TaskType.Magnet,
              kind: TaskKind.Bt,
              saveDir: failed.saveDir,
              // The engine session does not prove any output file paths. Keep
              // deletion from treating a shared download directory as payload.
              diskPath: '',
              finalPath: '',
              finalName: '',
              createdAt: Date.now(),
              updatedAt: Date.now(),
              source: 'user',
              sourceMeta: null,
              uris: [failed.sourceUri],
              infoHash: failed.infoHash,
              bt: makeDefaultBtExtension({ magnetUri: failed.sourceUri }),
              instances: [],
            }),
          ]
      for (const candidate of candidates) {
        if ([TaskStatus.Error, TaskStatus.Completed].includes(candidate.status))
          continue
        const task = await this.markRecoverErrorTask(
          candidate,
          candidate.status,
          failed.reason === 'files-missing'
            ? 'task.error.detail.filesMissing'
            : 'task.recovery.startup.torrentMetaMissing'
        )
        this.taskManager.set(task.id, task)
      }
    }
  }

  async restore(
    assertProxyCurrent?: () => void,
    observeCompletedTask?: (snapshot: DownloadTask) => Promise<unknown>,
    pendingHandoffs: ReadonlyMap<string, string> = new Map()
  ): Promise<void> {
    // aria2 is the source of truth for engine lifecycle. motrix.db is a
    // metadata sidecar tracking task identity and the relationship between
    // a task and its instances. The loop is driven by aria2: every live
    // GID is looked up against task_instances.gid; if found, we
    // reconstruct the parent task by reading all its sibling instances.
    // Anything left over in motrix.db after Pass 1 is an orphan.

    const handoffGids = new Set(pendingHandoffs.values())
    const isolatedHandoffs = new Map<string, TaskWithInstances>()
    const unconfirmed = new Map<string, TaskWithInstances>()
    const persisted: TaskWithInstances[] = []
    for (const pair of this.db.getAllTasks()) {
      const owner = pair.instances[0]
      const binding = pair.instances.find(
        (instance) => instance.payload.pendingStorageBinding !== undefined
      )
      if (binding) {
        // The host transaction has already moved the payload. Only the
        // matching paused engine row can finish it. Never rebuild/download
        // against either path while the ownership check is uncertain.
        try {
          if (
            pair.task.kind !== TaskKind.Bt ||
            pair.task.aggStatus !== TaskStatus.Paused ||
            !binding.gid ||
            !(await this.canRecoverWrite(pair))
          )
            throw new Error('Storage recovery not authorized')
          const task = structuredClone(
            taskRowToDownloadTask(pair.task, pair.instances)
          )
          await finishStorageBinding(task, this.adapter, {
            read: (metaPath) => fs.promises.readFile(metaPath),
          })
          const updated = structuredClone(pair)
          for (const instance of updated.instances)
            if (instance.gid === binding.gid)
              delete instance.payload.pendingStorageBinding
          this.db.saveTaskWithInstances(updated)
          persisted.push(updated)
        } catch (error) {
          log.warn(
            { taskId: pair.task.motrixId, error },
            'BT storage binding remains pending'
          )
          unconfirmed.set(binding.gid || pair.task.motrixId, pair)
        }
        continue
      }
      if (
        pair.task.kind === TaskKind.Bt &&
        pair.task.aggStatus === TaskStatus.Error &&
        pair.instances.length === 1 &&
        owner?.gid &&
        owner.payload.unconfirmedTorrentCreateGid === owner.gid
      ) {
        try {
          // Compensation was interrupted. Only the caller-reserved GID is ours.
          // Never infer absence from a timeout or delete any downloaded files.
          const live = await this.adapter.getTaskStatus(owner.gid)
          if (live !== null && (!live.infoHash || !pair.task.infoHash)) {
            unconfirmed.set(owner.gid, pair)
            continue
          }
          if (
            !live ||
            live.infoHash?.toLowerCase() === pair.task.infoHash?.toLowerCase()
          ) {
            if (
              live &&
              ![
                TaskStatus.Error,
                TaskStatus.Removed,
                TaskStatus.Completed,
              ].includes(live.status)
            )
              await this.adapter.forceRemoveTask(owner.gid)
            // The SQLite-backed engine can retain a GID outside its in-memory window.
            await this.adapter.removeDownloadResult(owner.gid)
          }
          this.db.deleteTask(pair.task.motrixId)
          continue
        } catch {
          log.warn(
            { taskId: pair.task.motrixId },
            'torrent creation cleanup still unconfirmed'
          )
          unconfirmed.set(owner.gid, pair)
          continue
        }
      }
      persisted.push(pair)
    }

    for (const pair of persisted) {
      if (pendingHandoffs.has(pair.task.motrixId)) continue
      const task = taskRowToDownloadTask(pair.task, pair.instances)
      if (
        [TaskStatus.Completed, TaskStatus.Error, TaskStatus.Removed].includes(
          task.status
        ) ||
        !hasPendingTorrentSelection(task) ||
        !(await this.canRecoverWrite(pair))
      )
        continue
      try {
        if (this.adapter.getTorrentResult) {
          const current = await this.rpc.tellStatus(task.engineTaskId, [
            'gid',
            'infoHash',
          ])
          if (
            current.gid !== task.engineTaskId ||
            !task.infoHash ||
            current.infoHash?.toLowerCase() !== task.infoHash.toLowerCase()
          )
            continue
        }
        const confirmed = await confirmPendingTorrentSelection(
          task,
          this.adapter
        )
        pair.task.aggStatus = confirmed.status
        pair.instances = pair.instances.map((instance, index) => ({
          ...instance,
          status: confirmed.instances[index].status,
          payload: confirmed.instances[index].payload,
        }))
        this.db.saveTaskWithInstances(pair)
      } catch (err) {
        log.warn(
          { err, taskId: task.id },
          'confirmed magnet selection remains pending for retry'
        )
      }
    }

    const byMotrixId = new Map<string, TaskWithInstances>()
    const instanceByGid = new Map<
      string,
      { motrixId: string; instance: TaskInstanceRow }
    >()
    const instancesByUriHash = new Map<
      string,
      Array<{ motrixId: string; instance: TaskInstanceRow }>
    >()
    const tasksByInfoHash = new Map<string, TaskWithInstances[]>()
    const migrationGids = new Set<string>()

    for (const pair of persisted) {
      if (
        pair.instances.some(
          (i) => i.gid && i.gid === pendingHandoffs.get(pair.task.motrixId)
        )
      ) {
        isolatedHandoffs.set(pair.task.motrixId, pair)
        continue
      }
      byMotrixId.set(pair.task.motrixId, pair)
      for (const gid of getLegacyQuarantinedGids(pair)) migrationGids.add(gid)
      if (isInactiveLegacyTask(pair)) continue
      // Native torrent ownership is bound to a reserved GID. A second task
      // with identical content can have a different path and selection.
      const strictTorrentOwner =
        this.adapter.getTorrentResult && pair.task.kind === TaskKind.Bt
      if (pair.task.infoHash && !hasLegacyImport(pair) && !strictTorrentOwner) {
        const infoHash = pair.task.infoHash.toLowerCase()
        const candidates = tasksByInfoHash.get(infoHash) ?? []
        candidates.push(pair)
        tasksByInfoHash.set(infoHash, candidates)
      }
      for (const inst of pair.instances) {
        if (inst.gid) {
          instanceByGid.set(inst.gid, {
            motrixId: pair.task.motrixId,
            instance: inst,
          })
        }
        if (inst.uriHash && !hasLegacyImport(pair) && !strictTorrentOwner) {
          const candidates = instancesByUriHash.get(inst.uriHash) ?? []
          candidates.push({
            motrixId: pair.task.motrixId,
            instance: inst,
          })
          instancesByUriHash.set(inst.uriHash, candidates)
        }
      }
    }

    const [activeTasks, waitingTasks, stoppedTasks] = await Promise.all([
      this.rpc.tellActive(),
      fetchAll((offset, num) => this.rpc.tellWaiting(offset, num)),
      fetchAll((offset, num) => this.rpc.tellStopped(offset, num)),
    ])
    const {
      tasks: aria2Tasks,
      ignoredDuplicateCount,
      duplicateGidCount,
      arbitrationFailureCount,
      ignoredDuplicateSample,
    } = await resolveCurrentAria2Rows(
      this.rpc,
      activeTasks,
      waitingTasks,
      stoppedTasks
    )
    if (ignoredDuplicateCount > 0) {
      log.warn(
        {
          duplicateCount: ignoredDuplicateCount,
          duplicateGidCount,
          arbitrationFailureCount,
          duplicates: ignoredDuplicateSample,
        },
        'restore: reconciled duplicate aria2 rows'
      )
    }
    const aria2GidSet = new Set(aria2Tasks.map((t) => t.gid))
    // 预处理已完成并跟进到真实 BT 子任务的磁力元数据行，将父任务归属接力至子 GID 并清理旧元数据行 (#2552)
    const followedMetadataGids = new Set<string>()
    for (const aria2 of aria2Tasks) {
      const nextGid = getFollowedBtGid(aria2)
      if (!nextGid) continue
      followedMetadataGids.add(aria2.gid)
      aria2GidSet.delete(aria2.gid)
      const direct = instanceByGid.get(aria2.gid)
      if (direct && !instanceByGid.has(nextGid)) {
        instanceByGid.set(nextGid, {
          motrixId: direct.motrixId,
          instance: { ...direct.instance, gid: nextGid },
        })
      }
    }

    this.taskManager.clear()
    for (const pair of unconfirmed.values()) {
      const task = taskRowToDownloadTask(pair.task, pair.instances)
      if (hasPendingStorage(task)) task.storageOperation = true
      this.taskManager.add(task)
    }
    // The outbox owns activation. Generic orphan recovery must not issue a second GET.
    for (const [id, pair] of isolatedHandoffs) {
      const task = taskRowToDownloadTask(pair.task, pair.instances)
      this.taskManager.reserveEngineTaskId(task.engineTaskId)
      this.taskManager.setReservedEngineTaskOwner(id, task, task.engineTaskId)
    }
    const consumedMotrixIds = new Set(isolatedHandoffs.keys())

    // Completion observations and engine-row evictions collected during Pass 1.
    // Each eviction preserves its own force-remove → purge order; batching lets
    // these operations overlap the later passes without blocking unrelated
    // history restoration on one task's completion work.
    const evictions: Promise<void>[] = []
    const retireCompleted = (raw: Aria2RawStatus): Promise<void> =>
      observeCompletedTask
        ? observeCompletedTask(translateRawToTask(raw)).then(() => {})
        : this.evictEngineRow(
            raw,
            'restore: failed to evict completed direct task'
          )

    // Pass 1 — drive from aria2 rows.
    for (const aria2 of aria2Tasks) {
      if (handoffGids.has(aria2.gid)) continue
      if (unconfirmed.has(aria2.gid)) continue
      if (migrationGids.has(aria2.gid)) continue
      if (followedMetadataGids.has(aria2.gid)) {
        evictions.push(
          this.evictEngineRow(
            aria2,
            'restore: failed to evict followed magnet metadata row'
          )
        )
        continue
      }
      // Media segments are ephemeral children of a coordinator task. Older
      // versions left them in aria2's durable store, so hide AND evict them;
      // skipping adoption alone made the restarted downloads invisible.
      if (this.isMediaSegmentRow(aria2)) {
        evictions.push(
          this.evictEngineRow(
            aria2,
            'restore: failed to evict persisted media segment'
          )
        )
        continue
      }

      let parent: TaskWithInstances | undefined
      let matchedInstance: TaskInstanceRow | null = null

      const direct = instanceByGid.get(aria2.gid)
      if (direct) {
        parent = byMotrixId.get(direct.motrixId)
        matchedInstance = direct.instance
      }
      if (
        parent &&
        this.adapter.getTorrentResult &&
        !hasLegacyImport(parent) &&
        matchedInstance?.phase === TaskInstancePhase.BtDownload &&
        matchedInstance === parent.instances[0]
      ) {
        const expected = parent.task.infoHash?.toLowerCase()
        const actual = aria2.infoHash?.toLowerCase()
        if (!actual || !expected) {
          this.taskManager.set(
            parent.task.motrixId,
            this.holdTorrentOwner(parent, aria2.gid)
          )
          consumedMotrixIds.add(parent.task.motrixId)
          continue
        }
        if (expected !== actual) {
          const previous = await this.detachReusedTorrentGid(parent)
          this.taskManager.set(previous.id, previous)
          consumedMotrixIds.add(previous.id)
          // Keep the unrelated engine row independent and untouched. Its
          // startup hold has not been released for the previous owner.
          this.taskManager.add(this.adoptTask(aria2))
          continue
        }
      }
      if (!parent && aria2.infoHash) {
        const candidates =
          tasksByInfoHash.get(aria2.infoHash.toLowerCase()) ?? []
        // infoHash identifies torrent content, not a user's independent task.
        // Only use it as a fallback when it is globally unambiguous and the
        // candidate is not already represented by another live GID. Duplicate
        // downloads of the same torrent must retain separate ownership.
        if (candidates.length === 1) {
          const candidate = candidates[0]
          const hasDifferentLiveGid = candidate.instances.some(
            (instance) =>
              instance.gid !== null &&
              instance.gid !== aria2.gid &&
              aria2GidSet.has(instance.gid)
          )
          if (
            !consumedMotrixIds.has(candidate.task.motrixId) &&
            !hasDifferentLiveGid
          ) {
            parent = candidate
          }
        }
      }
      if (!parent && !(this.adapter.getTorrentResult && aria2.infoHash)) {
        const ariaUris = extractUris(aria2)
        const uh = computeUriHash(ariaUris)
        if (uh) {
          const candidates = instancesByUriHash.get(uh) ?? []
          // URI hashes have the same identity limitation as torrent hashes:
          // repeated downloads are valid, so ambiguous content matches must
          // never steal another task's GID.
          if (candidates.length === 1) {
            const hit = candidates[0]
            const hasDifferentLiveGid =
              hit.instance.gid !== null &&
              hit.instance.gid !== aria2.gid &&
              aria2GidSet.has(hit.instance.gid)
            const candidate = byMotrixId.get(hit.motrixId)
            const completedDirect =
              candidate &&
              isCompletedDirectOutput(
                taskRowToDownloadTask(candidate.task, candidate.instances)
              )
            if (
              !completedDirect &&
              !consumedMotrixIds.has(hit.motrixId) &&
              !hasDifferentLiveGid
            ) {
              parent = byMotrixId.get(hit.motrixId)
              matchedInstance = hit.instance
            }
          }
        }
      }

      if (parent) {
        if (parent.instances.some(isMagnetCleanupTombstoneHidden)) {
          // A quarantined metadata GID may still be live in aria2. It is a
          // hidden cleanup tombstone, not a download to merge or adopt.
          consumedMotrixIds.add(parent.task.motrixId)
          continue
        }
        if (
          hasLegacyImport(parent) &&
          [TaskStatus.Completed, TaskStatus.Error].includes(
            parent.task.aggStatus
          )
        ) {
          // Native migration records restart paused. Durable terminal history
          // cannot be reopened by that replay. Retain the engine row for explicit
          // deletion, which verifies the full migration binding before cleanup.
          const task = taskRowToDownloadTask(parent.task, parent.instances)
          this.taskManager.set(task.id, task)
          consumedMotrixIds.add(parent.task.motrixId)
          continue
        }
        if (
          parent.instances.some(
            (instance) =>
              instance.phase === TaskInstancePhase.MagnetMetadataResolution
          )
        ) {
          const task = taskRowToDownloadTask(parent.task, parent.instances)
          this.taskManager.set(task.id, task)
          consumedMotrixIds.add(task.id)
          continue
        }
        if (parent.task.aggStatus === TaskStatus.Error) {
          // Error is durable history and motrix.db owns it. An engine row
          // still carrying this GID is the engine's session store
          // resurrecting the failed download — merging would flip the task
          // back to an active status and re-mint the Error notification on
          // the next failure. Keep the persisted row (see
          // shouldEvictFromEngine for the --force-save invariant behind
          // this).
          const task = taskRowToDownloadTask(parent.task, parent.instances)
          this.taskManager.set(task.id, task)
          consumedMotrixIds.add(parent.task.motrixId)
          // Metadata Errors keep their GID: MagnetTracker primes a cache
          // shield for it after restore. Native HTTP Errors also retain their
          // request/checkpoint context; mergeEngineTask keeps their paused
          // replay behind the explicit Retry action. Other Errors are evicted.
          const isMetadataError = parent.instances.some(
            (instance) =>
              instance.phase === TaskInstancePhase.MagnetMetadataResolution
          )
          const retainedHttp =
            task.engineTaskId === aria2.gid &&
            hasRetainedHttpRequestContext(task)
          if (!isMetadataError && !retainedHttp) {
            evictions.push(this.evictResurrectedErrorRow(aria2))
          }
          continue
        }
        // Completed direct output is durable history. Only exact GID ownership
        // authorizes retiring an engine row; URI matches can be a new download.
        if (direct) {
          const completed = taskRowToDownloadTask(parent.task, parent.instances)
          if (isCompletedDirectOutput(completed)) {
            this.taskManager.set(completed.id, completed)
            consumedMotrixIds.add(parent.task.motrixId)
            evictions.push(retireCompleted(aria2))
            continue
          }
        }
        let task = this.mergeTaskFromPair(parent, matchedInstance, aria2)
        if (trackedBtFilePaths(task) && aria2.files?.length) {
          const files = aria2.files.map(translateRawFile)
          task = reconcileBtFilePaths(task, files)
          await this.persistTaskFiles(task, files)
        }
        // Merging a persisted non-terminal task with aria2's stopped row can
        // settle it into Completed/Error. That is a real terminal transition
        // and owes an occurrence, not just an in-memory status flip that the
        // end-of-restore batch save happens to flush. cause 'engine' — the
        // engine's own stopped row is what settled it. Persisted
        // undispatched for the same reason markRecoverErrorFromPair does:
        // restore always precedes drainAtStartup() in both shells.
        const occurrence = buildTerminalOccurrence(
          terminalSnapshotFromTask(task),
          parent.task.aggStatus,
          'engine'
        )
        if (occurrence) {
          await this.persistRecoveredTerminalOccurrence(task, occurrence)
        }
        this.taskManager.set(task.id, task)
        consumedMotrixIds.add(parent.task.motrixId)
        if (
          hasLegacyImport(parent) &&
          task.type === TaskType.Http &&
          aria2.status === 'complete'
        ) {
          // Keep the durable owner and migration provenance on this observation.
          // A raw translation only carries the GID and would route this through
          // ordinary direct cleanup instead of verified in-place finalization.
          if (observeCompletedTask) {
            evictions.push(
              Promise.resolve()
                .then(() =>
                  observeCompletedTask({
                    ...task,
                    status: TaskStatus.Completed,
                  })
                )
                .then(
                  () => {},
                  (err) => {
                    log.warn(
                      { err, taskId: task.id },
                      'restore: legacy HTTP completion observation failed'
                    )
                  }
                )
            )
          }
        } else if (isCompletedDirectOutput(task)) {
          evictions.push(retireCompleted(aria2))
        }
      } else {
        const task = this.adoptTask(aria2)
        // A tiny engine-only download can finish before Ready and before the
        // notification listeners attach. Commit its history/outbox now; a
        // stopped GID will not appear in subsequent active/waiting polls.
        if (isCompletedDirectOutput(task)) {
          await this.persistRecoveredTerminalOccurrence(
            task,
            buildTerminalOccurrence(
              terminalSnapshotFromTask(task),
              TaskStatus.Queued,
              'engine'
            )
          )
        }
        this.taskManager.set(task.id, task)
        if (isCompletedDirectOutput(task)) {
          evictions.push(retireCompleted(aria2))
        }
      }
    }

    // Pass 2 — motrix.db tasks that have no live aria2 GID anywhere.
    //   • Completed and user-visible Error: retain durable history.
    //   • Magnet cleanup quarantine: keep hidden as a persistence tombstone.
    //   • Anything else: aria2 truly lost the task; re-add (BT via
    //     adapter.addTorrent with checkIntegrity, HTTP via createDownload).
    for (const pair of persisted) {
      if (isInactiveLegacyTask(pair)) {
        this.taskManager.set(
          pair.task.motrixId,
          taskRowToDownloadTask(pair.task, pair.instances)
        )
        continue
      }
      if (consumedMotrixIds.has(pair.task.motrixId)) continue
      if (pair.instances.some((i) => i.gid && aria2GidSet.has(i.gid))) continue

      const primary = pair.instances[0]
      if (selectionInstancePhase(primary)) {
        this.taskManager.set(
          pair.task.motrixId,
          taskRowToDownloadTask(pair.task, pair.instances)
        )
        continue
      }
      if (hasLegacyImport(pair)) {
        // A migrated task can be recovered only by its durable token/GID service.
        // Preserve its identity and originals when the engine loses its bound row.
        const task = taskRowToDownloadTask(pair.task, pair.instances)
        task.status = [TaskStatus.Completed, TaskStatus.Error].includes(
          pair.task.aggStatus
        )
          ? pair.task.aggStatus
          : TaskStatus.Paused
        this.taskManager.set(task.id, task)
        continue
      }
      const isHiddenMagnetTombstone = pair.instances.some(
        isMagnetCleanupTombstoneHidden
      )
      if (isHiddenMagnetTombstone) {
        continue
      }

      if (
        primary?.gid &&
        this.adapter.getHttpOutput &&
        primary.phase === TaskInstancePhase.HttpDownload
      ) {
        try {
          const output = await this.adapter.getHttpOutput(primary.gid)
          const task = taskRowToDownloadTask(pair.task, pair.instances)
          if (task.status === TaskStatus.Completed) {
            // The host transaction already committed the file references and
            // occurrence. An unretired receipt must not reopen that transition.
            if (
              isCompletedDirectOutput(task) &&
              output.state === 'published' &&
              task.engineTaskId === primary.gid &&
              output.finalPath === task.finalPath &&
              output.length === task.totalBytes
            ) {
              try {
                await this.adapter.removeDownloadResult(primary.gid)
              } catch (error) {
                if (!isNotFoundError(error))
                  log.warn(
                    { taskId: task.id, error },
                    'published_http_result_retirement_deferred'
                  )
              }
            }
          } else if (output.state !== 'downloading') {
            task.diskPath = output.sourcePath ?? task.diskPath
            task.finalPath = output.finalPath ?? task.finalPath
            task.status = output.paused
              ? TaskStatus.Paused
              : TaskStatus.Finalizing
            task.transitionPhase = TransitionPhase.Renaming
            this.taskManager.set(task.id, task)
            continue
          }
        } catch (error) {
          if (!isNotFoundError(error)) throw error
        }
      }
      const hasDurableTransitionIntent =
        pair.task.aggStatus === TaskStatus.Finalizing ||
        pair.instances.some(
          (instance) => instance.transitionPhase !== TransitionPhase.Idle
        )
      if (hasDurableTransitionIntent) {
        // Startup recovery runs immediately after restore(). Preserve the
        // exact persisted state here so its filesystem intent remains visible
        // to TaskRecoveryService. Re-adding a no-longer-live HTTP/BT GID, or
        // converting a media task to Error first, would destroy the marker
        // before recovery could replay the rename/reseed operation.
        const task = taskRowToDownloadTask(pair.task, pair.instances)
        if (
          task.status === TaskStatus.Finalizing &&
          task.transitionPhase === TransitionPhase.Idle
        ) {
          // Defensive repair for an inconsistent snapshot: Finalizing is
          // itself durable evidence that output finalization began. Treat the
          // missing phase as Renaming so recovery cannot strand the task in a
          // permanent Finalizing + Idle no-op state.
          setTaskTransitionPhase(task, TransitionPhase.Renaming)
        }
        this.taskManager.set(task.id, task)
        continue
      }

      if (
        pair.task.aggStatus === TaskStatus.Completed ||
        pair.task.aggStatus === TaskStatus.Error
      ) {
        const task = this.adoptByPair(pair, primary?.gid ?? '')
        // A Completed task is 100% by definition. adoptByPair now derives this
        // (Edit 3), but pin it here too so the Pass-2 completion path is correct
        // independently — a media task persists totalBytes:0, which would
        // otherwise make a finished bilibili mux restore at 0%.
        if (task.status === TaskStatus.Completed) {
          task.progress = 1
        }
        // Heal rows persisted before finalizeTask synced instance
        // diskPath: their task_instances row still holds the in-flight
        // `.motrix` placeholder while the tasks row carries the correct
        // finalPath (finalize's rename target, including plugin renames).
        // Restoring the placeholder verbatim breaks reveal-in-folder and
        // delete-with-files. Instances heal too, so the next save()
        // rewrites the DB row and the stale path is gone for good.
        if (
          task.status === TaskStatus.Completed &&
          isTempPath(task.diskPath) &&
          task.finalPath
        ) {
          task.diskPath = task.finalPath
          for (const inst of task.instances) {
            inst.diskPath = task.finalPath
          }
        }
        this.taskManager.set(task.id, task)
        continue
      }

      // In-progress media task (mux/hls/dash). Its coordinator segment
      // downloads + ffmpeg pipeline did not survive the restart, and its
      // instances carry no resumable aria2 uris (mux instance uris:[], gid:null),
      // so it cannot be re-added. Intercept BEFORE the magnet/reAdd paths (an
      // hls seg instance could hold a lone segment uri that reAdd would bogusly
      // createDownload). Keep a pre-existing coordinator Error message; otherwise
      // mark a clear "interrupted by restart, re-add to retry" error.
      if (isMediaKind(pair.task.kind)) {
        const task = await this.markRecoverErrorFromPair(
          pair,
          'task.recovery.startup.mediaInterrupted'
        )
        this.taskManager.set(task.id, task)
        continue
      }

      // Magnet metadata pending — re-issue the metadata-only fetch
      // instead of reAdd. The metadata directory survives across
      // restart because it lives under the OS tmpdir but is recorded
      // in the instance payload.
      if (
        primary &&
        primary.phase === TaskInstancePhase.MagnetMetadataResolution
      ) {
        // MetadataReady: aria2 already finished the metadata fetch
        // (removeMetadataResult ran in MagnetTracker.onComplete before
        // the user closed the app). Don't re-issue — just register
        // the row in TaskManager so the Downloads list still shows
        // it as "Ready" + lets the user retrigger the dialog or
        // remove the task.
        if (pair.task.aggStatus === TaskStatus.MetadataReady) {
          const task = taskRowToDownloadTask(pair.task, pair.instances)
          this.taskManager.set(task.id, task)
          continue
        }
        const task = await this.recoverMagnetMetadata(pair)
        this.taskManager.set(task.id, task)
        continue
      }

      const task = await this.reAddOrMarkErrorFromPair(pair, assertProxyCurrent)
      this.taskManager.set(task.id, task)
    }

    // Restore edits for already-live and terminal tasks, too. A create intent
    // may predate the first task_files snapshot.
    for (const task of this.taskManager.getAll()) {
      if (!task.bt) continue
      try {
        task.bt.selectedFiles =
          replaySelection(task, this.db.getTaskFiles(task.id)) ?? []
      } catch (error) {
        log.warn({ error, taskId: task.id }, 'Invalid persisted BT selection')
      }
    }

    // Recovery-created terminal state is already durable at this point: every
    // path that lands a task in Error during this pass goes through
    // `markRecoverErrorFromPair`, which persists via the shared recovered
    // terminal boundary before returning (directly for the media and Pass-2
    // default cases, or nested inside `recoverMagnetMetadata` /
    // `reAddOrMarkErrorFromPair` for their failure branches). No separate
    // end-of-restore batch save is needed to make that state crash-safe.

    // Nothing above depends on the evictions (aria2GidSet was snapshotted
    // before Pass 1); they only need to settle before restore() returns so
    // startup proceeds against a clean engine.
    await Promise.allSettled(evictions)
  }

  private static readonly LEGACY_LOST_MESSAGE =
    'Task lost: aria2 engine no longer has this download'

  async recoverLegacyTaskLost(assertProxyCurrent?: () => void): Promise<void> {
    const tasks = this.taskManager.getAll()
    for (const task of tasks) {
      if (
        task.status !== TaskStatus.Error ||
        task.errorMessage !== SessionManager.LEGACY_LOST_MESSAGE
      ) {
        continue
      }
      const pair = this.db.getTask(task.id)
      if (!pair) continue
      const fresh = await this.reAddOrMarkErrorFromPair(
        pair,
        assertProxyCurrent
      )
      // reAddOrMarkErrorFromPair's Error outcome already persisted itself via
      // markRecoverErrorFromPair's shared terminal boundary; only its
      // successful-re-add outcome (adoptByPair alone, which never returns
      // Error) still needs this write.
      if (fresh.status !== TaskStatus.Error) {
        await this.runExclusivePersistence(async () => {
          this.db.saveTaskWithInstances(
            await this.buildTaskPayload(fresh, Date.now())
          )
        })
      }
      this.taskManager.set(fresh.id, fresh)
    }
  }

  /**
   * Coalescing alternative to `save()`. Multiple calls within the
   * debounce window are folded into a single underlying save, and
   * all callers receive the same promise so they can `await`
   * durability without burning extra SQLite transactions.
   *
   * Safe to use anywhere `save()` was being invoked as
   * fire-and-forget — semantics improve, cost decreases.
   */
  requestSave(): Promise<void> {
    if (this.stopping) return this.stopPromise ?? Promise.resolve()
    if (this.requestedSave) return this.requestedSave
    this.requestedSave = new Promise<void>((resolve) => {
      this.resolveRequestedSave = resolve
      this.requestedSaveTimer = setTimeout(() => {
        this.requestedSaveTimer = null
        const inFlight = this.save().catch((err) => {
          log.error({ err }, 'requestSave failed')
        })
        // Clear the slot as soon as the save settles so the next
        // burst opens a fresh window. Using `finally`-style chaining
        // on the inFlight promise (.then with both branches) keeps
        // the resolve symmetric across success and failure.
        inFlight.then(
          () => {
            this.requestedSave = null
            this.resolveRequestedSave = null
            resolve()
          },
          () => {
            this.requestedSave = null
            this.resolveRequestedSave = null
            resolve()
          }
        )
      }, REQUEST_SAVE_DEBOUNCE_MS)
    })
    return this.requestedSave
  }

  startAutoSave(intervalMs: number): void {
    if (this.stopping) return
    this.autoSaveIntervalMs = intervalMs
    this.armAutoSaveTimer()
  }

  /**
   * Engine active/idle signal — the polling scheduler derives it from aria2
   * getGlobalStat.numActive and broadcasts Events.EngineActiveChanged. The
   * periodic auto-save only runs while the engine is active; on the
   * active→idle edge it flushes once (so the last byte-count mirror, and any
   * terminal state that falls back to the periodic save, is durable) then
   * stops the timer to avoid rewriting the whole history while idle.
   */
  setEngineActive(active: boolean): void {
    if (this.stopping) return
    if (active === this.engineActive) return
    this.engineActive = active
    if (active) {
      this.armAutoSaveTimer()
    } else {
      void this.save().catch((err) => {
        log.error({ err }, 'idle-flush save failed')
      })
      this.stopAutoSave()
    }
  }

  private armAutoSaveTimer(): void {
    this.stopAutoSave()
    if (!this.engineActive || this.autoSaveIntervalMs === null) return
    this.autoSaveTimer = setInterval(() => {
      void this.save().catch((err) => {
        log.error({ err }, 'auto-save failed')
      })
    }, this.autoSaveIntervalMs)
  }

  stopAutoSave(): void {
    if (this.autoSaveTimer !== null) {
      clearInterval(this.autoSaveTimer)
      this.autoSaveTimer = null
    }
  }

  stopAndDrain(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    this.stopAutoSave()
    if (this.requestedSaveTimer !== null) {
      clearTimeout(this.requestedSaveTimer)
      this.requestedSaveTimer = null
    }
    const resolvePending = this.resolveRequestedSave
    this.stopPromise = this.enqueuePersistence(() => this.saveNow()).finally(
      () => {
        this.requestedSave = null
        this.resolveRequestedSave = null
        resolvePending?.()
      }
    )
    return this.stopPromise
  }

  // ─── Private: pair-based restore helpers (Plan A Task 7) ────

  /**
   * Best-effort removal of an engine row whose task is already durably
   * Error in motrix.db. A live row (the session store re-queued the failed
   * download) must leave the active/waiting sets before its stopped result
   * can be purged; a row that already re-failed only needs the purge.
   * Failures are logged and swallowed — restore must finish, and a row
   * that survives here is retried by the same shield on the next launch.
   */
  private isMediaSegmentRow(aria2: Aria2RawStatus): boolean {
    if (!this.mediaTmpRoot || !aria2.dir) return false
    const relative = path.relative(
      path.resolve(this.mediaTmpRoot),
      path.resolve(aria2.dir)
    )
    return (
      relative === '' ||
      (relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative))
    )
  }

  private async evictEngineRow(
    aria2: Aria2RawStatus,
    failureMessage: string
  ): Promise<void> {
    const stopped =
      aria2.status === 'error' ||
      aria2.status === 'complete' ||
      aria2.status === 'removed'
    let stopError: unknown
    if (!stopped) {
      try {
        await this.adapter.forceRemoveTask(aria2.gid)
      } catch (err) {
        stopError = err
      }
    }
    try {
      // Always attempt the durable purge even if force-remove failed. The row
      // may have become terminal between the list snapshot and this call.
      await this.adapter.removeDownloadResult(aria2.gid)
    } catch (err) {
      log.warn(
        { err, stopError, gid: aria2.gid, engineStatus: aria2.status },
        failureMessage
      )
    }
  }

  private evictResurrectedErrorRow(aria2: Aria2RawStatus): Promise<void> {
    return this.evictEngineRow(
      aria2,
      'restore: failed to evict resurrected errored engine row'
    )
  }

  private mergeTaskFromPair(
    pair: TaskWithInstances,
    matchedInstance: TaskInstanceRow | null,
    aria2: Aria2RawStatus
  ): DownloadTask {
    const now = Date.now()
    const taskPart = pair.task
    const primary = matchedInstance ?? pair.instances[0]
    const saveDir = restoreTaskSaveDirectory(
      taskPart,
      pair.instances,
      aria2.dir
    )
    const derived = derivePathsFromRaw(aria2)
    const persistedCandidate = taskRowToDownloadTask(taskPart, pair.instances)
    const unresolvedDirectMagnet = needsDirectMagnetIdentityResolution({
      ...persistedCandidate,
      saveDir,
    })
    const resolvedDirectMagnetName = unresolvedDirectMagnet
      ? extractResolvedBtNameFromRaw(aria2)
      : null
    const directMagnetPatch = resolvedDirectMagnetName
      ? buildDirectMagnetIdentityPatch({ saveDir }, resolvedDirectMagnetName)
      : null
    const taskName = directMagnetPatch?.name ?? taskPart.name
    const diskPath = directMagnetPatch
      ? directMagnetPatch.diskPath
      : unresolvedDirectMagnet
        ? primary?.diskPath || ''
        : primary?.diskPath || derived.diskPath
    const finalPath = directMagnetPatch
      ? directMagnetPatch.finalPath
      : unresolvedDirectMagnet
        ? taskPart.finalPath || saveDir
        : taskPart.finalPath || derived.finalPath
    const finalName = directMagnetPatch
      ? directMagnetPatch.finalName
      : unresolvedDirectMagnet
        ? taskPart.finalName
        : taskPart.finalName || derived.finalName

    const totalBytes = Number(aria2.totalLength) || taskPart.totalBytes
    const downloadedBytes =
      Number(aria2.completedLength) || taskPart.downloadedBytes
    const sizeWhenDone = Number(aria2.totalLength) || taskPart.sizeWhenDone
    const uploadedBytesBaseline = taskPart.uploadedBytesBaseline
    const uploadedBytes =
      uploadedBytesBaseline +
      unsettledBtUpload(
        pair.instances,
        aria2.gid,
        Number(aria2.uploadLength || 0)
      )
    const fileCount = aria2.files?.length || taskPart.fileCount

    let bt = translateBtExtension(aria2)
    if (bt) {
      bt.isPrivate = taskPart.isPrivate
      if (bt.announceList.length === 0 && taskPart.trackers.length > 0) {
        bt.announceList = taskPart.trackers
        bt.trackers = taskPart.trackers.flat()
      }
    } else if (taskPart.infoHash || taskPart.torrentMetaPath) {
      bt = makeDefaultBtExtension({
        webSeeds: sourceUrisSchema.safeParse(primary?.payload.webSeeds).data,
        trackers: taskPart.trackers.flat(),
        announceList: taskPart.trackers,
        isPrivate: taskPart.isPrivate,
      })
    }

    const engineStatus = translateStatus(aria2)
    // HTTP migration completion still needs its exact live binding verified.
    const status =
      hasLegacyImport(pair) &&
      taskPart.taskType === TaskType.Http &&
      engineStatus === TaskStatus.Completed
        ? taskPart.aggStatus
        : engineStatus
    const terminalFields = applyTerminalTransition(
      terminalFieldsFromRow(taskPart),
      status,
      {
        finishedAt: aria2.status === 'complete' ? now : null,
        ...terminalErrorFields(aria2),
      },
      now
    )

    const updatedInstances = pair.instances.map((inst) => {
      if (matchedInstance && inst.instanceId === matchedInstance.instanceId) {
        const sources = extractUris(aria2)
        return {
          ...inst,
          ...(!hasLegacyImport(pair) &&
          taskPart.kind === TaskKind.Direct &&
          (taskPart.taskType === TaskType.Http ||
            taskPart.taskType === TaskType.Ftp) &&
          sources.length
            ? { uris: sources, uriHash: computeUriHash(sources) }
            : {}),
          ...(!hasLegacyImport(pair) && bt?.webSeeds !== undefined
            ? { payload: { ...inst.payload, webSeeds: bt.webSeeds } }
            : {}),
          gid: aria2.gid,
          ...(directMagnetPatch
            ? { diskPath: directMagnetPatch.diskPath }
            : {}),
          status,
          progress:
            totalBytes > 0
              ? Math.min(100, Math.round((downloadedBytes * 100) / totalBytes))
              : 0,
          totalBytes,
          downloadedBytes,
          uploadedBytes: Number(aria2.uploadLength || 0),
          updatedAt: now,
        }
      }
      return inst
    })

    return {
      id: taskPart.motrixId,
      engineTaskId: aria2.gid,
      name: taskName,
      kind: taskPart.kind,
      type: taskPart.taskType,
      ...terminalFields,
      progress:
        status === TaskStatus.Completed
          ? 1
          : totalBytes > 0
            ? Math.min(1, downloadedBytes / totalBytes)
            : 0,
      totalBytes,
      downloadedBytes,
      downloadSpeed: Number(aria2.downloadSpeed),
      uploadSpeed: Number(aria2.uploadSpeed),
      etaSeconds: computeEta(
        String(totalBytes),
        String(downloadedBytes),
        aria2.downloadSpeed
      ),
      saveDir,
      createdAt: taskPart.createdAt,
      updatedAt: now,
      uris: hasLegacyImport(pair)
        ? (primary?.uris ?? [])
        : extractUris(aria2).length > 0
          ? extractUris(aria2)
          : (primary?.uris ?? []),
      uploadedBytes,
      uploadedBytesBaseline,
      fileCount,
      connections: Number(aria2.connections),
      pieceLength: Number(aria2.pieceLength) || taskPart.pieceLength,
      infoHash: aria2.infoHash ?? taskPart.infoHash,
      metadataProgress: 0,
      priority: taskPart.priority,
      category: taskPart.category,
      dlLimit: 0,
      ulLimit: 0,
      filename: directMagnetPatch?.filename ?? taskPart.name,
      sizeWhenDone,
      bt,
      diskPath,
      finalPath,
      finalName,
      transitionPhase: primary?.transitionPhase ?? TransitionPhase.Idle,
      torrentMetaPath: taskPart.torrentMetaPath,
      source: taskPart.source,
      sourceMeta: taskPart.sourceMeta,
      instances: updatedInstances,
    }
  }

  private adoptByPair(
    pair: TaskWithInstances,
    newGid: string,
    nextStatus = pair.task.aggStatus
  ): DownloadTask {
    const now = Date.now()
    const taskPart = pair.task
    const primary = pair.instances[0]
    const taskType = taskPart.taskType
    const isBtLike = isTorrentLikeType(taskType)
    // Restore the same settled-baseline + current-GID accounting used by the
    // canonical row mapper; retained terminal instances can have stale counters.
    const uploadedBytes =
      taskPart.uploadedBytesBaseline +
      unsettledBtUpload(
        pair.instances,
        primary?.gid ?? '',
        primary?.uploadedBytes ?? 0
      )
    const uploadedBytesBaseline =
      newGid !== primary?.gid ? uploadedBytes : taskPart.uploadedBytesBaseline
    const bt = isBtLike
      ? makeDefaultBtExtension({
          webSeeds: sourceUrisSchema.safeParse(primary?.payload.webSeeds).data,
          ratio:
            taskPart.totalBytes > 0 ? uploadedBytes / taskPart.totalBytes : 0,
          trackers: taskPart.trackers.flat(),
          announceList: taskPart.trackers,
          isPrivate: taskPart.isPrivate,
        })
      : undefined
    const terminalFields = applyTerminalTransition(
      terminalFieldsFromRow(taskPart),
      nextStatus,
      {},
      now
    )
    const retainedIdentity = newGid === primary?.gid

    return restoreMediaProgress({
      id: taskPart.motrixId,
      engineTaskId: newGid,
      name: taskPart.name,
      kind: taskPart.kind,
      type: taskType,
      ...terminalFields,
      // Completed ⇒ 100% even with no byte counts (media tasks persist
      // totalBytes:0; a 0-byte file is also legitimately complete). For a
      // normal completed task downloaded/total already equals 1, so this only
      // changes the totalBytes===0 completed case. Non-completed: byte-derived.
      progress:
        nextStatus === TaskStatus.Completed
          ? 1
          : taskPart.totalBytes > 0
            ? taskPart.downloadedBytes / taskPart.totalBytes
            : 0,
      totalBytes: taskPart.totalBytes,
      downloadedBytes: taskPart.downloadedBytes,
      downloadSpeed: 0,
      uploadSpeed: 0,
      etaSeconds: 0,
      saveDir: restoreTaskSaveDirectory(taskPart, pair.instances),
      createdAt: taskPart.createdAt,
      updatedAt: retainedIdentity ? taskPart.updatedAt : now,
      uris: primary?.uris ?? [],
      uploadedBytes,
      uploadedBytesBaseline,
      fileCount: restoredTaskFileCount(taskPart),
      connections: 0,
      pieceLength: taskPart.pieceLength,
      infoHash: taskPart.infoHash,
      metadataProgress: 0,
      priority: taskPart.priority,
      category: taskPart.category,
      dlLimit: 0,
      ulLimit: 0,
      filename: taskPart.name,
      sizeWhenDone: taskPart.sizeWhenDone,
      diskPath: primary?.diskPath ?? '',
      finalPath: taskPart.finalPath,
      finalName: taskPart.finalName,
      transitionPhase: primary?.transitionPhase ?? TransitionPhase.Idle,
      torrentMetaPath: taskPart.torrentMetaPath,
      bt,
      source: taskPart.source,
      sourceMeta: taskPart.sourceMeta,
      instances: pair.instances.map((inst) =>
        inst.instanceId === primary?.instanceId
          ? {
              ...inst,
              gid: newGid,
              uploadedBytes: retainedIdentity ? inst.uploadedBytes : 0,
              status: nextStatus,
              updatedAt: retainedIdentity ? inst.updatedAt : now,
            }
          : inst
      ),
    })
  }

  private holdTorrentOwner(pair: TaskWithInstances, gid: string) {
    const status = pair.task.aggStatus
    return this.adoptByPair(
      pair,
      gid,
      status === TaskStatus.Completed || status === TaskStatus.Error
        ? status
        : TaskStatus.Paused
    )
  }

  /** An explicit identity conflict disqualifies the old GID for every future
   * remove, retry and resume. Keep the user's independent storage and policy. */
  private async detachReusedTorrentGid(
    pair: TaskWithInstances
  ): Promise<DownloadTask> {
    const previous = this.adoptByPair(pair, '')
    previous.instances[0].gid = null
    if (
      previous.status === TaskStatus.Completed ||
      previous.status === TaskStatus.Error
    ) {
      await this.persistTask(previous)
      return previous
    }
    return this.markRecoverErrorTask(
      previous,
      pair.task.aggStatus,
      'task.recovery.startup.dirtyMetadata'
    )
  }

  /** A stopped-list eviction need not mean that the download was interrupted. */
  private async recoverTorrentResult(
    pair: TaskWithInstances
  ): Promise<DownloadTask | null> {
    const primary = pair.instances[0]
    if (
      primary?.phase !== TaskInstancePhase.BtDownload ||
      !primary.gid ||
      !this.adapter.getTorrentResult
    )
      return null

    const gid = primary.gid
    let result: Awaited<
      ReturnType<NonNullable<EngineAdapter['getTorrentResult']>>
    >
    try {
      result = await this.adapter.getTorrentResult(gid)
    } catch (error) {
      // Retain the original identity for another lookup on restart. Replaying
      // after a timeout could overwrite a successfully completed download.
      log.warn({ error, gid }, 'BT result unavailable, deferring recovery')
      return this.adoptByPair(pair, gid, TaskStatus.Paused)
    }
    if (result === null) return null
    if (
      result.gid !== gid.toLowerCase() ||
      !result.infoHash ||
      !pair.task.infoHash
    ) {
      log.warn(
        { gid },
        'BT result identity is unavailable or differs, deferring recovery'
      )
      return this.adoptByPair(pair, gid, TaskStatus.Paused)
    }

    if (result.infoHash !== pair.task.infoHash.toLowerCase())
      return this.detachReusedTorrentGid(pair)
    const completed = result.status === 'complete'
    const status = completed ? TaskStatus.Completed : TaskStatus.Error
    const task = this.adoptByPair(pair, gid, status)
    const now = Date.now()
    task.updatedAt = now
    if (completed) {
      // Indexed staging still owes the user a rename. The ordinary startup
      // recovery service owns that transaction and its terminal occurrence.
      if (getBtStorageLayout(task) && task.diskPath !== task.finalPath)
        return this.promoteFinalizationCandidate(pair)
      markBtDirectOutputFinalized(task)
      task.downloadedBytes = task.totalBytes
      for (const instance of task.instances) {
        if (instance.gid !== gid) continue
        instance.progress = 100
        instance.downloadedBytes = instance.totalBytes
        instance.updatedAt = now
      }
    } else {
      task.errorMessage = result.errorMessage
    }
    const occurrence = buildTerminalOccurrence(
      terminalSnapshotFromTask(task),
      pair.task.aggStatus,
      'engine'
    )
    await this.persistRecoveredTerminalOccurrence(task, occurrence)
    return task
  }

  private async reAddOrMarkErrorFromPair(
    pair: TaskWithInstances,
    assertProxyCurrent?: () => void
  ): Promise<DownloadTask> {
    const recovered = await this.recoverTorrentResult(pair)
    if (recovered) return recovered
    if (!(await this.canRecoverWrite(pair)))
      return this.markRecoverErrorFromPair(
        pair,
        'task.recovery.startup.resumePathInvalid'
      )
    const taskPart = pair.task
    const primary = pair.instances[0]

    if (taskPart.infoHash || taskPart.torrentMetaPath) {
      if (
        !taskPart.torrentMetaPath ||
        !fs.existsSync(taskPart.torrentMetaPath)
      ) {
        return this.markRecoverErrorFromPair(
          pair,
          'task.recovery.startup.torrentMetaMissing'
        )
      }
      try {
        const restored = taskRowToDownloadTask(taskPart, pair.instances)
        const params = await prepareBtReplay(
          restored,
          await fs.promises.readFile(taskPart.torrentMetaPath),
          'restore',
          this.db.getTaskFiles(restored.id)
        )
        return this.dispatchRecoveryCandidate(
          pair,
          (gid) => this.adapter.addTorrent({ ...params, gid }),
          params.selectedFiles
        )
      } catch (err) {
        log.warn(
          { err, motrixId: taskPart.motrixId },
          'BT re-add failed during restore'
        )
        return this.markRecoverErrorFromPair(
          pair,
          'task.recovery.startup.reAddFailed'
        )
      }
    }

    if (primary && primary.uris.length > 0) {
      let admittedUris: string[]
      try {
        admittedUris = admitDownloadSources(primary.uris, 'recovery', [
          'http',
          'https',
          'ftp',
        ]).map((source) => source.requestUrl)
      } catch (error) {
        if (!(error instanceof DownloadSourceError)) throw error
        return this.markRecoverErrorFromPair(pair, error.message)
      }
      const recipe = parseDirectReplayRecipe(primary.payload)
      if (recipe?.replayability === 'requires-credentials') {
        return this.markRecoverErrorFromPair(
          pair,
          'task.recovery.startup.resumeCredentialsRequired'
        )
      }
      const requestOptions = this.getDirectResourceProxyOptions()

      const plan = await this.directRecoveryPlanner.plan({
        primary,
        finalPath: taskPart.finalPath,
      })
      if (plan.kind === 'finalization-candidate') {
        return this.promoteFinalizationCandidate(pair)
      }
      if (plan.kind === 'blocked') {
        return this.markRecoverErrorFromPair(
          pair,
          plan.reason === 'checkpoint-missing'
            ? 'task.recovery.startup.resumeCheckpointMissing'
            : 'task.recovery.startup.resumePathInvalid'
        )
      }
      if (
        plan.kind === 'invalid' ||
        !plan.diskPath ||
        !plan.saveDir ||
        !plan.filename
      ) {
        return this.markRecoverErrorFromPair(
          pair,
          'task.recovery.startup.resumePathInvalid'
        )
      }

      const resumePolicy =
        plan.kind === 'checkpoint'
          ? 'checkpoint'
          : plan.reason === 'temp-file-empty'
            ? 'sequential-prefix'
            : 'none'
      let ifRange: string | null = null
      const metadataProfile = canMirrorAria2MetadataHeaders(
        this.adapter.getFeatureReport?.()
      )
        ? resolveDirectResourceMetadataProfile(this.adapter)
        : null
      if (plan.kind === 'checkpoint' && metadataProfile === null) {
        return this.markRecoverErrorFromPair(
          pair,
          'task.recovery.startup.resumeValidationFailed'
        )
      }
      if (plan.kind === 'checkpoint' && !recipe?.resourceValidator) {
        return this.markRecoverErrorFromPair(
          pair,
          'task.recovery.startup.resumeValidationFailed'
        )
      }
      if (plan.kind === 'checkpoint' && recipe?.resourceValidator) {
        if (primary.uris.length !== 1) {
          return this.markRecoverErrorFromPair(
            pair,
            'task.recovery.startup.resumeValidationFailed'
          )
        }
        const validationStartedAt = Date.now()
        const validation =
          requestOptions &&
          canMirrorAria2MetadataHeaders(this.adapter.getFeatureReport?.())
            ? await this.directResourceValidator.verify(
                admittedUris[0],
                recipe.resourceValidator,
                requestOptions
              )
            : { outcome: 'unverifiable' as const, ifRange: null }
        assertProxyCurrent?.()
        if (validation.outcome !== 'unchanged') {
          log.warn(
            {
              taskId: taskPart.motrixId,
              ...validation,
              validatorKind: recipe.resourceValidator.kind,
              proxyConfigured: requestOptions
                ? Boolean(requestOptions.proxy)
                : null,
              elapsedMs: Math.max(0, Date.now() - validationStartedAt),
            },
            'Startup HTTP resume validation failed'
          )
          const errorDetailKey =
            validation.outcome === 'source-changed'
              ? 'task.recovery.startup.resumeSourceChanged'
              : validation.outcome === 'range-unsupported'
                ? 'task.recovery.startup.resumeRangeUnsupported'
                : 'task.recovery.startup.resumeValidationFailed'
          return this.markRecoverErrorFromPair(pair, errorDetailKey)
        }
        ifRange = validation.ifRange
      }
      const retainRequestContext = Boolean(
        recipe &&
          admittedUris.length === 1 &&
          /^https?:/i.test(admittedUris[0]) &&
          (await this.adapter.supportsDirectTaskRetry?.())
      )
      const retryPair: TaskWithInstances = {
        ...pair,
        instances: pair.instances.map((instance) =>
          instance === primary
            ? {
                ...instance,
                payload: updateDirectReplayRetention(
                  instance.payload,
                  retainRequestContext
                ),
              }
            : instance
        ),
      }
      return this.dispatchRecoveryCandidate(retryPair, (gid) => {
        assertProxyCurrent?.()
        return this.adapter.createDownload({
          uris: admittedUris,
          ...(retainRequestContext ? { retainRequestContext: true } : {}),
          gid,
          saveDir: plan.saveDir as string,
          filename:
            plan.kind === 'checkpoint'
              ? (plan.filename as string)
              : path.basename(taskPart.finalPath),
          deferFilePublication: true,
          connections: recipe?.connections,
          ...(plan.kind !== 'checkpoint' || metadataProfile === null
            ? {}
            : { directResourceMetadataProfile: metadataProfile }),
          ...(requestOptions?.userAgent === undefined
            ? {}
            : { userAgent: requestOptions.userAgent }),
          ...(ifRange ? { headers: { 'If-Range': ifRange } } : {}),
          pause: taskPart.aggStatus === TaskStatus.Paused,
          resumePolicy,
        })
      })
    }

    return this.markRecoverErrorFromPair(
      pair,
      'task.recovery.startup.dirtyMetadata'
    )
  }

  /**
   * Recover a completed transfer whose final publication has not yet been
   * committed. TaskRecoveryService will reconcile the durable rename intent.
   */
  private async promoteFinalizationCandidate(
    pair: TaskWithInstances
  ): Promise<DownloadTask> {
    const now = Date.now()
    const task = taskRowToDownloadTask(pair.task, pair.instances)
    task.status = TaskStatus.Finalizing
    task.updatedAt = now
    for (const instance of task.instances) {
      instance.status = TaskStatus.Finalizing
      instance.updatedAt = now
    }
    setTaskTransitionPhase(task, TransitionPhase.Renaming)
    await this.persistTask(task)
    return task
  }

  /**
   * Persist the replacement GID before dispatching it. If the app crashes
   * after aria2 accepts the task (or the RPC response is lost), the next
   * restore pass owns that exact GID and cannot mint a duplicate public task.
   */
  private async dispatchRecoveryCandidate(
    pair: TaskWithInstances,
    dispatch: (gid: string) => Promise<string>,
    selectedFiles?: number[]
  ): Promise<DownloadTask> {
    const gid = newEngineTaskId(undefined, 'SessionManager recovery')
    const nextStatus = this.statusAfterSuccessfulReAdd(pair)
    const candidate = this.adoptByPair(pair, gid, nextStatus)
    if (candidate.bt) {
      if (selectedFiles) candidate.bt.selectedFiles = selectedFiles
      // The replacement uses addTorrent with the already committed selection,
      // never a confirmation request intended for the lost magnet owner.
      for (const instance of candidate.instances) {
        if (instance.gid !== gid) continue
        instance.payload = { ...instance.payload }
        delete instance.payload.pendingTorrentSelection
      }
    }
    await this.persistTask(candidate)

    try {
      const actualGid = await dispatch(gid)
      if (actualGid.toLowerCase() !== gid.toLowerCase()) {
        throw new Error(
          `Engine returned gid ${actualGid} instead of reserved gid ${gid}`
        )
      }
      return candidate
    } catch (err) {
      log.warn(
        { err, motrixId: pair.task.motrixId, gid },
        'engine re-add failed during restore'
      )

      let cleanupComplete = false
      try {
        await this.adapter.forceRemoveTask(gid)
      } catch (cleanupError) {
        log.debug(
          { err: cleanupError, motrixId: pair.task.motrixId, gid },
          'restore re-add force-remove did not settle'
        )
      }
      try {
        await this.adapter.removeDownloadResult(gid)
        cleanupComplete = true
      } catch (cleanupError) {
        log.warn(
          { err: cleanupError, motrixId: pair.task.motrixId, gid },
          'restore re-add result cleanup failed'
        )
      }

      return cleanupComplete
        ? this.markRecoverErrorFromPair(
            pair,
            'task.recovery.startup.reAddFailed'
          )
        : this.markRecoverErrorTask(
            candidate,
            pair.task.aggStatus,
            'task.recovery.startup.reAddFailed'
          )
    }
  }

  /**
   * Land a restored task in Error with a specific, localized detail key —
   * used by every startup-recovery site that gives up on resuming a task
   * (BT re-add failed, torrent metadata missing, dirty/unidentifiable
   * metadata, an interrupted media pipeline, magnet metadata re-issue
   * failed). Persists the transition through the occurrence path (cause
   * 'recovery') instead of relying solely on restore()'s end-of-pass batch
   * saveNow(). SessionManager holds no OccurrenceDispatcher reference —
   * restore() always completes before drainAtStartup() runs in both
   * shells' bootstrap (main/index.ts, server/index.ts), so persisting the
   * occurrence undispatched here is safe: drainAtStartup() delivers it once
   * the dispatcher drains the outbox.
   */
  private async markRecoverErrorFromPair(
    pair: TaskWithInstances,
    errorDetailKey: string
  ): Promise<DownloadTask> {
    const previousStatus = pair.task.aggStatus
    const primary = pair.instances[0]
    const task = this.adoptByPair(pair, primary?.gid ?? '')
    return this.markRecoverErrorTask(task, previousStatus, errorDetailKey)
  }

  private async markRecoverErrorTask(
    task: DownloadTask,
    previousStatus: TaskStatus,
    errorDetailKey: string
  ): Promise<DownloadTask> {
    const now = Date.now()
    const errored: DownloadTask = {
      ...task,
      ...applyTerminalTransition(
        task,
        TaskStatus.Error,
        { errorDetailKey, errorMessage: null, errorDetailParams: null },
        now
      ),
      updatedAt: now,
      transitionPhase: TransitionPhase.Idle,
      instances: task.instances.map((instance) => ({
        ...instance,
        status: TaskStatus.Error,
        transitionPhase: TransitionPhase.Idle,
        updatedAt: now,
      })),
    }

    const occurrence = buildTerminalOccurrence(
      terminalSnapshotFromTask(errored),
      previousStatus,
      'recovery'
    )
    await this.persistRecoveredTerminalOccurrence(errored, occurrence)

    return errored
  }

  private persistRecoveredTerminalOccurrence(
    task: DownloadTask,
    occurrence: TaskOccurrence | null
  ): Promise<void> {
    if (occurrence && this.terminalOccurrencePersistence) {
      return this.terminalOccurrencePersistence(task, occurrence)
    }
    return this.persistTaskWithOccurrence(task, occurrence)
  }

  private statusAfterSuccessfulReAdd(pair: TaskWithInstances): TaskStatus {
    if (pair.task.aggStatus === TaskStatus.Paused) return TaskStatus.Paused
    if (
      pair.task.aggStatus === TaskStatus.Completed ||
      pair.task.aggStatus === TaskStatus.Error
    ) {
      return isTorrentLikeType(pair.task.taskType)
        ? TaskStatus.Seeding
        : TaskStatus.Downloading
    }
    return pair.task.aggStatus
  }

  /** Re-issue the aria2 metadata-only fetch for a persisted
   *  magnet_metadata_resolution instance. The metadata directory
   *  (recorded in `instance.payload.metadataDir`) is re-used so the
   *  partial metadata aria2 may have saved last session is honoured.
   *  Updates the instance gid in db (the old gid is dead — aria2 does
   *  not preserve metadata-only gids across restart). Returns the
   *  DownloadTask to install in TaskManager so the Downloads list
   *  shows the task in fetching_metadata state immediately. */
  private async recoverMagnetMetadata(
    pair: TaskWithInstances
  ): Promise<DownloadTask> {
    if (!(await this.canRecoverWrite(pair)))
      return this.markRecoverErrorFromPair(
        pair,
        'task.recovery.startup.resumePathInvalid'
      )
    const now = Date.now()
    const taskPart = pair.task
    const primary = pair.instances[0]
    const magnetUri = primary.uris[0]
    const metadataDir =
      typeof primary.payload.metadataDir === 'string'
        ? primary.payload.metadataDir
        : ''

    if (!magnetUri || !metadataDir) {
      return this.markRecoverErrorFromPair(
        pair,
        'task.recovery.startup.dirtyMetadata'
      )
    }

    try {
      const uris = admitDownloadSources([magnetUri], 'recovery', [
        'magnet',
      ]).map((source) => source.requestUrl)
      const newGid = await this.adapter.fetchMagnetMetadata({
        uri: uris[0],
        saveDir: metadataDir,
        engineTaskId: primary.gid ?? undefined,
      })

      const updatedInstance: TaskInstanceRow = {
        ...primary,
        gid: newGid,
        updatedAt: now,
      }
      this.db.replaceInstances(taskPart.motrixId, [updatedInstance])

      return {
        id: taskPart.motrixId,
        engineTaskId: newGid,
        name: taskPart.name,
        kind: taskPart.kind,
        type: taskPart.taskType,
        status: TaskStatus.FetchingMetadata,
        progress: 0,
        totalBytes: 0,
        downloadedBytes: 0,
        downloadSpeed: 0,
        uploadSpeed: 0,
        etaSeconds: 0,
        saveDir: taskPart.finalPath,
        createdAt: taskPart.createdAt,
        updatedAt: now,
        finishedAt: null,
        errorMessage: null,
        uris: primary.uris,
        uploadedBytes: 0,
        uploadedBytesBaseline: 0,
        fileCount: 0,
        connections: 0,
        pieceLength: taskPart.pieceLength,
        infoHash: taskPart.infoHash,
        errorCode: null,
        errorDetailKey: null,
        errorDetailParams: null,
        diagnosisRevision: 0,
        metadataProgress: 0,
        priority: taskPart.priority,
        category: taskPart.category,
        dlLimit: 0,
        ulLimit: 0,
        filename: taskPart.name,
        sizeWhenDone: 0,
        source: taskPart.source,
        sourceMeta: taskPart.sourceMeta,
        diskPath: primary.diskPath,
        finalPath: taskPart.finalPath,
        finalName: '',
        transitionPhase: TransitionPhase.Idle,
        torrentMetaPath: null,
        instances: [updatedInstance],
      }
    } catch (err) {
      log.warn(
        { err, motrixId: taskPart.motrixId },
        'magnet metadata re-issue failed during restore'
      )
      return this.markRecoverErrorFromPair(
        pair,
        'task.recovery.startup.reAddFailed'
      )
    }
  }

  private adoptTask(aria2: Aria2RawStatus): DownloadTask {
    const base = translateRawToTask(aria2)
    const now = Date.now()
    const id = newTaskId()
    return {
      ...base,
      id,
      createdAt: now,
      updatedAt: now,
      priority: 0,
      category: null,
      instances: base.instances.map((i) => ({ ...i, motrixId: id })),
    }
  }
}

function resolveDirectResourceMetadataProfile(
  adapter: EngineAdapter
): DirectResourceMetadataProfile | null {
  if (!adapter.getDirectResourceMetadataProfile) return null
  try {
    return adapter.getDirectResourceMetadataProfile()
  } catch {
    return null
  }
}

function synthesizePrimaryInstance(
  task: DownloadTask,
  now: number
): TaskInstanceRow {
  const isHttpLike =
    task.type === TaskType.Http ||
    task.type === TaskType.Ftp ||
    task.type === TaskType.Metalink
  const isBtLike = isTorrentLike(task)
  return {
    instanceId: `synth:${task.id}`,
    motrixId: task.id,
    // task.engineTaskId defaults to '' (see makeDownloadTask); an empty engine
    // gid must persist as NULL, not '' — see MotrixDatabase.serializeInstance.
    gid: task.engineTaskId || null,
    phase: isBtLike
      ? TaskInstancePhase.BtDownload
      : TaskInstancePhase.HttpDownload,
    status: task.status,
    progress: Math.min(100, Math.round(task.progress * 100)),
    totalBytes: task.totalBytes,
    downloadedBytes: task.downloadedBytes,
    uploadedBytes: task.uploadedBytes,
    diskPath: task.diskPath,
    transitionPhase: task.transitionPhase,
    uris: task.uris,
    uriHash: isHttpLike ? computeUriHash(task.uris) : null,
    payload: {},
    createdAt: task.createdAt,
    updatedAt: now,
  }
}

/** Serialize an already-normalized domain snapshot without filesystem IO. */
export function taskPersistenceGraph(
  task: DownloadTask,
  now: number,
  infoHash: string | null
): TaskWithInstances {
  const taskRow: TaskRow = {
    motrixId: task.id,
    name: task.name,
    kind: task.kind,
    taskType: task.type,
    category: task.category,
    priority: task.priority,
    tags: null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    saveDir: task.saveDir,
    finalPath: task.finalPath,
    finalName: task.finalName,
    torrentMetaPath: task.torrentMetaPath,
    infoHash: infoHash,
    totalBytes: task.totalBytes,
    downloadedBytes: task.downloadedBytes,
    sizeWhenDone: task.sizeWhenDone,
    fileCount: task.fileCount,
    isPrivate: task.bt?.isPrivate ?? false,
    // .torrent-native announceList from polling
    // (translateBtExtension reads tellStatus.bittorrent.announceList).
    // We deliberately do NOT persist `bt-tracker` option content
    // (effective trackers, ~200 rows of global trackers) — that's
    // runtime state, reconstructible from settings.
    trackers: task.bt?.announceList ?? [],
    pieceLength: task.pieceLength,
    aggStatus: task.status,
    finishedAt: task.finishedAt,
    errorMessage: task.errorMessage,
    errorCode: task.errorCode,
    errorDetailKey: task.errorDetailKey,
    errorDetailParams: task.errorDetailParams,
    diagnosisRevision: task.diagnosisRevision,
    uploadedBytesBaseline: task.uploadedBytesBaseline,
    source: task.source,
    sourceMeta: task.sourceMeta,
  }

  const instances: TaskInstanceRow[] =
    task.instances.length > 0
      ? // Keep the instance's own updatedAt; do NOT re-stamp it to the
        // save time. The field has no consumer (write-only) and the
        // gratuitous per-save now-stamp made every persisted instance
        // look changed, defeating the unchanged-row skip in
        // saveTasksBatch.
        task.instances.map((inst) => ({ ...inst, motrixId: task.id }))
      : [synthesizePrimaryInstance(task, now)]

  if (!hasLegacyImport(task)) {
    for (const instance of instances) {
      if (instance.gid !== task.engineTaskId) continue
      if (task.kind === TaskKind.Bt && task.bt?.webSeeds !== undefined)
        instance.payload = { ...instance.payload, webSeeds: task.bt.webSeeds }
      else if (
        task.kind === TaskKind.Direct &&
        (task.type === TaskType.Http || task.type === TaskType.Ftp) &&
        task.uris.length > 0
      ) {
        instance.uris = task.uris
        instance.uriHash = computeUriHash(task.uris)
      }
    }
  }
  return { task: taskRow, instances }
}
