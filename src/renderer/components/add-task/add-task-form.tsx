import { zodResolver } from '@hookform/resolvers/zod'
import { RendererSubmissionNotice } from '@renderer/components/renderer-recovery-notice'
import { taskFormFooter } from '@renderer/components/task-form-layout'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
  ScrollBar,
} from '@renderer/components/ui/scroll-area'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@renderer/components/ui/tabs'
import {
  type BatchRename,
  useBatchRename,
} from '@renderer/hooks/use-batch-rename'
import { useExitSnapshot } from '@renderer/hooks/use-exit-snapshot'
import {
  defaultMediaChoice,
  useMediaDrafts,
  videoDraftRows,
} from '@renderer/hooks/use-media-drafts'
import { invalidateTaskList } from '@renderer/hooks/use-task-list'
import { useTransportMirror } from '@renderer/hooks/use-transport-mirror'
import { useVideoToolStatus } from '@renderer/hooks/use-video-tool-status'
import { mediaSelection } from '@renderer/lib/media-selection'
import type { ParsedTorrentFile } from '@renderer/lib/parse-torrent-file'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import {
  type PlatformServices,
  usePlatformServices,
} from '@renderer/platform/services'
import { Commands } from '@shared/protocol/commands'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import {
  type AddTaskFormValues,
  addTaskFormSchema,
  formValuesToTaskCreateRequests,
  type TaskCreateCommandResult,
  type TaskCreateRequest,
  type TorrentBatchCreateOptions,
  type TorrentBatchCreateResult,
  type TorrentQueueAdvanceResult,
} from '@shared/schemas/add-task'
import type { MediaSubmissionOption } from '@shared/schemas/media-selection'
import type { YtdlpDownloadResult } from '@shared/schemas/ytdlp'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  type DeepPartial,
  FormProvider,
  type Resolver,
  useForm,
  useFormContext,
  useWatch,
} from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { AddTaskLayoutProvider } from './add-task-layout-context'
import { FooterActions } from './footer-actions'
import { LinksTabPanel } from './links-tab-panel'
import { MediaDraftPanel } from './media-draft-panel'
import { MediaSelectionPanel } from './media-selection-dialog'
import {
  forgetPendingCreate,
  identifyCreateInputs,
  readPendingCreates,
  rememberPendingCreate,
} from './pending-create-inputs'
import {
  parsePathTooLong,
  parsePluginChainAbort,
  taskCreateFailureReason,
} from './task-create-failure'
import { TorrentTabPanel } from './torrent-tab-panel'
import { parseUrlLines } from './url-interpreters/multiline-url'
import {
  type AddTaskModeHydrationContext,
  type TorrentQueueState,
  type TorrentQueueUpdate,
  useExternalHydration,
} from './use-external-hydration'
import {
  isYtdlpTab,
  type YtdlpSelection,
  YtdlpTabPanel,
} from './ytdlp-tab-panel'

interface AddTaskFormProps {
  /** Re-download forms use HTTP fields and create a separate task. */
  purpose?: 'create' | 'redownload'
  /** Separate a new download intent from the original task's pending receipt. */
  createRequestScope?: string
  /** A closing dialog retains its draft but must stop accepting submissions. */
  active?: boolean
  initialTorrentFiles?: ParsedTorrentFile[]
  onDraftStateChange?: (dirty: boolean, busy: boolean) => void
  defaultValues?: DeepPartial<AddTaskFormValues>
  onSubmitSuccess?: (taskId: string) => void
  onCancel: () => void
  onOpenMediaSettings?: () => void
  onMediaSelectionClosed?: () => void
  onAdvancedOpenChange?: (expanded: boolean) => void
  presentation?: 'dialog' | 'window'
  subscribeEvents?: boolean
}

const BASE_DEFAULTS: DeepPartial<AddTaskFormValues> = {
  tab: 'links',
  urls: '',
  saveDir: '',
}

interface LocalTorrentQueue {
  files: ParsedTorrentFile[]
  currentIndex: number
}

/**
 * Notify the failure, preferring the plugin-attributed message when the chain
 * was aborted by a plugin: the raw text names an internal chain and gives the
 * user no way to act, while the plugin id plus "disable it in Settings" does.
 */
function notifyTaskCreateFailure(
  notify: PlatformServices['notify'],
  reason: string | null
): void {
  if (
    reason &&
    /^task\.storage\.(incomplete|resumeFailed|errors\.(unavailable|busy|destination|conflict|engine|failed|cancelled))$/.test(
      reason
    )
  ) {
    notify('error', reason)
    return
  }
  if (!reason) {
    notify('error', 'task.add.createFailed')
    return
  }
  const abort = parsePluginChainAbort(reason)
  if (abort) {
    notify('error', 'task.add.createFailedByPlugin', {
      pluginId: abort.pluginId,
      detail: abort.detail,
    })
    return
  }
  const tooLong = parsePathTooLong(reason)
  if (tooLong) {
    notify('error', 'task.add.createFailedPathTooLong', { ...tooLong })
    return
  }
  notify('error', 'task.add.createFailedWithReason', { reason })
}

export function AddTaskForm({
  purpose = 'create',
  createRequestScope,
  active = true,
  defaultValues,
  initialTorrentFiles,
  onDraftStateChange,
  onSubmitSuccess,
  onCancel,
  onMediaSelectionClosed = onCancel,
  onOpenMediaSettings,
  onAdvancedOpenChange,
  presentation = 'window',
  subscribeEvents = true,
}: AddTaskFormProps) {
  const platform = usePlatformServices()
  const { t } = useTranslation()
  const bodyRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const [submitting, setSubmitting] = useState(false)
  const [askMagnetFiles, setAskMagnetFiles] = useState(false)
  const [askMedia, setAskMedia] = useState(false)
  const [pickerIds, setPickerIds] = useState<string[] | null>(() =>
    defaultValues?.tab === 'links' && defaultValues.mediaSelectionId
      ? [defaultValues.mediaSelectionId]
      : null
  )
  const [showPending, setShowPending] = useState(Boolean(pickerIds))
  const [footer, setFooter] = useState<HTMLDivElement | null>(null)
  const attachFooter = useCallback((el: HTMLDivElement | null) => {
    footerRef.current = el
    setFooter(el)
  }, [])
  const [mediaExtractionEnabled, setMediaExtractionEnabled] = useState(false)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  // The link that was moved from the hidden Yt-dlp tab to Links.
  const [movedUrls, setMovedUrls] = useState<string | null>(null)
  const [initialSubmissionInputs] = useState(readPendingCreates)
  const submissionInputs = useRef(initialSubmissionInputs)
  const [advancingTorrent, setAdvancingTorrent] = useState(false)
  const [batchSubmitting, setBatchSubmitting] = useState(false)
  const [ytdlpSelection, setYtdlpSelection] = useState<YtdlpSelection | null>(
    null
  )
  const [torrentQueue, setTorrentQueue] = useState<TorrentQueueState | null>(
    null
  )
  const [localTorrentQueue, setLocalTorrentQueue] =
    useState<LocalTorrentQueue | null>(null)
  const [duplicateConflict, setDuplicateConflict] = useState<{
    request: TaskCreateRequest
    result: Extract<TaskCreateCommandResult, { outcome: 'conflict' }>
    draft?: string
    line?: number
  } | null>(null)
  const conflictPresentation = useExitSnapshot(
    duplicateConflict !== null,
    duplicateConflict
  )

  const form = useForm<AddTaskFormValues>({
    resolver: zodResolver(addTaskFormSchema) as Resolver<AddTaskFormValues>,
    mode: 'onTouched',
    defaultValues: { ...BASE_DEFAULTS, ...defaultValues } as AddTaskFormValues,
  })

  useTransportMirror({
    events: [Events.MediaToolsChanged],
    refreshOnSettingsSave: true,
    load: async (stale, read) => {
      const settings = (await read(Queries.GetSettings)) as {
        app?: { defaultSaveDir?: string; magnetFileSelection?: boolean }
        media?: { ytdlpEnabled?: boolean; selectBeforeDownload?: boolean }
      }
      if (!stale()) {
        if (
          settings?.app?.defaultSaveDir &&
          !form.getValues('saveDir') &&
          !form.getFieldState('saveDir').isDirty
        ) {
          form.setValue('saveDir', settings.app.defaultSaveDir, {
            shouldValidate: false,
          })
        }
        setAskMagnetFiles(settings?.app?.magnetFileSelection === true)
        setMediaExtractionEnabled(settings?.media?.ytdlpEnabled === true)
        setAskMedia(settings?.media?.selectBeforeDownload === true)
        setSettingsLoaded(true)
      }
    },
  })
  const [text, explicit, taskProxy, tab] = useWatch({
    control: form.control,
    name: ['urls', 'parseAsVideoUrls', 'allProxy', 'tab'],
  })
  const previewActive =
    purpose === 'create' && active && tab === 'links' && !showPending
  // Follows the "Web video downloads" switch. The server has no search command.
  const showYtdlpTab = mediaExtractionEnabled && transport.platform !== 'web'
  // Redownload can ask for the tab at any time. Wait for settings, so it is
  // not left just because they have not loaded yet.
  useEffect(() => {
    if (settingsLoaded && !showYtdlpTab && isYtdlpTab(tab)) {
      setMovedUrls(form.getValues('urls'))
      form.setValue('tab', 'links')
    }
  }, [settingsLoaded, showYtdlpTab, tab, form])
  const batchRename = useBatchRename(
    form,
    text ?? '',
    active && tab === 'links' && !showPending
  )
  const rows = useMemo(
    () => videoDraftRows(text ?? '', explicit, taskProxy?.trim() ?? ''),
    [text, explicit, taskProxy]
  )
  const tool = useVideoToolStatus(previewActive && rows.length > 0)
  // Keep completed choices across a tool recheck. Only a ready tool starts previews.
  const drafts = useMediaDrafts(
    rows,
    taskProxy?.trim() ?? '',
    mediaExtractionEnabled &&
      (tool.status === 'ready' || tool.status === 'checking'),
    previewActive && tool.status === 'ready'
  )
  const dirty = form.formState.isDirty
  const hasUnderlyingDraft = useCallback(() => {
    return Boolean(
      form.getValues('urls')?.trim() ||
        form.getValues('magnetUri') ||
        form.getValues('torrentMeta') ||
        Object.keys(form.formState.dirtyFields).some(
          (key) => key !== 'tab' && key !== 'urls'
        )
    )
  }, [form])
  const restoreDraft = useRef(false)
  const openMediaPicker = useCallback(
    (id?: string) => {
      if (
        id &&
        (submitting || batchSubmitting || advancingTorrent || pickerIds)
      )
        return
      restoreDraft.current = !!id && hasUnderlyingDraft()
      setPickerIds(id ? [id] : null)
      setShowPending(!!id)
    },
    [
      hasUnderlyingDraft,
      submitting,
      batchSubmitting,
      advancingTorrent,
      pickerIds,
    ]
  )
  // Publish draft protection before the next key can close the host surface.
  useLayoutEffect(() => {
    onDraftStateChange?.(
      dirty && (!pickerIds || !!form.getValues('urls') || restoreDraft.current),
      submitting || batchSubmitting || advancingTorrent
    )
  }, [
    dirty,
    pickerIds,
    form,
    submitting,
    batchSubmitting,
    advancingTorrent,
    onDraftStateChange,
  ])

  const openHydrationRequest = useRef(0)

  // Refresh open-scoped settings for each actual open. The desktop add-task
  // window is precreated while hidden, so its mount-time default directory can
  // be stale by the time the user opens it. In-page dialogs are already visible
  // when this form mounts and only need clipboard hydration here.
  const hydrateOpenState = useCallback(
    async (context?: AddTaskModeHydrationContext) => {
      const request = ++openHydrationRequest.current
      try {
        const settings = (await transport.invoke(Queries.GetSettings)) as {
          app?: {
            autofillClipboardLinks?: boolean
            defaultSaveDir?: string
          }
        }
        if (request !== openHydrationRequest.current) return
        if (
          context?.refreshDefaultSaveDir &&
          !form.getFieldState('saveDir').isDirty &&
          typeof settings?.app?.defaultSaveDir === 'string'
        ) {
          form.setValue(
            'saveDir' as never,
            settings.app.defaultSaveDir as never,
            { shouldDirty: false, shouldValidate: false }
          )
        }

        if (form.getValues('tab') !== 'links') return
        if (form.getValues('urls')) return
        if (settings?.app?.autofillClipboardLinks === false) return

        const content = (await platform.readClipboard()).trim()
        if (request !== openHydrationRequest.current || !content) return
        const lines = parseUrlLines(content)
        if (lines.length === 0 || !lines.every((line) => line.valid)) return
        if (form.getValues('urls')) return
        form.setValue(
          'urls' as never,
          lines.map((line) => line.url).join('\n') as never,
          { shouldValidate: true }
        )
      } catch {
        // Best effort — local defaults keep the form usable and the clipboard
        // may be unreadable under web permissions.
      }
    },
    [form, platform]
  )

  const handleTorrentQueueChanged = useCallback(
    (update: TorrentQueueUpdate) => {
      setLocalTorrentQueue(null)
      if (!update) {
        setTorrentQueue(null)
        setAdvancingTorrent(false)
        return
      }
      setTorrentQueue((current) => ({
        queuePosition:
          'queuePosition' in update
            ? update.queuePosition
            : (current?.queuePosition ?? 1),
        queueTotal: update.queueTotal,
      }))
      if ('queuePosition' in update) setAdvancingTorrent(false)
    },
    []
  )

  const hydrateLocalTorrent = useCallback(
    (torrent: ParsedTorrentFile) => {
      form.setValue('tab' as never, 'torrent' as never, { shouldDirty: true })
      form.setValue('torrentMeta' as never, torrent.meta as never, {
        shouldDirty: true,
      })
      form.setValue('source' as never, 'file' as never, { shouldDirty: true })
      form.setValue('base64' as never, torrent.base64 as never, {
        shouldDirty: true,
      })
      form.setValue('magnetUri' as never, undefined as never, {
        shouldDirty: true,
      })
      form.setValue(
        'selectedFiles' as never,
        torrent.meta.files.map((file) => file.index) as never,
        { shouldDirty: true, shouldValidate: true }
      )
    },
    [form]
  )

  const handleLocalTorrentFilesLoaded = useCallback(
    (files: ParsedTorrentFile[]) => {
      if (files.length === 0) return
      setLocalTorrentQueue({ files, currentIndex: 0 })
      setTorrentQueue(
        files.length > 1 ? { queuePosition: 1, queueTotal: files.length } : null
      )
      setAdvancingTorrent(false)
    },
    []
  )

  useEffect(() => {
    if (!initialTorrentFiles?.length) return
    hydrateLocalTorrent(initialTorrentFiles[0])
    handleLocalTorrentFilesLoaded(initialTorrentFiles)
  }, [initialTorrentFiles, hydrateLocalTorrent, handleLocalTorrentFilesLoaded])

  useExternalHydration(
    form,
    subscribeEvents,
    hydrateOpenState,
    handleTorrentQueueChanged,
    onSubmitSuccess,
    openMediaPicker
  )

  // Only immediately visible in-page dialogs read the clipboard on mount.
  // Desktop opens are triggered after SetAddTaskMode resets the precreated
  // form, so precreation never accesses the clipboard and external prefill wins.
  useEffect(() => {
    if (!subscribeEvents) void hydrateOpenState()
    return () => {
      openHydrationRequest.current += 1
    }
  }, [hydrateOpenState, subscribeEvents])

  const hasNextQueuedTorrent = useCallback(
    () =>
      Boolean(
        torrentQueue && torrentQueue.queuePosition < torrentQueue.queueTotal
      ),
    [torrentQueue]
  )

  const advanceTorrentQueue = useCallback(async () => {
    setAdvancingTorrent(true)
    if (localTorrentQueue) {
      const nextIndex = localTorrentQueue.currentIndex + 1
      const next = localTorrentQueue.files[nextIndex]
      if (!next) {
        setLocalTorrentQueue(null)
        setTorrentQueue(null)
        setAdvancingTorrent(false)
        return false
      }
      hydrateLocalTorrent(next)
      setLocalTorrentQueue({ ...localTorrentQueue, currentIndex: nextIndex })
      setTorrentQueue({
        queuePosition: nextIndex + 1,
        queueTotal: localTorrentQueue.files.length,
      })
      setAdvancingTorrent(false)
      return true
    }
    try {
      const result = (await transport.invoke(
        Commands.NextTorrent
      )) as TorrentQueueAdvanceResult
      if (!result.advanced) {
        setTorrentQueue(null)
        setAdvancingTorrent(false)
      }
      return result.advanced
    } catch (error) {
      console.error(error)
      setAdvancingTorrent(false)
      platform.notify('error', 'task.add.queueAdvanceFailed')
      return true
    }
  }, [hydrateLocalTorrent, localTorrentQueue, platform])

  const completeCurrentSubmission = useCallback(
    async (taskId: string) => {
      const values = form.getValues()
      if (
        hasNextQueuedTorrent() &&
        values.tab === 'torrent' &&
        values.source === 'file'
      ) {
        if (await advanceTorrentQueue()) return
      }
      setLocalTorrentQueue(null)
      setTorrentQueue(null)
      onSubmitSuccess?.(taskId)
    },
    [advanceTorrentQueue, form, hasNextQueuedTorrent, onSubmitSuccess]
  )

  const handleCancel = useCallback(async () => {
    if (hasNextQueuedTorrent()) {
      if (await advanceTorrentQueue()) return
    }
    onCancel()
  }, [advanceTorrentQueue, hasNextQueuedTorrent, onCancel])

  const handleDownloadAllTorrents = useCallback(async () => {
    if (!active || !hasNextQueuedTorrent()) return
    setBatchSubmitting(true)
    try {
      const parsedValues = addTaskFormSchema.safeParse(form.getValues())
      if (!parsedValues.success) return
      const values = parsedValues.data
      if (values.tab !== 'torrent' || values.source !== 'file') return
      const currentRequest = formValuesToTaskCreateRequests(values)[0]
      if (currentRequest?.type !== 'bt') return

      let result: TorrentBatchCreateResult
      if (localTorrentQueue) {
        const requests: TaskCreateRequest[] = [
          currentRequest,
          ...localTorrentQueue.files
            .slice(localTorrentQueue.currentIndex + 1)
            .map((torrent) => ({
              type: 'bt' as const,
              payload: {
                kind: 'torrent-base64' as const,
                base64: torrent.base64,
              },
              selectedFiles: torrent.meta.files.map((file) => file.index),
              saveDir: values.saveDir,
              dlLimit: values.dlLimit,
              ulLimit: values.ulLimit,
              seedRatio: values.seedRatio,
              displayName: torrent.meta.name,
            })),
        ]
        let succeeded = 0
        let failed = 0
        let firstTaskId: string | null = null
        for (const request of requests) {
          try {
            const created = (await transport.invoke(
              Commands.CreateTask,
              request
            )) as TaskCreateCommandResult
            if (
              created.outcome === 'conflict' ||
              created.outcome === 'invalid-source'
            ) {
              failed += 1
              continue
            }
            invalidateTaskList()
            succeeded += 1
            firstTaskId ??= created.taskId ?? created.gid
          } catch (error) {
            console.error(error)
            failed += 1
          }
        }
        result = {
          total: requests.length,
          succeeded,
          failed,
          firstTaskId,
        }
      } else {
        const options: TorrentBatchCreateOptions = {
          selectedFiles: values.selectedFiles,
          saveDir: currentRequest.saveDir,
          dlLimit: currentRequest.dlLimit,
          ulLimit: currentRequest.ulLimit,
          seedRatio: currentRequest.seedRatio,
        }
        result = (await transport.invoke(
          Commands.DownloadAllTorrents,
          options
        )) as TorrentBatchCreateResult
        if (result.succeeded > 0) {
          invalidateTaskList()
        }
      }
      setLocalTorrentQueue(null)
      setTorrentQueue(null)
      if (result.succeeded > 0) {
        if (result.failed > 0) {
          platform.notify('warn', 'task.add.createdPartial', {
            ok: result.succeeded,
            failed: result.failed,
          })
        } else {
          platform.notify('info', 'task.add.batchCreated', {
            count: result.succeeded,
          })
        }
        if (result.firstTaskId) onSubmitSuccess?.(result.firstTaskId)
      } else {
        platform.notify('error', 'task.add.createFailed')
      }
    } catch (error) {
      console.error(error)
      platform.notify('error', 'task.add.createFailed')
    } finally {
      setBatchSubmitting(false)
    }
  }, [
    active,
    form,
    hasNextQueuedTorrent,
    localTorrentQueue,
    onSubmitSuccess,
    platform,
  ])

  const onSubmit = useCallback(
    async (
      values: AddTaskFormValues,
      intent: 'download' | 'later' | 'rest' = 'download'
    ) => {
      if (!active || submitting || advancingTorrent || batchSubmitting) return
      if (!batchRename.matches(values)) return
      setSubmitting(true)
      try {
        form.clearErrors('urls')
        form.clearErrors('root.torrentSubmission')
        const requests = formValuesToTaskCreateRequests(
          values,
          batchRename.names
        )
        const lines = values.tab === 'links' ? parseUrlLines(values.urls) : []
        const validLines = lines.filter((line) => line.valid)
        const inputs = identifyCreateInputs(
          requests,
          submissionInputs.current,
          createRequestScope
        )
        submissionInputs.current = inputs
        const completedLines = new Set<number>()
        const successes: Array<
          Extract<TaskCreateCommandResult, { gid: string }>
        > = []
        let failed = intent === 'later' ? 0 : lines.length - validLines.length
        let firstFailureReason: string | null = null
        let unconfirmed = false
        let blockedByConflict = false
        const queued: string[] = []
        const mediaBatch: Array<{ request: TaskCreateRequest; index: number }> =
          []
        const options: Record<string, MediaSubmissionOption> = {}
        const submissionRows =
          values.tab === 'links'
            ? videoDraftRows(
                values.urls,
                values.parseAsVideoUrls,
                values.allProxy?.trim() ?? ''
              )
            : []
        const rowsByLine = new Map(submissionRows.map((row) => [row.line, row]))
        for (const [index, originalRequest] of requests.entries()) {
          const request =
            originalRequest.type === 'http'
              ? { ...originalRequest, requestId: inputs[index].id }
              : originalRequest
          try {
            const row = rowsByLine.get(validLines[index]?.line)
            const draft = row && drafts.get(row.key)
            const media =
              purpose === 'create' &&
              mediaExtractionEnabled &&
              request.type === 'http' &&
              !!row
            if (intent === 'later' && !media) continue
            if (request.type === 'http') rememberPendingCreate(inputs[index])
            if (
              media &&
              (askMedia || draft?.catalog || intent !== 'download')
            ) {
              const defaultsForRest =
                intent === 'rest' && row.key !== drafts.current?.key
              options[inputs[index].id] = {
                previewId: draft?.id,
                choice: defaultsForRest
                  ? defaultMediaChoice
                  : (draft?.choice ?? defaultMediaChoice),
                mode:
                  defaultsForRest && draft?.catalog?.defaultAvailable === false
                    ? 'wait'
                    : intent === 'later'
                      ? 'later'
                      : askMedia && !draft?.catalog && !defaultsForRest
                        ? 'wait'
                        : 'download',
              }
              mediaBatch.push({ request, index })
              continue
            }
            const result = (await transport.invoke(
              Commands.CreateTask,
              request
            )) as TaskCreateCommandResult
            if (result.outcome === 'invalid-source') {
              if (request.type === 'http') forgetPendingCreate(inputs[index].id)
              failed += 1
              firstFailureReason ??= t(
                `task.add.sourceErrors.${result.failure.diagnostic.reason}`
              )
              continue
            }
            if (result.outcome === 'conflict') {
              setDuplicateConflict({
                request,
                result,
                draft: values.tab === 'links' ? values.urls : undefined,
                line: validLines[index]?.line,
              })
              blockedByConflict = true
              break
            }
            invalidateTaskList()
            successes.push(result)
            if (request.type === 'http') forgetPendingCreate(inputs[index].id)
            if (validLines[index]) completedLines.add(validLines[index].line)
          } catch (err) {
            failed += 1
            if (request.type === 'http') unconfirmed = true
            firstFailureReason ??= taskCreateFailureReason(err, t)
            console.error(err)
          }
        }
        if (mediaBatch.length) {
          try {
            await mediaSelection({
              action: 'prepare',
              options,
              requests: mediaBatch.map((item) => item.request),
            })
            for (const { index } of mediaBatch) {
              queued.push(inputs[index].id)
              if (validLines[index]) completedLines.add(validLines[index].line)
              forgetPendingCreate(inputs[index].id)
            }
          } catch (err) {
            failed += mediaBatch.length
            unconfirmed = true
            firstFailureReason ??= taskCreateFailureReason(err, t)
          }
        }
        if (values.tab === 'links' && form.getValues('urls') === values.urls) {
          batchRename.removeCompleted(completedLines)
          submissionInputs.current = inputs.filter(
            (_, index) => !completedLines.has(validLines[index]?.line)
          )
          if (blockedByConflict)
            setDuplicateConflict((current) =>
              current
                ? {
                    ...current,
                    draft: form.getValues('urls'),
                    line:
                      current.line === undefined
                        ? undefined
                        : current.line -
                          [...completedLines].filter(
                            (line) => line < (current.line ?? 0)
                          ).length,
                  }
                : null
            )
        }
        if (failed > 0 && values.tab === 'torrent' && !blockedByConflict) {
          form.setError('root.torrentSubmission', {
            type: 'submission',
            message: firstFailureReason
              ? t('task.add.createFailedWithReason', {
                  reason: firstFailureReason,
                })
              : t('task.add.createFailed'),
          })
        }
        if (firstFailureReason && values.tab === 'links')
          form.setError('urls', {
            type: 'submission',
            message: unconfirmed
              ? `${firstFailureReason}\n${t('task.add.submissionUnconfirmed')}`
              : firstFailureReason,
          })
        if (queued.length) {
          invalidateTaskList()
          const waiting = queued.filter((id) => options[id].mode === 'wait')
          if (waiting.length) {
            setPickerIds(waiting)
            setShowPending(true)
          } else if (!failed && !form.getValues('urls')) {
            onSubmitSuccess?.(queued[0])
            return
          }
        }
        if (blockedByConflict) return
        if (failed === 0 && successes.length > 0) {
          platform.notify('info', 'task.add.created')
        } else if (successes.length > 0) {
          platform.notify('warn', 'task.add.createdPartial', {
            ok: successes.length,
            failed,
          })
        } else if (failed > 0) {
          notifyTaskCreateFailure(platform.notify, firstFailureReason)
        }
        if (!queued.length && successes.length > 0 && failed === 0) {
          await completeCurrentSubmission(
            successes[0].taskId ?? successes[0].gid
          )
        }
      } finally {
        setSubmitting(false)
      }
    },
    [
      active,
      advancingTorrent,
      batchSubmitting,
      askMedia,
      batchRename,
      drafts,
      onSubmitSuccess,
      mediaExtractionEnabled,
      purpose,
      completeCurrentSubmission,
      createRequestScope,
      platform,
      submitting,
      form,
      t,
    ]
  )

  const completeConflict = useCallback(
    async (taskId: string) => {
      const conflict = duplicateConflict
      setDuplicateConflict(null)
      if (conflict?.draft !== undefined && conflict.line !== undefined) {
        if (form.getValues('urls') !== conflict.draft) return
        batchRename.removeCompleted(new Set([conflict.line]))
        if (form.getValues('urls')?.trim()) return
      }
      await completeCurrentSubmission(taskId)
    },
    [duplicateConflict, form, completeCurrentSubmission, batchRename]
  )

  const createSeparateCopy = useCallback(
    async (policy: 'create-copy' | 'use-existing' = 'create-copy') => {
      if (!active || !duplicateConflict) return
      setSubmitting(true)
      try {
        const result = (await transport.invoke(Commands.CreateTask, {
          ...duplicateConflict.request,
          duplicatePolicy: policy,
        })) as TaskCreateCommandResult
        if (result.outcome === 'invalid-source') {
          platform.notify(
            'error',
            `task.add.sourceErrors.${result.failure.diagnostic.reason}`
          )
          return
        }
        if (result.outcome === 'conflict') {
          setDuplicateConflict({ ...duplicateConflict, result })
          return
        }
        invalidateTaskList()
        setDuplicateConflict(null)
        platform.notify(
          'info',
          policy === 'use-existing'
            ? 'task.storage.resumed'
            : 'task.add.createdCopy'
        )
        await completeConflict(result.taskId)
      } catch (error) {
        console.error(error)
        notifyTaskCreateFailure(
          platform.notify,
          taskCreateFailureReason(error, t)
        )
      } finally {
        setSubmitting(false)
      }
    },
    [t, active, completeConflict, duplicateConflict, platform]
  )

  const submitYtdlp = useCallback(async () => {
    if (!active || submitting || !ytdlpSelection) return
    const saveDir = (form.getValues('saveDir') ?? '').trim()
    if (!saveDir) return
    setSubmitting(true)
    try {
      const result = (await transport.invoke(Commands.YtdlpDownload, {
        searchId: ytdlpSelection.searchId,
        mode: ytdlpSelection.mode,
        rowIds: ytdlpSelection.rowIds,
        saveDir,
      })) as YtdlpDownloadResult
      if (!result.ok) {
        platform.notify('error', 'task.add.ytdlp.errors.expired')
        return
      }
      if (result.started > 0) invalidateTaskList()
      if (result.started > 0 && result.failed === 0) {
        platform.notify('info', 'task.add.created')
        if (result.firstTaskId) onSubmitSuccess?.(result.firstTaskId)
      } else if (result.started > 0) {
        platform.notify('warn', 'task.add.createdPartial', {
          ok: result.started,
          failed: result.failed,
        })
      } else {
        platform.notify('error', 'task.add.createFailed')
      }
    } catch (error) {
      console.error(error)
      notifyTaskCreateFailure(
        platform.notify,
        taskCreateFailureReason(error, t)
      )
    } finally {
      setSubmitting(false)
    }
  }, [active, submitting, ytdlpSelection, form, platform, onSubmitSuccess, t])

  // Submit only the focused form, never a draft underneath another dialog.
  useEffect(() => {
    if (showPending || !active) return
    const handler = (e: KeyboardEvent) => {
      const focused = document.activeElement
      if (
        e.defaultPrevented ||
        !(
          bodyRef.current?.contains(focused) ||
          footerRef.current?.contains(focused)
        )
      )
        return
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        const values = form.getValues()
        if (isYtdlpTab(values.tab)) {
          void submitYtdlp()
          return
        }
        if (
          values.tab === 'links' &&
          !parseUrlLines(values.urls).some((line) => line.valid)
        )
          return
        void form.handleSubmit((v) => onSubmit(v))()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [active, form, onSubmit, showPending, submitYtdlp])

  const busy = submitting || advancingTorrent || batchSubmitting
  const closePicker = () => {
    setPickerIds(null)
    if (showPending) {
      setShowPending(false)
      if (
        !restoreDraft.current &&
        !form.getValues('urls') &&
        form.getValues('tab') !== 'torrent'
      )
        onMediaSelectionClosed()
    }
    restoreDraft.current = false
  }
  return (
    <AddTaskLayoutProvider onAdvancedOpenChange={onAdvancedOpenChange}>
      <FormProvider {...form}>
        <ScrollArea
          ref={bodyRef}
          data-slot="add-task-form-body"
          className={cn(presentation === 'dialog' ? 'flex-auto' : 'flex-1')}
        >
          <ScrollAreaViewport
            tabIndex={-1}
            className="overscroll-contain focus-visible:ring-0"
          >
            <ScrollAreaContent
              data-adaptive-content
              className={cn(
                'px-4 pt-2',
                presentation === 'dialog' ? 'pb-4' : 'pb-[72px]'
              )}
              style={{ minWidth: '100%' }}
            >
              {form.watch('tab') === 'torrent' &&
                form.formState.errors.root?.torrentSubmission?.message && (
                  <p role="alert" className="mb-2 text-sm text-destructive">
                    {form.formState.errors.root.torrentSubmission.message}
                  </p>
                )}
              <RendererSubmissionNotice className="mb-3 mt-1" />
              {purpose === 'redownload' ? (
                <LinksTabPanel advancedDefaultOpen batchRename={batchRename} />
              ) : (
                <TabsSection
                  batchRename={batchRename}
                  pending={
                    showPending && pickerIds ? (
                      <MediaSelectionPanel
                        ids={pickerIds}
                        footer={footer}
                        onClose={closePicker}
                      />
                    ) : null
                  }
                  preview={
                    previewActive && (
                      <MediaDraftPanel
                        drafts={drafts}
                        tool={tool}
                        ask={askMedia}
                        turnedOff={
                          !mediaExtractionEnabled && text === movedUrls
                        }
                        onOpenSettings={onOpenMediaSettings}
                      />
                    )
                  }
                  busy={busy}
                  onLeavePending={() => {
                    setShowPending(false)
                    setPickerIds(null)
                  }}
                  onTorrentFilesLoaded={handleLocalTorrentFilesLoaded}
                  onYtdlpSelectionChange={setYtdlpSelection}
                  allowMagnetDownloadOption={askMagnetFiles}
                  allowVideoPageOption={mediaExtractionEnabled}
                  showYtdlpTab={showYtdlpTab}
                />
              )}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar />
        </ScrollArea>
        <div
          ref={attachFooter}
          data-slot="add-task-form-footer"
          className={cn(
            taskFormFooter,
            presentation === 'window' && 'fixed bottom-0 left-0'
          )}
        >
          {!showPending && (
            <FooterActionsBridge
              submitLabel={
                purpose === 'redownload'
                  ? t('panel.downloads.action.redownload')
                  : undefined
              }
              onCancel={() => void handleCancel()}
              disableDownload={
                previewActive &&
                rows.some((row) => {
                  const d = drafts.get(row.key)
                  return (
                    d?.catalog?.defaultAvailable === false &&
                    d.choice.height === null
                  )
                })
              }
              onDefer={
                previewActive && mediaExtractionEnabled && rows.length
                  ? () => void form.handleSubmit((v) => onSubmit(v, 'later'))()
                  : undefined
              }
              onDefaults={
                previewActive && mediaExtractionEnabled && rows.length > 1
                  ? () => void form.handleSubmit((v) => onSubmit(v, 'rest'))()
                  : undefined
              }
              onDownloadAll={handleDownloadAllTorrents}
              onSubmit={() => {
                if (isYtdlpTab(form.getValues('tab'))) void submitYtdlp()
                else void form.handleSubmit((v) => onSubmit(v))()
              }}
              ytdlpReady={ytdlpSelection !== null}
              canSubmitLinks={batchRename.canSubmit}
              submitting={submitting || advancingTorrent || batchSubmitting}
              torrentQueue={torrentQueue}
            />
          )}
        </div>
        <AlertDialog
          open={duplicateConflict !== null}
          onOpenChange={(open) => !open && setDuplicateConflict(null)}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t('task.add.duplicate.title')}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t(
                  `task.add.duplicate.${conflictPresentation?.result.conflict.reason}`,
                  {
                    name:
                      conflictPresentation?.result.conflict.existingTaskName ??
                      t('task.add.duplicate.filesOnDisk'),
                  }
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={submitting}>
                {t('common.cancel')}
              </AlertDialogCancel>
              {conflictPresentation?.result.conflict.existingTaskId && (
                <AlertDialogAction
                  disabled={!duplicateConflict || submitting}
                  onClick={() => {
                    const taskId =
                      duplicateConflict?.result.conflict.existingTaskId
                    setDuplicateConflict(null)
                    if (taskId) void completeConflict(taskId)
                  }}
                >
                  {t('task.add.duplicate.showExisting')}
                </AlertDialogAction>
              )}
              {conflictPresentation?.request.type === 'bt' &&
                !conflictPresentation.request.existingTaskId &&
                conflictPresentation.request.payload.kind ===
                  'torrent-base64' &&
                conflictPresentation.result.conflict.reason ===
                  'existing-files' && (
                  <AlertDialogAction
                    disabled={!duplicateConflict || submitting}
                    onClick={(event) => {
                      event.preventDefault()
                      void createSeparateCopy('use-existing')
                    }}
                  >
                    {t('task.storage.useExisting')}
                  </AlertDialogAction>
                )}
              {conflictPresentation?.result.conflict.canCreateCopy && (
                <AlertDialogAction
                  disabled={!duplicateConflict || submitting}
                  onClick={(event) => {
                    event.preventDefault()
                    void createSeparateCopy()
                  }}
                >
                  {t('task.add.duplicate.createCopy')}
                </AlertDialogAction>
              )}
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </FormProvider>
    </AddTaskLayoutProvider>
  )
}

function TabsSection({
  batchRename,
  pending,
  preview,
  busy,
  onLeavePending,
  onTorrentFilesLoaded,
  onYtdlpSelectionChange,
  allowVideoPageOption,
  allowMagnetDownloadOption,
  showYtdlpTab,
}: {
  batchRename: BatchRename
  pending: ReactNode
  preview: ReactNode
  busy: boolean
  onLeavePending: () => void
  onTorrentFilesLoaded: (files: ParsedTorrentFile[]) => void
  onYtdlpSelectionChange: (selection: YtdlpSelection | null) => void
  allowVideoPageOption: boolean
  allowMagnetDownloadOption: boolean
  showYtdlpTab: boolean
}) {
  const { t } = useTranslation()
  const { setValue } = useFormContext<AddTaskFormValues>()
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  return (
    <Tabs
      value={pending ? 'links' : (tab ?? 'links')}
      onValueChange={(v) => {
        if (busy) return
        if (pending) onLeavePending()
        if ((v === 'links' || v === 'torrent' || v === 'ytdlp') && tab !== v)
          setValue('tab' as never, v as never, { shouldDirty: true })
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <TabsList className="shrink-0 bg-tab-background">
        <TabsTrigger value="links">{t('task.add.links')}</TabsTrigger>
        <TabsTrigger value="torrent">{t('task.add.torrent')}</TabsTrigger>
        {showYtdlpTab && (
          <TabsTrigger value="ytdlp">{t('task.add.ytdlp.tab')}</TabsTrigger>
        )}
      </TabsList>
      <TabsContent
        value="links"
        keepMounted
        className="mt-2 flex min-h-0 min-w-0 flex-1 data-hidden:hidden"
      >
        {pending || (
          <LinksTabPanel
            batchRename={batchRename}
            allowMagnetDownloadOption={allowMagnetDownloadOption}
            allowVideoPageOption={allowVideoPageOption}
            preview={preview}
          />
        )}
      </TabsContent>
      <TabsContent
        value="torrent"
        keepMounted
        className="mt-2 flex min-h-0 min-w-0 flex-1 data-hidden:hidden"
      >
        <TorrentTabPanel onFilesLoaded={onTorrentFilesLoaded} />
      </TabsContent>
      {showYtdlpTab && (
        <TabsContent
          value="ytdlp"
          keepMounted
          className="mt-2 flex min-h-0 min-w-0 flex-1 data-hidden:hidden"
        >
          <YtdlpTabPanel onSelectionChange={onYtdlpSelectionChange} />
        </TabsContent>
      )}
    </Tabs>
  )
}

function FooterActionsBridge({
  canSubmitLinks,
  disableDownload,
  onDefer,
  onDefaults,
  submitLabel,
  onCancel,
  onDownloadAll,
  onSubmit,
  submitting,
  torrentQueue,
  ytdlpReady,
}: {
  canSubmitLinks: boolean
  disableDownload?: boolean
  onDefer?: () => void
  onDefaults?: () => void
  submitLabel?: string
  onCancel: () => void
  onDownloadAll: () => void
  onSubmit: () => void
  submitting: boolean
  torrentQueue: TorrentQueueState | null
  ytdlpReady: boolean
}) {
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  const saveDir = useWatch<AddTaskFormValues, 'saveDir'>({ name: 'saveDir' })
  const selectedFiles = useWatch<AddTaskFormValues, 'selectedFiles'>({
    name: 'selectedFiles',
  })
  const torrentMeta = useWatch<AddTaskFormValues, 'torrentMeta'>({
    name: 'torrentMeta',
  })

  const hasSaveDir = Boolean((saveDir ?? '').trim())
  let tabReady: boolean
  if (isYtdlpTab(tab)) tabReady = ytdlpReady
  else if (tab === 'links') tabReady = canSubmitLinks
  else tabReady = Boolean(torrentMeta) && (selectedFiles ?? []).length > 0
  const canSubmit = hasSaveDir && tabReady

  return (
    <FooterActions
      disableDownload={disableDownload}
      onDefer={onDefer}
      onDefaults={onDefaults}
      submitLabel={submitLabel}
      submitting={submitting}
      canSubmit={canSubmit}
      torrentQueue={
        torrentQueue
          ? {
              current: torrentQueue.queuePosition,
              total: torrentQueue.queueTotal,
            }
          : undefined
      }
      onCancel={onCancel}
      onDownloadAll={onDownloadAll}
      onSubmit={onSubmit}
    />
  )
}
