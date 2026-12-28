import { AsyncLocalStorage } from 'node:async_hooks'
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import type { EventBus } from '@core/events/event-bus'
import { getLogger } from '@core/logger'
import { normalizeProxyUrl } from '@core/proxy/aria2-proxy-routing'
import { SelectionTimer } from '@core/task/selection-timer'
import { admitTaskCreateRequest } from '@core/task/source-admission'
import {
  selectedMediaFormat,
  validMediaChoice as validChoice,
} from '@shared/lib/media-choice'
import { classifyMediaUrl } from '@shared/lib/media-url'
import { Events } from '@shared/protocol/events'
import {
  type TaskCreateCommandResult,
  type TaskCreateRequest,
  taskCreateRequestSchema,
} from '@shared/schemas/add-task'
import { mediaFormatKeySchema } from '@shared/schemas/media-format'
import {
  type MediaCatalog,
  type MediaChoice,
  type MediaWaitingItem,
  mediaChoiceSchema,
  mediaPreviewActionSchema,
  mediaReopenSchema,
  mediaSelectionActionSchema,
  mediaWaitingItemSchema,
} from '@shared/schemas/media-selection'
import { hasMediaReplay } from '@shared/types/media-selection-task'
import type { MediaSettings } from '@shared/types/settings'
import { type DownloadTask, TaskStatus } from '@shared/types/task'
import { getTaskRetryKind } from '@shared/types/task-actions'
import { z } from 'zod'
import { MediaDraftPreviews, previewFailure } from './media-draft-previews'
import type { MediaSelectionRecords } from './media-selection-records'
import type { ShellYtdlpResolver } from './ytdlp/host-resolver'

const entrySchema = mediaWaitingItemSchema.extend({
  createdAt: z.number().finite(),
  owner: z.string(),
  request: taskCreateRequestSchema,
  protectedOptions: z.string().optional(),
  held: z.boolean(),
  useDefaultWhenReady: z.boolean(),
  choice: mediaChoiceSchema.nullable(),
  taskId: z.string().nullable(),
  retryKey: mediaFormatKeySchema.optional(),
})
export type SelectionEntry = z.infer<typeof entrySchema>
type Entry = SelectionEntry
const defaults: MediaChoice = { height: null, subtitles: [] }
interface Deps {
  records: MediaSelectionRecords
  userDataDir: string
  events?: Pick<EventBus, 'on' | 'off'>
  tool: Pick<ShellYtdlpResolver, 'inspect' | 'subtitles'>
  settings: () => MediaSettings
  owner?: () => string
  resumeOwner?: (owner: string, operation: () => Promise<void>) => Promise<void>
  validateRoute?: (proxy: string | undefined) => void
  create: (request: TaskCreateRequest) => Promise<TaskCreateCommandResult>
  directory: (dir: string) => Promise<string>
  task: (id: string) => DownloadTask | undefined
  runTaskMutation: (
    ids: readonly string[],
    operation: () => Promise<void>
  ) => Promise<void>
  changed: () => void
}
// A catalog can be shared by many format choices. Keep only the selected
// subtitle descriptors once a task is committed to an exact format.
function exactCatalog(catalog: MediaCatalog, key: string, choice: MediaChoice) {
  const format = catalog.formats?.find((row) => row.key === key)
  if (
    !format ||
    choice.formatKey ||
    choice.height !== null ||
    (format.kind === 'audio' && choice.subtitles.length)
  )
    return null
  const subtitles = catalog.subtitles.filter((track) =>
    choice.subtitles.includes(track.key)
  )
  if (subtitles.length !== choice.subtitles.length) return null
  return {
    title: format.entry?.title || catalog.title,
    heights: [],
    defaultHeight: null,
    subtitles,
  }
}
function publicItem(entry: Entry, catalogId?: string): MediaWaitingItem {
  const { id, url, deadline, phase, reason, taskId, catalog } = entry
  return {
    id,
    url,
    deadline,
    phase,
    reason,
    taskId,
    title: catalog?.title,
    choice: id === catalogId ? entry.choice : undefined,
    catalog: id === catalogId ? catalog : null,
  }
}
/** Durable choices belong to the downloader. Closing the dialog cannot stop its deadlines. */
export class MediaSelectionQueue {
  private readonly entries = new Map<string, Entry>()
  private readonly work = new Map<string, Promise<void>>()
  private readonly contexts = new Map<string, <T>(fn: () => T) => T>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly timer = new SelectionTimer()
  private readonly dir: string
  private retryAt = 0
  private running = false
  private stopped = false

  private readonly previews: MediaDraftPreviews
  preview(raw: unknown) {
    if (this.stopped) throw new Error('Media selection is stopping')
    const action = mediaPreviewActionSchema.parse(raw)
    if (action.action === 'reopen') return this.reopen(action.id)
    const settings = this.deps.settings()
    return this.previews.handle(
      raw,
      this.deps.owner?.() ?? '',
      settings.ytdlpEnabled,
      this.deps.validateRoute,
      settings.autoDetectMediaLinks !== false
    )
  }
  private async reopen(id: string) {
    await this.initialization
    const task = this.deps.task(id)
    const owner = this.deps.owner?.() ?? ''
    if (
      !this.running ||
      !task ||
      !hasMediaReplay(task) ||
      task.status !== TaskStatus.Completed
    )
      throw new Error('Media source unavailable')
    const { request, url, formatKey, subtitles } =
      await this.deps.records.replay(id, owner)
    if (
      this.deps.task(id) !== task ||
      task.status !== TaskStatus.Completed ||
      !this.running
    )
      throw new Error('Media task changed')
    if (request.proxy) {
      const endpoint = normalizeProxyUrl(request.proxy.trim())
      if (
        !endpoint ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        endpoint.protocol !== 'http:' ||
        endpoint.pathname !== '/'
      )
        throw new Error('Invalid saved media proxy')
    }
    return mediaReopenSchema.parse({
      url,
      formatKey,
      subtitles,
      saveDir: task.saveDir || request.saveDir,
      filename: request.filename,
      proxy: request.proxy,
    })
  }

  async retryTask(id: string, retire: (task: DownloadTask) => Promise<void>) {
    await this.initialization
    const owner = this.deps.owner?.() ?? ''
    const previous = this.deps.task(id)
    if (
      !this.running ||
      !previous ||
      getTaskRetryKind(previous) !== 'media-retry' ||
      !this.deps.settings().ytdlpEnabled
    )
      throw new Error('Media retry unavailable')
    const { request, url, formatKey, subtitles } =
      await this.deps.records.replay(id, owner)
    this.deps.validateRoute?.(request.proxy)
    const saveDir = await this.deps.directory(
      previous.saveDir || request.saveDir
    )
    if (this.entries.size >= 1000 && !this.entries.has(id))
      throw new Error('Too many pending media selections')
    const entry = await this.deps.records.protect({
      id,
      owner,
      url,
      createdAt: previous.createdAt,
      request: {
        ...request,
        saveDir,
        filename: previous.finalName || request.filename,
        mediaFormatKey: undefined,
        parseAsVideo: true,
      },
      phase: 'inspecting',
      reason: null,
      deadline: null,
      taskId: null,
      catalog: null,
      held: true,
      useDefaultWhenReady: true,
      retryKey: formatKey,
      choice: { height: null, subtitles },
    })
    await this.deps.runTaskMutation([id], async () => {
      const current = () =>
        this.running &&
        this.deps.task(id) === previous &&
        getTaskRetryKind(previous) === 'media-retry' &&
        this.deps.settings().ytdlpEnabled &&
        !this.work.has(id)
      if (!current()) throw new Error('Media task changed')
      await retire(previous)
      if (!current() || !this.deps.records.save(entry, previous))
        throw new Error('Media task changed')
      this.entries.set(id, entry)
      if (owner && !this.deps.resumeOwner)
        this.contexts.set(owner, AsyncLocalStorage.snapshot())
      this.deps.changed()
      this.schedule()
    })
  }

  constructor(private readonly deps: Deps) {
    this.previews = new MediaDraftPreviews(deps.tool)
    this.dir = path.join(deps.userDataDir, 'media-selections')
  }
  private initialization?: Promise<void>
  start() {
    if (!this.stopped && !this.initialization) {
      this.initialization = this.initialize()
      void this.initialization.catch(() =>
        getLogger('media-selection').warn('Media selection recovery failed')
      )
    }
    return this.initialization
  }
  private async initialize() {
    for (const raw of this.deps.records.read()) {
      let entry = entrySchema.parse(raw)
      if (entry.protectedOptions) {
        try {
          entry = await this.deps.records.unlock(entry)
        } catch {
          entry = {
            ...entry,
            phase: 'failed',
            reason: 'locked-options',
            deadline: null,
          }
          this.deps.records.save(entry)
        }
      } else {
        // Upgrade earlier plaintext journals in place before exposing recovered tasks.
        entry = await this.deps.records.protect(entry)
        if (entry.protectedOptions) this.deps.records.save(entry)
      }
      // Older builds retained an original page only while subtitles were pending.
      if (
        entry.taskId &&
        entry.request.type === 'http' &&
        entry.reason !== 'locked-options'
      ) {
        const task = this.deps.task(entry.taskId)
        const key =
          entry.request.mediaFormatKey ??
          entry.choice?.formatKey ??
          (entry.catalog &&
            entry.choice &&
            selectedMediaFormat(entry.catalog, entry.choice)?.key)
        if (task && key && !hasMediaReplay(task)) {
          // A locked legacy choice must not prevent the other owners' queue
          // entries from becoming available.
          await this.deps.records
            .remember(entry, key)
            .catch(() =>
              getLogger('media-selection').warn(
                'Could not retain legacy media choice'
              )
            )
        }
      }
      this.entries.set(entry.id, entry)
    }
    // Import file journals from builds predating real waiting task records.
    if (existsSync(this.dir))
      for (const file of readdirSync(this.dir)) {
        if (!/^[a-f\d-]{36}\.json$/i.test(file)) continue
        const location = path.join(this.dir, file)
        let entry: Entry
        try {
          const raw = JSON.parse(readFileSync(location, 'utf8'))
          entry = entrySchema.parse({
            ...raw,
            createdAt: raw.createdAt ?? Math.round(statSync(location).mtimeMs),
          })
          if (file !== `${entry.id}.json`) continue
        } catch {
          getLogger('media-selection').warn(
            { file },
            'Unreadable media selection journal entry'
          )
          continue
        }
        if (!this.entries.has(entry.id)) {
          // An older process could have committed the transfer just before updating its journal.
          const admitted =
            !entry.taskId && this.deps.records.admittedTask(entry.id)
          if (admitted) {
            if (!entry.choice?.subtitles.length) {
              rmSync(location)
              continue
            }
            entry = {
              ...entry,
              phase: 'subtitles',
              taskId: admitted.id,
              deadline: null,
            }
          }
          entry = await this.deps.records.protect(entry)
          if (this.deps.records.save(entry)) this.entries.set(entry.id, entry)
        }
        rmSync(location)
      }
    if (this.stopped) return
    this.running = true
    this.deps.events?.on(Events.SettingsChanged, this.updateDeadlines)
    this.deps.events?.on(Events.TaskUpdated, this.wake)
    this.updateDeadlines()
  }
  private save(entry: Entry, notify = true) {
    if (this.entries.has(entry.id) && !this.deps.records.has(entry.id)) {
      this.entries.delete(entry.id)
      return
    }
    if (!this.deps.records.save(entry)) {
      this.remove(entry.id)
      return
    }
    this.entries.set(entry.id, entry)
    if (notify) this.deps.changed()
  }
  private remove(id: string) {
    this.controllers.get(id)?.abort()
    this.deps.records.remove(id)
    const owner = this.entries.get(id)?.owner
    this.entries.delete(id)
    if (owner && ![...this.entries.values()].some((e) => e.owner === owner))
      this.contexts.delete(owner)
    this.deps.changed()
  }
  private wake = () => this.schedule()
  private updateDeadlines = () => {
    const settings = this.deps.settings()
    const auto =
      settings.ytdlpEnabled &&
      settings.selectBeforeDownload &&
      settings.autoDownloadAfterSelectionTimeout
    for (const e of this.entries.values()) {
      if (
        e.phase !== 'ready' ||
        e.catalog?.defaultAvailable === false ||
        e.held ||
        e.useDefaultWhenReady
      )
        continue
      if (auto && e.deadline === null)
        this.save({ ...e, deadline: Date.now() + 60_000 })
      if (!auto && e.deadline !== null) this.save({ ...e, deadline: null })
    }
    this.schedule()
  }
  private schedule() {
    this.timer.clear()
    if (!this.running || !this.entries.size) return
    let next = Infinity
    for (const entry of this.entries.values()) {
      if (
        this.work.has(entry.id) ||
        entry.phase === 'failed' ||
        (entry.owner &&
          !this.deps.resumeOwner &&
          !this.contexts.has(entry.owner))
      )
        continue
      if (entry.phase === 'ready') {
        if (entry.useDefaultWhenReady) next = 0
        else if (entry.deadline !== null)
          next = Math.min(next, Math.max(0, entry.deadline - Date.now()))
      } else if (entry.phase === 'subtitles' && this.work.size < 3) {
        const task = entry.taskId && this.deps.task(entry.taskId)
        if (
          !task ||
          task.status === TaskStatus.Removed ||
          task.status === TaskStatus.Completed
        )
          next = 0
        else if (!this.deps.events) next = Math.min(next, 1000)
      } else if (this.work.size < 3) next = 0
    }
    if (!Number.isFinite(next)) return
    this.timer.after(Math.max(next, this.retryAt - Date.now()), () => {
      try {
        this.tick()
      } catch {
        this.storageFailure()
        this.schedule()
      }
    })
  }
  private storageFailure() {
    this.retryAt = Date.now() + 5000
    getLogger('media-selection').warn(
      'Could not persist media selection progress; retrying'
    )
  }
  private tick() {
    for (const e of this.entries.values()) {
      if (!this.deps.records.has(e.id)) {
        this.entries.delete(e.id)
        continue
      }
      if (this.work.has(e.id)) continue
      const resumeOwner = this.deps.resumeOwner
      const run =
        e.owner && resumeOwner
          ? (fn: () => Promise<void>) => resumeOwner(e.owner, fn)
          : (this.contexts.get(e.owner) ??
            (e.owner === '' ? (fn: () => Promise<void>) => fn() : undefined))
      if (!run) continue
      if (
        e.phase === 'ready' &&
        e.deadline !== null &&
        !this.deps.settings().autoDownloadAfterSelectionTimeout
      )
        this.save({ ...e, deadline: null })
      const due =
        e.phase === 'ready' &&
        (e.useDefaultWhenReady ||
          (e.deadline !== null &&
            this.deps.settings().autoDownloadAfterSelectionTimeout &&
            Date.now() >= e.deadline))
      if (e.phase === 'failed' || (e.phase === 'ready' && !due)) continue
      if (e.phase === 'subtitles') {
        const task = e.taskId && this.deps.task(e.taskId)
        if (!task || task.status === TaskStatus.Removed) {
          this.remove(e.id)
          continue
        }
        if (task.status !== TaskStatus.Completed) continue
      }
      if (due)
        this.save({
          ...e,
          phase: 'starting',
          choice: e.useDefaultWhenReady ? (e.choice ?? defaults) : defaults,
          deadline: null,
        })
      if (this.work.size >= 3) continue
      // Only the active slots are non-removable. Waiting formats retain their
      // verified compact catalog and can be cancelled before extraction.
      if (
        e.phase === 'inspecting' &&
        e.request.type === 'http' &&
        e.request.mediaFormatKey &&
        e.catalog
      )
        this.save({ ...e, phase: 'starting' })
      const entry = this.entries.get(e.id)
      if (!entry) continue
      const controller = new AbortController()
      this.controllers.set(entry.id, controller)
      const operation = Promise.resolve()
        .then(() => run(() => this.advance(entry, controller.signal)))
        .catch((error: unknown) => {
          const current = this.entries.get(entry.id)
          if (
            this.running &&
            current?.phase === entry.phase &&
            current.request === entry.request
          )
            this.save({
              ...current,
              phase: 'failed',
              reason:
                entry.phase === 'inspecting'
                  ? previewFailure(error)
                  : entry.phase,
              deadline: null,
            })
        })
        .catch(() => this.storageFailure())
        .finally(() => {
          this.controllers.delete(entry.id)
          this.work.delete(entry.id)
          this.schedule()
        })
      this.work.set(entry.id, operation)
    }
    this.schedule()
  }
  private async advance(entry: Entry, signal: AbortSignal) {
    signal.throwIfAborted()
    const req = entry.request
    if (req.type !== 'http') throw new Error('Invalid media request')
    if (!this.deps.settings().ytdlpEnabled)
      throw new Error('Media extraction disabled')
    this.deps.validateRoute?.(req.proxy)
    if (entry.phase === 'inspecting') {
      const catalog = await this.deps.tool.inspect(entry.url, req.proxy, signal)
      signal.throwIfAborted()
      const current = this.entries.get(entry.id)
      if (current?.phase !== 'inspecting' || current.request !== entry.request)
        return
      if (req.mediaFormatKey) {
        const selected =
          current.choice &&
          exactCatalog(catalog, req.mediaFormatKey, current.choice)
        this.save({
          ...current,
          catalog: selected,
          phase: selected ? 'inspecting' : 'failed',
          reason: selected ? null : 'format',
          deadline: null,
        })
        return
      }
      if (catalog.formats?.length === 0) {
        this.save({
          ...current,
          phase: 'failed',
          reason: 'unsupported',
          deadline: null,
          catalog: null,
        })
        return
      }
      if (current.retryKey) {
        const row = catalog.formats?.find((f) => f.key === current.retryKey)
        const choice = {
          formatKey: current.retryKey,
          height: row?.height ?? null,
          subtitles: current.choice?.subtitles ?? [],
        }
        const valid = !!row && validChoice(catalog, choice)
        this.save({
          ...current,
          catalog,
          phase: 'ready',
          held: true,
          deadline: null,
          reason: valid ? null : 'format',
          choice: valid ? choice : null,
          useDefaultWhenReady: valid,
        })
        return
      }
      const needsNewChoice =
        !!current.choice && !validChoice(catalog, current.choice)
      this.save({
        ...current,
        held: current.held || needsNewChoice,
        catalog,
        phase: 'ready',
        choice:
          current.choice && validChoice(catalog, current.choice)
            ? current.choice
            : null,
        useDefaultWhenReady:
          current.useDefaultWhenReady &&
          validChoice(catalog, current.choice ?? defaults),
        deadline:
          catalog.defaultAvailable !== false &&
          !current.held &&
          !needsNewChoice &&
          this.deps.settings().selectBeforeDownload &&
          this.deps.settings().autoDownloadAfterSelectionTimeout
            ? Date.now() + 60_000
            : null,
      })
    } else if (entry.phase === 'starting') {
      const choice = entry.choice ?? defaults
      let key = req.mediaFormatKey
      if (!key) {
        // Height-only journals predate exact keys. Reinspect them under the
        // original owner and proxy before resolving the compact choice.
        const current = entry.catalog?.formats
          ? entry.catalog
          : await this.deps.tool.inspect(entry.url, req.proxy, signal)
        signal.throwIfAborted()
        const selected = selectedMediaFormat(current, choice)
        if (!selected || !validChoice(current, choice)) {
          this.save({
            ...entry,
            phase: 'failed',
            reason: 'format',
            deadline: null,
          })
          return
        }
        key = selected.key
      }
      await this.deps.records.remember(entry, key)
      signal.throwIfAborted()
      const result = await this.deps.create({
        ...req,
        requestId: entry.id,
        mediaFormatKey: key,
      })
      if (result.outcome === 'invalid-source' || result.outcome === 'conflict')
        throw new Error('Media creation failed')
      if (entry.retryKey && this.deps.task(result.taskId)?.engineTaskId)
        this.deps.records.discardParts(entry.id)
      if (choice.subtitles.length)
        this.save({ ...entry, phase: 'subtitles', taskId: result.taskId })
      else this.remove(entry.id)
    } else if (entry.phase === 'subtitles' && entry.taskId) {
      const task = this.deps.task(entry.taskId)
      if (!task || task.status !== TaskStatus.Completed || !task.finalPath)
        return
      const videoPath = task.finalPath
      const dir = await this.deps.directory(path.dirname(videoPath))
      const keys = new Set(entry.choice?.subtitles)
      const tracks = entry.catalog?.subtitles.filter((t) => keys.has(t.key))
      if (!tracks?.length || tracks.length !== keys.size)
        throw new Error('Missing subtitle track')
      for (const track of tracks) {
        signal.throwIfAborted()
        const current = this.entries.get(entry.id)
        if (!current?.choice || current.phase !== 'subtitles') return
        await this.deps.tool.subtitles(
          entry.url,
          req.proxy,
          path.join(dir, path.basename(videoPath)),
          [track],
          signal,
          (source, target, bytes) =>
            this.deps.runTaskMutation([task.id], async () => {
              signal.throwIfAborted()
              const live = this.deps.task(task.id)
              if (
                !live ||
                live.status !== TaskStatus.Completed ||
                live.finalPath !== videoPath ||
                !this.deps.records.has(entry.id)
              )
                throw new Error('Subtitle task no longer current')
              await this.deps.records.publishSubtitle(
                task.id,
                source,
                target,
                bytes
              )
            })
        )
        const remaining = current.choice.subtitles.filter(
          (key) => key !== track.key
        )
        if (remaining.length)
          this.save({
            ...current,
            choice: { ...current.choice, subtitles: remaining },
          })
      }
      this.remove(entry.id)
    }
  }
  async handle(raw: unknown) {
    await this.initialization
    if (!this.running) throw new Error('Media selection is not ready')
    const action = mediaSelectionActionSchema.parse(raw)
    for (const id of this.entries.keys())
      if (!this.deps.records.has(id)) this.entries.delete(id)
    const owner = this.deps.owner?.() ?? ''
    if (
      owner &&
      !this.deps.resumeOwner &&
      !this.contexts.has(owner) &&
      (action.action === 'prepare' ||
        [...this.entries.values()].some((e) => e.owner === owner))
    ) {
      // Bind unattended work to the authenticated NAS request, never to a different operator.
      this.contexts.set(owner, AsyncLocalStorage.snapshot())
      this.schedule()
    }
    if (action.action === 'prepare') {
      const settings = this.deps.settings()
      if (!settings.ytdlpEnabled) throw new Error('Media extraction disabled')
      const batch = new Map<string, Entry>()
      const directories = new Map<string, string>()
      for (const input of action.requests) {
        const req = admitTaskCreateRequest(input)
        if (req.type !== 'http' || req.uris.length !== 1)
          throw new Error('Expected one media page per task')
        const url = req.uris[0],
          kind = classifyMediaUrl(url)
        if (
          req.parseAsVideo === false ||
          (!req.mediaFormatKey &&
            !req.parseAsVideo &&
            settings.autoDetectMediaLinks === false)
        )
          throw new Error('Media extraction not requested')
        if (
          kind !== 'video-page' &&
          (kind !== 'unknown' ||
            !req.parseAsVideo ||
            !/^https?:\/\//i.test(url))
        )
          throw new Error('Expected a video page')
        if (!req.requestId) throw new Error('A selection requires a request ID')
        const id = req.requestId
        let saveDir = directories.get(req.saveDir)
        if (!saveDir) {
          saveDir = await this.deps.directory(req.saveDir)
          directories.set(req.saveDir, saveDir)
        }
        const request = { ...req, requestId: id, saveDir }
        const prior = this.entries.get(id) ?? batch.get(id)
        if (prior) {
          if (
            prior.owner !== owner ||
            JSON.stringify(prior.request) !== JSON.stringify(request)
          )
            throw new Error('Conflicting selection request')
          continue
        }
        if (this.entries.size + batch.size >= 1000)
          throw new Error('Too many pending media selections')
        const option = action.options?.[id]
        if (
          req.mediaHeight ||
          (req.mediaFormatKey &&
            (option?.mode !== 'download' ||
              option.choice.formatKey ||
              option.choice.height !== null))
        )
          throw new Error('Invalid media format selection')
        let catalog = this.previews.catalog(
          owner,
          option?.previewId,
          url,
          req.proxy
        )
        const later = option?.mode === 'later'
        const download = option?.mode === 'download'
        if (catalog && option && req.mediaFormatKey) {
          const selected = exactCatalog(
            catalog,
            req.mediaFormatKey,
            option.choice
          )
          if (!selected) throw new Error('Selection no longer available')
          catalog = selected
        } else if (
          catalog &&
          option &&
          !validChoice(catalog, option.choice) &&
          (download ||
            option.choice.formatKey ||
            option.choice.height !== null ||
            option.choice.subtitles.length > 0)
        )
          throw new Error('Selection no longer available')
        batch.set(
          id,
          await this.deps.records.protect({
            id,
            url,
            request,
            owner,
            createdAt: Date.now(),
            phase:
              catalog && !req.mediaFormatKey
                ? download
                  ? 'starting'
                  : 'ready'
                : 'inspecting',
            reason: null,
            choice: option?.choice ?? null,
            catalog: catalog ?? null,
            deadline:
              catalog &&
              option?.mode === 'wait' &&
              catalog.defaultAvailable !== false &&
              this.deps.settings().autoDownloadAfterSelectionTimeout
                ? Date.now() + 60_000
                : null,
            held: later,
            useDefaultWhenReady: download && !catalog,
            taskId: null,
          })
        )
      }
      // Recheck after asynchronous directory authorization in case a second client
      // prepared the same IDs. Publish the ready-to-inspect batch in one turn.
      if (!this.running) throw new Error('Media selection is stopping')
      if (
        this.entries.size +
          [...batch.keys()].filter((id) => !this.entries.has(id)).length >
        1000
      )
        throw new Error('Too many pending media selections')
      for (const [id, item] of batch) {
        const existing = this.entries.get(id)
        if (
          existing &&
          (existing.owner !== owner ||
            JSON.stringify(existing.request) !== JSON.stringify(item.request))
        )
          throw new Error('Conflicting selection request')
      }
      for (const [id, item] of batch)
        if (!this.entries.has(id)) this.save(item, false)
      if (batch.size) this.deps.changed()
    } else if (action.action !== 'list') {
      const ids = action.action === 'confirm' ? [action.id] : action.ids
      for (const id of ids) {
        const e = this.entries.get(id)
        if (!e || e.owner !== owner) continue
        if (
          action.action === 'discard' &&
          (e.phase === 'inspecting' || !this.work.has(id)) &&
          e.phase !== 'starting'
        ) {
          this.remove(id)
          continue
        }
        if (action.action === 'retry' && e.phase === 'failed') {
          const restored =
            e.reason === 'locked-options'
              ? await this.deps.records.unlock(e)
              : e
          if (this.entries.get(id) !== e) continue
          this.save({
            ...restored,
            ...(!e.taskId ? { catalog: null } : {}),
            phase: e.taskId ? 'subtitles' : 'inspecting',
            reason: null,
            held: true,
            useDefaultWhenReady: false,
          })
          continue
        }
        if (e.phase !== 'ready' && e.phase !== 'inspecting') continue
        if (action.action === 'hold')
          this.save({
            ...e,
            held: true,
            deadline: null,
            useDefaultWhenReady: false,
          })
        if (
          action.action === 'defaults' &&
          e.catalog?.defaultAvailable !== false
        )
          this.save({
            ...e,
            held: false,
            deadline: null,
            choice: defaults,
            useDefaultWhenReady: true,
          })
        if (action.action === 'confirm' && e.phase === 'ready' && e.catalog) {
          const { choice } = action
          const { catalog } = e
          if (!validChoice(catalog, choice))
            throw new Error('Selection no longer available')
          this.save({
            ...e,
            choice,
            phase: 'starting',
            deadline: null,
            reason: null,
            ...(e.retryKey &&
            e.request.type === 'http' &&
            selectedMediaFormat(catalog, choice)?.key !== e.retryKey
              ? { request: { ...e.request, filename: undefined } }
              : {}),
          })
        }
      }
    }
    if (action.action !== 'list') {
      this.schedule()
      return []
    }
    return [...this.entries.values()]
      .filter((e) => e.owner === owner)
      .map((entry) => publicItem(entry, action.catalogId))
  }
  discardTask(id: string) {
    const entry = this.entries.get(id)
    if (
      !entry ||
      entry.owner !== (this.deps.owner?.() ?? '') ||
      entry.taskId ||
      entry.phase === 'starting'
    )
      throw new Error('Media selection cannot be removed')
    this.remove(id)
  }
  async stopAndDrain() {
    this.stopped = true
    this.running = false
    this.timer.clear()
    this.deps.events?.off(Events.SettingsChanged, this.updateDeadlines)
    this.deps.events?.off(Events.TaskUpdated, this.wake)
    for (const controller of this.controllers.values()) controller.abort()
    await Promise.allSettled([
      this.previews.stop(),
      this.initialization,
      ...this.work.values(),
    ])
  }
}
