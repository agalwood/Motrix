import type { SecretStore } from '@core/plugin/capabilities/secret-store'
import type { MotrixDatabase } from '@core/session/motrix-database'
import { taskPersistenceGraph } from '@core/session/session-manager'
import { admitTaskCreateRequest } from '@core/task/source-admission'
import type { TaskManager } from '@core/task/task-manager'
import { taskCreateRequestSchema } from '@shared/schemas/add-task'
import { mediaReopenSchema } from '@shared/schemas/media-selection'
import {
  mediaSelectionPhase,
  selectionInstancePhase,
} from '@shared/types/media-selection-task'
import {
  type DownloadTask,
  makeDownloadTask,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import { z } from 'zod'
import type { SelectionEntry } from './media-selection-queue'
import { publishSubtitleFile } from './subtitle-files'

/** A normal task graph and its private draft commit together. Renderer task
 * snapshots contain only the phase marker, never proxy headers or captions. */
export class MediaSelectionRecords {
  constructor(
    private readonly db: MotrixDatabase,
    private readonly tasks: TaskManager,
    private readonly publish: () => void,
    private readonly secrets: SecretStore,
    private readonly cleanup?: (taskId: string) => Promise<void>
  ) {}
  discardParts(id: string) {
    void this.cleanup?.(id).catch(() => {}) // Orphan pruning retries on startup.
  }
  async protect(entry: SelectionEntry): Promise<SelectionEntry> {
    const { request } = entry
    if (
      entry.protectedOptions ||
      request.type !== 'http' ||
      (!request.headers.length && !request.proxy)
    )
      return entry
    const protectedOptions = await this.secrets.encrypt(
      JSON.stringify({
        id: entry.id,
        owner: entry.owner,
        headers: request.headers,
        proxy: request.proxy,
      })
    )
    return { ...entry, protectedOptions }
  }

  async unlock(entry: SelectionEntry): Promise<SelectionEntry> {
    if (!entry.protectedOptions || entry.request.type !== 'http') return entry
    const options = z
      .object({
        id: z.literal(entry.id),
        owner: z.literal(entry.owner),
        headers: z.array(z.object({ name: z.string(), value: z.string() })),
        proxy: z.string().optional(),
      })
      .parse(JSON.parse(await this.secrets.decrypt(entry.protectedOptions)))
    return {
      ...entry,
      request: {
        ...entry.request,
        headers: options.headers,
        proxy: options.proxy,
      },
    }
  }

  // Keep the original user page separate from short-lived CDN URLs. The
  // encrypted value is bound to the public task ID and the submitting owner.
  async remember(entry: SelectionEntry, key: string) {
    if (entry.request.type !== 'http' || !this.secrets.available()) return
    const taskId = entry.taskId ?? entry.id
    const token = await this.secrets.encrypt(
      JSON.stringify({
        taskId,
        owner: entry.owner,
        request: { ...entry.request, requestId: taskId, mediaFormatKey: key },
        subtitles: entry.choice?.subtitles ?? [],
      })
    )
    const task = this.tasks.getById(taskId)
    if (!task) return
    const primary = task.instances[0]
    const pending = mediaSelectionPhase(task)
    if (!primary || (!pending && primary.payload.createRequestId !== entry.id))
      return
    const markAdmitted = !pending && !primary.payload.mediaReplay
    if (
      !this.db.saveMediaReplay(
        entry.id,
        taskId,
        token,
        markAdmitted ? primary.instanceId : undefined
      )
    )
      return
    if (!primary.payload.mediaReplay) {
      primary.payload = { ...primary.payload, mediaReplay: true }
      if (markAdmitted) this.publish()
    }
  }

  async replay(taskId: string, owner: string) {
    const token = this.db.getMediaReplay(taskId)
    if (!token) throw new Error('Media source unavailable')
    const data = z
      .object({
        taskId: z.literal(taskId),
        owner: z.literal(owner),
        request: taskCreateRequestSchema,
        subtitles: mediaReopenSchema.shape.subtitles,
      })
      .safeParse(JSON.parse(await this.secrets.decrypt(token)))
    if (!data.success) throw new Error('Media source unavailable')
    const request = admitTaskCreateRequest(data.data.request)
    if (
      request.type !== 'http' ||
      request.requestId !== taskId ||
      request.uris.length !== 1 ||
      !request.mediaFormatKey
    )
      throw new Error('Invalid media source')
    return {
      request,
      formatKey: request.mediaFormatKey,
      subtitles: data.data.subtitles,
      url: request.uris[0],
    }
  }

  read() {
    return (
      this.db.database
        .prepare('SELECT selection_json FROM media_selections ORDER BY rowid')
        .all() as { selection_json: string }[]
    ).map((r) => JSON.parse(r.selection_json) as unknown)
  }
  publishSubtitle(
    taskId: string,
    source: string,
    target: string,
    bytes: Buffer
  ) {
    return publishSubtitleFile(this.db.database, taskId, source, target, bytes)
  }
  admittedTask(id: string) {
    return this.tasks
      .getAll()
      .find((t) => t.instances.some((i) => i.payload.createRequestId === id))
  }
  has(id: string) {
    return !!this.db.database
      .prepare('SELECT 1 FROM media_selections WHERE id=?')
      .get(id)
  }
  save(entry: SelectionEntry, retry?: DownloadTask) {
    const request = entry.request
    if (
      request.type === 'http' &&
      (request.headers.length || request.proxy) &&
      !entry.protectedOptions
    )
      throw new Error('Cannot persist unprotected media request options')
    const stored = entry.protectedOptions
      ? { ...entry, request: { ...request, headers: [], proxy: undefined } }
      : entry
    const parent = entry.taskId ?? entry.id
    const prior = this.tasks.getById(parent)
    const pending = prior && mediaSelectionPhase(prior)
    const existing = this.db.getTask(parent)
    if (
      retry &&
      (retry !== prior ||
        retry.status !== TaskStatus.Error ||
        existing?.task.aggStatus !== TaskStatus.Error ||
        entry.taskId ||
        entry.phase !== 'inspecting')
    )
      throw new Error('Stale media retry')
    const owned =
      !retry &&
      existing?.instances.some((i) => i.payload.createRequestId === entry.id)
    if (
      existing &&
      !selectionInstancePhase(existing.instances[0]) &&
      !entry.taskId &&
      !retry &&
      !owned
    )
      throw new Error('Media task ID is already in use')
    const phase = entry.phase
    const needsRow = !entry.taskId && !owned && phase !== 'subtitles'
    if (!existing && entry.taskId) return false
    if (owned && !entry.taskId && !this.has(entry.id)) return false
    const now = Date.now()
    const title =
      (entry.request.type === 'http' && entry.request.filename?.trim()) ||
      entry.catalog?.title ||
      new URL(entry.url).hostname
    const status =
      phase === 'inspecting' || phase === 'starting'
        ? TaskStatus.FetchingMetadata
        : TaskStatus.MetadataReady
    const row =
      needsRow && (!pending || pending !== phase || prior.name !== title)
        ? makeDownloadTask({
            id: parent,
            name: title,
            type: TaskType.Http,
            kind: TaskKind.Direct,
            saveDir: entry.request.saveDir,
            createdAt: prior?.createdAt ?? entry.createdAt,
            ...(prior
              ? { priority: prior.priority, category: prior.category }
              : {}),
            updatedAt: now,
            status,
            filename: '',
            finalName: '',
            finalPath: '',
            diskPath: '',
            source: 'user',
            sourceMeta: null,
            instances: [
              {
                instanceId: `selection:${parent}`,
                motrixId: parent,
                gid: null,
                phase: TaskInstancePhase.HttpDownload,
                status,
                progress: 0,
                totalBytes: 0,
                downloadedBytes: 0,
                uploadedBytes: 0,
                diskPath: '',
                transitionPhase: TransitionPhase.Idle,
                uris: [],
                uriHash: null,
                payload: {
                  mediaSelectionPhase: phase,
                  ...(entry.retryKey ? { mediaRetry: true } : {}),
                },
                createdAt: prior?.createdAt ?? entry.createdAt,
                updatedAt: now,
              },
            ],
          })
        : undefined
    this.db.database.transaction(() => {
      if (row)
        this.db.saveTaskWithInstances(taskPersistenceGraph(row, now, null))
      this.db.database
        .prepare(
          'INSERT INTO media_selections(id,task_id,selection_json) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,selection_json=excluded.selection_json'
        )
        .run(entry.id, parent, JSON.stringify(stored))
    })()
    if (row) {
      this.tasks.set(parent, row)
      this.publish()
    }
    return true
  }
  remove(id: string) {
    const task = this.tasks.getById(id)
    const waiting =
      task &&
      mediaSelectionPhase(task) &&
      selectionInstancePhase(this.db.getTask(id)?.instances[0])
    this.db.database.transaction(() => {
      this.db.database
        .prepare('DELETE FROM media_selections WHERE id=?')
        .run(id)
      if (waiting) this.db.deleteTask(id)
    })()
    if (waiting) {
      if (task.instances[0].payload.mediaRetry) this.discardParts(id)
      this.tasks.remove(id)
      this.publish()
    }
  }
}
