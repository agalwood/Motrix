import type { EnginePerformanceProfile } from '@shared/constants/engine-performance-profiles'
import type { BtVerificationResult } from '@shared/schemas/bt-storage'
import type {
  BtTransferChange,
  BtTransferPolicy,
  BtTransferSettings,
} from '@shared/schemas/bt-transfer-policy'
import type {
  LegacyCheckpointImport,
  LegacyCheckpointInspection,
  LegacyCheckpointReceipt,
  LegacyCheckpointReconcile,
  LegacyCheckpointReconciliation,
} from '@shared/schemas/legacy-checkpoint'
import type {
  DiscoveryEdit,
  MagnetResolution,
  TrackerReport,
} from '@shared/schemas/magnet-resolution'
import type {
  TorrentManifest,
  TorrentManifestRecord,
} from '@shared/schemas/torrent-manifest'
import type { TorrentSelection } from '@shared/schemas/torrent-selection'
import type {
  EngineCapability,
  EngineFeatureReport,
} from '@shared/types/engine'
import type { EngineTaskOptions } from '@shared/types/engine-task-options'
import type {
  HistoryFilter,
  HistorySearchQuery,
  RequeueResult,
} from '@shared/types/history'
import type { TaskPeer } from '@shared/types/peer'
import type { TaskPiecesResult } from '@shared/types/pieces'
import type { GlobalStats } from '@shared/types/stats'
import type { DownloadTask, TaskFile } from '@shared/types/task'
import type { TaskCookieDiagnostic } from './task-cookie-error'

export interface OutputFilePath {
  /** Engine-neutral, zero-based file index. */
  fileIndex: number
  /** Output path relative to `saveDir`. */
  relativePath: string
}

/**
 * Engine-neutral policy for re-attaching an existing direct-download output.
 *
 * - `none`: create a new download without resume-specific engine options.
 * - `checkpoint`: resume only through the engine's native control/checkpoint
 *   metadata.
 * - `sequential-prefix`: resume an already-verified contiguous file prefix.
 */
export type DownloadResumePolicy = 'none' | 'checkpoint' | 'sequential-prefix'

/**
 * Versioned aria2 HTTP request shape mirrored by DirectResourceValidator.
 * Callers may persist only the identifier; it contains no header values or
 * credentials.
 */
export const DIRECT_RESOURCE_METADATA_PROFILE =
  'aria2-http-baseline-v2' as const
export type DirectResourceMetadataProfile =
  typeof DIRECT_RESOURCE_METADATA_PROFILE

export interface AddTorrentParams {
  transferPolicy?: BtTransferPolicy
  /** Exact task webseed override; undefined keeps metainfo defaults, [] clears them. */
  webSeeds?: readonly string[]
  /** Bound to the exact stored bytes; used only for an engine-verified replay. */
  verifiedManifest?: TorrentManifestRecord
  /** Internal migration path: keeps original trackers and pins verification/no-seeding options. */
  legacyCheckpointActivation?: { token: string; targetPath: string }
  /** Read-only durable metadata source for an authorized legacy BT task. */
  durableMetadata?: { path: string; digest: string }
  metadata: Uint8Array
  saveDir: string
  /** Optional caller-reserved aria2 GID. aria2 accepts exactly 16
   * hexadecimal characters; adapters must reject any other shape before
   * dispatching engine work. */
  gid?: string
  /** Zero-based indices in the complete torrent file list, including padding positions. */
  selectedFiles?: number[]
  /** Optional per-file mapping relative to outputRoot, or saveDir when absent.
   * The adapter translates indices and option syntax to the target engine. */
  outputFilePaths?: OutputFilePath[]
  /** Trusted absolute payload root, independent of the engine metadata directory. */
  outputRoot?: string
  /** Seeding minutes; zero disables the time limit. Omitted uses current defaults. */
  seedTime?: number
  seedRatio?: number
  btSeedUnverified?: boolean
  pause?: boolean
  // Tells aria2 to hash-check existing data files at the saveDir instead of
  // bailing out with errorCode=13 ("File exists, but a control file does
  // not exist"). Used by SessionManager when re-adding a task whose data
  // file is still on disk from a prior session.
  checkIntegrity?: boolean
  /** Verified adoption must not inherit overwrite, rename or unchecked-seeding settings. */
  preserveExistingFiles?: boolean
  isPrivate?: boolean
  /** Prefer early and late pieces for a metadata-confirmed video-only
   * torrent. Concrete adapters translate this product policy. */
  prioritizePreviewPieces?: boolean
  // ── create-path additions ──
  /** Per-task limits in bytes per second; zero means unlimited. */
  dlLimit?: number
  ulLimit?: number
  trackers?: string[]
}

/** An in-memory HTTP cookie, scoped by the engine on every request. */
export interface DownloadCookie {
  name: string
  value: string
  domain: string
  path?: string
  hostOnly?: boolean
  secure?: boolean
  httpOnly?: boolean
  /** Unix milliseconds; omitted for a session cookie. */
  expiresAt?: number
}

export interface PreparedDownloadCookies {
  cookies: DownloadCookie[]
  discarded: TaskCookieDiagnostic[]
}

export interface HttpOutput {
  state: 'downloading' | 'ready' | 'publishing' | 'published'
  hostControlled: boolean
  paused: boolean
  sourcePath?: string
  finalPath?: string
  length?: number
  error?: string
}

export interface CreateDownloadParams {
  /** Hold closed HTTP output for host hooks, then let the engine publish it. */
  deferFilePublication?: boolean
  /** Require durable native request retention; fail if the engine changed. */
  retainRequestContext?: boolean
  /** Explicit in-place legacy HTTP activation after content verification. */
  legacyCheckpointActivation?: { token: string; targetPath: string }
  uris: string[]
  saveDir: string
  /** Optional caller-reserved aria2 GID. aria2 accepts exactly 16
   * hexadecimal characters; adapters must reject any other shape before
   * dispatching engine work. */
  gid?: string
  filename?: string
  headers?: Record<string, string>
  /** An explicit task context, including an empty isolated store. Never persist. */
  cookies?: readonly DownloadCookie[]
  /** Effective engine User-Agent pinned for this request lifecycle. */
  userAgent?: string
  /**
   * Internal proof that ambient aria2 HTTP options were compatible when the
   * matching metadata request ran. Aria2 adapters re-check the profile before
   * dispatch and pin the corresponding per-task request options.
   */
  directResourceMetadataProfile?: DirectResourceMetadataProfile
  // ── create-path additions (was Aria2TaskRequestAdapter) ──
  /** Requested per-server connections. Adapter maps to split +
   *  max-connection-per-server. Caller is responsible for clamping. */
  connections?: number
  proxy?: string
  /** Explicit bypass context for verified legacy HTTP restoration. */
  noProxy?: string
  /** Zero-based torrent file positions; absent means all files. */
  selectedFiles?: number[]
  seedRatio?: number
  trackers?: string[]
  /** Piece size required by explicit checkpoint import. */
  pieceLength?: number
  priority?: number
  category?: string
  /** Per-task limits in bytes per second; zero means unlimited. */
  dlLimit?: number
  ulLimit?: number
  pause?: boolean
  /** Defaults to `none`. Callers must select a recovery policy explicitly. */
  resumePolicy?: DownloadResumePolicy

  // Tuning hints
  performanceProfile?: EnginePerformanceProfile
  totalSizeBytes?: number
  protocol?: 'http' | 'ftp' | 'sftp' | 'bt' | 'magnet' | 'metalink'
  isMultiFile?: boolean

  // Explicit override
  split?: number
  minSplitSize?: number
}

/** Host-owned policy, invoked after a durable GID owner exists and before dispatch. */
export type BtTrackerPolicy = (input: {
  engineGid?: string
  metadata?: Uint8Array
  manual: string[]
  isPrivate?: boolean
  /** Trusted native manifest or checksum-bound replay, including info-only v2. */
  verifiedPrivacy?: boolean
}) => Promise<{ trackers: string[]; isPrivate: boolean }>

export interface LegacyBtBindingProof {
  engineTaskId: string
  saveDir: string
  infoHash: string
  files: Array<{ path: string; length: number }>
  selectedFiles: number[]
  trackers: string[]
  isPrivate: boolean
}
export interface LegacyHttpBindingProof {
  engineTaskId: string
  saveDir: string
  targetPath: string
  uri: string
  expected: { totalBytes: number; pieceBytes: number }
  entityTag: string
  fileIdentity: { device: string; inode: string }
  /** Ephemeral original context required before the first unpause; never persisted. */
  request?: Pick<
    CreateDownloadParams,
    'headers' | 'userAgent' | 'proxy' | 'noProxy'
  >
}

export interface BtStorageBinding {
  source: string
  target: string
  multiFile: boolean
}

export interface BtEngineStorage {
  /** False only for a genuinely absent or terminal engine owner. */
  pause(gid: string, infoHash: string): Promise<boolean>
  assertPaused(gid: string, infoHash: string): Promise<void>
  bind(
    gid: string,
    infoHash: string,
    binding: BtStorageBinding,
    preflight: boolean
  ): Promise<void>
  recheck(
    gid: string,
    infoHash: string,
    onProgress: (checked: number, total: number) => void
  ): Promise<BtVerificationResult>
}

export interface EngineAdapter {
  readonly btStorage?: BtEngineStorage
  canEditMagnetTrackers?(): boolean
  fetchMagnetMetadata(params: {
    discoveryTrackers?: string[]
    uri: string
    saveDir: string
    engineTaskId?: string
  }): Promise<string>
  getTrackerReports?(engineTaskId: string): Promise<TrackerReport[]>
  getMagnetTrackers?(engineTaskId: string): Promise<string[]>
  setMagnetTrackers?(input: DiscoveryEdit): Promise<void>
  getMagnetResolution?(engineTaskId: string): Promise<MagnetResolution | null>
  /** Durable result after the live/stopped task has been evicted. Only null proves absence. */
  getTorrentResult?(engineTaskId: string): Promise<{
    gid: string
    infoHash: string | null
    status: 'complete' | 'error'
    errorMessage: string | null
  } | null>
  getTorrentMetadata(engineTaskId: string): Promise<{
    data: string
    awaitingSelection: boolean
    manifest?: TorrentManifest
  }>
  confirmTorrentSelection(
    engineTaskId: string,
    selection: TorrentSelection
  ): Promise<void>

  holdHttpOutput?(engineTaskId: string): Promise<HttpOutput>
  getHttpOutput?(engineTaskId: string): Promise<HttpOutput>
  finalizeHttpOutput?(
    engineTaskId: string,
    action: 'publish' | 'external',
    path?: string
  ): Promise<void>
  /** Prove the original output, source and version-pinned HTTP request belong to this GID. */
  verifyLegacyHttpBinding?(input: LegacyHttpBindingProof): Promise<boolean>
  /** Prove exact native BT ownership, selection and safe restoration options. */
  verifyLegacyBtBinding?(input: LegacyBtBindingProof): Promise<boolean>
  configureBtTrackerPolicy?(policy: BtTrackerPolicy): void
  /** Replace supplemental trackers while preserving original torrent announce tiers. */
  setTaskBtTracker(engineTaskId: string, trackers: string[]): Promise<void>
  connect(): Promise<void>
  disconnect(): Promise<void>
  getCapabilities(): EngineCapability

  /**
   * Engine feature report detected at connect time. Includes version and
   * runtime capability flags (hasBtSeedUnverified, hasSqlitePersistence, ...).
   * Returns conservative defaults before `connect()` has run.
   */
  getFeatureReport(): EngineFeatureReport

  /**
   * Return the currently reproducible HTTP request profile, or null when
   * ambient engine options (headers/cookies/auth/etc.) make metadata probing
   * unsafe. Optional for non-aria2 adapters and lightweight test doubles.
   */
  getDirectResourceMetadataProfile?(): DirectResourceMetadataProfile | null

  createDownload(params: CreateDownloadParams): Promise<string>
  /** Side-effect-free credential adaptation. Diagnostics must never contain credentials. */
  prepareDownloadCookies?(
    cookies: readonly DownloadCookie[]
  ): PreparedDownloadCookies
  pauseTask(engineTaskId: string): Promise<void>
  resumeTask(engineTaskId: string): Promise<void>
  /** Engine-owned HTTP continuation; credentials remain inside the engine. */
  supportsDirectTaskRetry?(): Promise<boolean>
  canRetryDirectTask?(input: {
    engineTaskId: string
    uri: string
    outputPath: string
  }): Promise<boolean>
  retryDirectTask?(input: {
    engineTaskId: string
    uri: string
    outputPath: string
  }): Promise<void>
  removeTask(engineTaskId: string): Promise<void>

  /**
   * Forcefully stop a task without graceful tracker shutdown. Required by
   * BT finalize: an active seeding task ignores `removeDownloadResult`
   * (that RPC only clears stopped/error/removed rows), so we must transition
   * it out of `active` before the result row can be cleaned and the new
   * post-rename gid can be added without a leftover GID lingering.
   */
  forceRemoveTask(engineTaskId: string): Promise<void>

  /**
   * Read all options of an engine task by gid. Returns null when
   * the gid is no longer in the engine (FIFO eviction or restart).
   * Other engine errors propagate.
   */
  getEngineTaskOptions(engineTaskId: string): Promise<EngineTaskOptions | null>

  /** Pause every active/waiting task at the engine level. */
  pauseAll(): Promise<void>

  /** Resume every paused task at the engine level. */
  resumeAll(): Promise<void>

  /**
   * Move a task in the engine queue.
   * - 'POS_SET' sets the absolute position to `pos`.
   * - 'POS_CUR' shifts by `pos` slots (negative = up, positive = down).
   * - 'POS_END' anchors `pos` from the end of the queue.
   * Returns the new absolute position.
   */
  changePosition(
    engineTaskId: string,
    pos: number,
    how: 'POS_SET' | 'POS_CUR' | 'POS_END'
  ): Promise<number>

  getTaskStatus(engineTaskId: string): Promise<DownloadTask | null>
  getTaskFiles(engineTaskId: string): Promise<TaskFile[]>
  getBtTransferSettings?(engineTaskId: string): Promise<BtTransferSettings>
  changeBtTransferSettings?(
    engineTaskId: string,
    change: BtTransferChange
  ): Promise<void>
  /** Resolve only after the engine has committed its new file view. */
  renameTaskFile?(
    engineTaskId: string,
    fileIndex: number,
    oldPath: string,
    newPath: string
  ): Promise<TaskFile[]>

  /** Task-level download sources or BT webseeds; wire file indices stay in the adapter. */
  getTaskSources?(engineTaskId: string): Promise<string[]>
  replaceTaskSources?(
    engineTaskId: string,
    previous: readonly string[],
    next: readonly string[]
  ): Promise<void>

  /** Apply zero-based file selection. The engine handles wire indexing and padding. */
  setSelectedFiles(
    engineTaskId: string,
    indices: readonly number[]
  ): Promise<void>

  /**
   * Fetch piece state for an engine-backed download task.
   *
   * Returns `null` if the engine has no record of `engineTaskId`. Bitfield can
   * be large, so call only while the consumer is viewing the visualization;
   * it is deliberately excluded from the ListTasks hot path.
   */
  getTaskPieces(engineTaskId: string): Promise<TaskPiecesResult | null>

  /**
   * Fetch the live peer list for a BT task.
   *
   * - Returns `[]` for non-BT tasks or when the engine has no record of
   *   the task — aria2 raises in the latter case; we swallow it because
   *   the renderer polls and a transient miss is not actionable.
   * - The list is unbounded (a large swarm can return hundreds of peers);
   *   the renderer is expected to virtualize.
   */
  getTaskPeers(engineTaskId: string): Promise<TaskPeer[]>

  getGlobalStats(): Promise<GlobalStats>

  /**
   * Add a BT task from raw torrent metadata bytes.
   * Returns the new engineTaskId (gid).
   */
  addTorrent(params: AddTorrentParams): Promise<string>

  /**
   * Read a task’s supplemental tracker addresses. Original metainfo tiers
   * remain owned by the torrent and are not editable through this method.
   */
  getTaskBtTracker(engineTaskId: string): Promise<string[]>

  /**
   * Remove a task's result row from the engine's internal list.
   * Idempotent: returns normally if the result is already gone.
   */
  removeDownloadResult(engineTaskId: string): Promise<void>

  /**
   * Whether the engine holds a resumable checkpoint for the download written
   * to `outputPath`, answered from the store it actually reads (a control
   * file, or aria2.db under sqlite3 persistence). Null when the engine
   * cannot answer; callers then fall back to the `.aria2` control file.
   */
  getCheckpointStatus?(outputPath: string): Promise<'present' | 'absent' | null>

  /** Live capability check; compiled-in support alone does not authorize import. */
  supportsLegacyCheckpointImport?(): Promise<boolean>
  /** HTTP checkpoint import is available and ambient cumulative headers are absent. */
  supportsLegacyHttpActivation?(): Promise<boolean>
  /** Both checkpoint import and read-only torrent restoration are available live. */
  supportsLegacyBtActivation?(): Promise<boolean>
  /** Inspect bounded opaque legacy bytes without opening or writing payloads. */
  inspectLegacyCheckpoint?(
    bytes: Uint8Array
  ): Promise<LegacyCheckpointInspection>
  /** Persist a native checkpoint and idempotent receipt without starting a task. */
  importLegacyCheckpoint?(
    input: LegacyCheckpointImport
  ): Promise<LegacyCheckpointReceipt>
  /** Reconcile an uncertain import, sealing invalid receipts so they cannot revive. */
  reconcileLegacyCheckpoint?(
    input: LegacyCheckpointReconcile
  ): Promise<LegacyCheckpointReconciliation>

  /**
   * Batch variant of {@link removeDownloadResult}, executed in bounded
   * chunks. Entries are attempted in array order and each outcome is
   * reported independently, `Promise.allSettled`-shaped — an already-gone
   * id counts as fulfilled (same idempotent contract as the single form).
   * Never throws: a transport-level failure is reported as rejected
   * entries for the failed chunk and everything after it, so confirmed
   * cleanups survive and a retry re-attempts only what failed.
   */
  removeDownloadResults(
    engineTaskIds: readonly string[]
  ): Promise<PromiseSettledResult<void>[]>

  /**
   * Current upload byte count for an active or recently-removed task.
   * Returns 0 if the task is not found.
   */
  getUploadLength(engineTaskId: string): Promise<number>

  /**
   * List all active + waiting tasks with their info hashes.
   * Used by TaskRecoveryService to match persisted tasks to aria2 state.
   */
  listActiveAndWaiting(): Promise<Array<{ gid: string; infoHash?: string }>>
  /** In engine order, optionally scoped to a member's current FIFO. */
  listWaitingTaskIds(memberGid?: string): Promise<string[]>

  /**
   * List all stopped (completed/errored/removed) tasks.
   * Used by TaskRecoveryService.
   */
  listStopped(): Promise<Array<{ gid: string; infoHash?: string }>>

  /**
   * Count completed/errored/removed history rows. Requires the engine
   * to be built and started with SQLite3 persistence enabled; otherwise
   * the underlying RPC error ("SQLite3 persistence is not enabled")
   * propagates unwrapped. Raises EngineProtocolError if the engine
   * returns a non-numeric count.
   */
  getHistoryCount(filter?: HistoryFilter): Promise<number>

  /**
   * Paginated search over persisted download history. Returns DownloadTask
   * objects (DB-rebuilt entries lack BT piece hashes — see fork doc K-1).
   */
  searchHistory(
    query: HistorySearchQuery,
    offset: number,
    num: number
  ): Promise<DownloadTask[]>

  /**
   * Export the current in-memory active+waiting state to an aria2
   * input-file at the given path. Does not touch the persistence DB.
   */
  exportSession(filePath: string): Promise<void>

  /**
   * Recreate a download from a finished history row. The strategy field
   * reports which fallback the engine selected (debug/tooltip surface).
   */
  requeueFromHistory(
    engineTaskId: string,
    overrides?: Record<string, string>
  ): Promise<RequeueResult>

  /** Verified magnet info is ready for native file selection. */
  onTorrentMetadataReady(handler: (engineTaskId: string) => void): () => void

  /** Subscribe to BT payload completion notifications. */
  onBtDownloadComplete(handler: (engineTaskId: string) => void): () => void

  /**
   * Subscribe to aria2.onDownloadComplete notifications.
   * For BT tasks this fires only after seeding is over.
   */
  onDownloadComplete(handler: (engineTaskId: string) => void): () => void

  /**
   * Subscribe to aria2.onDownloadError notifications.
   */
  onDownloadError(handler: (engineTaskId: string) => void): () => void
}
