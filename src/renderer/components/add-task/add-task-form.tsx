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
import { useExitSnapshot } from '@renderer/hooks/use-exit-snapshot'
import { invalidateTaskList } from '@renderer/hooks/use-task-list'
import type { ParsedTorrentFile } from '@renderer/lib/parse-torrent-file'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import {
  type PlatformServices,
  usePlatformServices,
} from '@renderer/platform/services'
import { Commands } from '@shared/protocol/commands'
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
import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
import { v7 as uuidv7 } from 'uuid'
import { AddTaskLayoutProvider } from './add-task-layout-context'
import { FooterActions } from './footer-actions'
import { LinksTabPanel } from './links-tab-panel'
import {
  createInputIdentity,
  forgetPendingCreate,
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
  if (reason === 'task.add.insufficientDiskSpace') {
    notify('error', reason)
    return
  }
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
  onAdvancedOpenChange,
  presentation = 'window',
  subscribeEvents = true,
}: AddTaskFormProps) {
  const platform = usePlatformServices()
  const { t } = useTranslation()
  const bodyRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const [submitting, setSubmitting] = useState(false)
  const [initialSubmissionInputs] = useState(readPendingCreates)
  const submissionInputs = useRef(initialSubmissionInputs)
  const [advancingTorrent, setAdvancingTorrent] = useState(false)
  const [batchSubmitting, setBatchSubmitting] = useState(false)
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

  const dirty = form.formState.isDirty
  // Publish draft protection before the next key can close the host surface.
  useLayoutEffect(() => {
    onDraftStateChange?.(
      dirty,
      submitting || batchSubmitting || advancingTorrent
    )
  }, [dirty, submitting, batchSubmitting, advancingTorrent, onDraftStateChange])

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
    onSubmitSuccess
  )

  // Backfill the default save directory for the initially mounted form.
  // Desktop opens refresh it again through hydrateOpenState above.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const settings = (await transport.invoke(Queries.GetSettings)) as {
          app?: { defaultSaveDir?: string }
        }
        const dir = settings?.app?.defaultSaveDir
        if (!cancelled && dir && !form.getValues('saveDir')) {
          form.setValue('saveDir' as never, dir as never, {
            shouldValidate: false,
          })
        }
      } catch {
        // Best effort — local defaults keep the form usable.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [form])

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
    async (values: AddTaskFormValues) => {
      if (!active || submitting || advancingTorrent || batchSubmitting) return
      setSubmitting(true)
      try {
        form.clearErrors('urls')
        form.clearErrors('root.torrentSubmission')
        const requests = formValuesToTaskCreateRequests(values)
        const lines = values.tab === 'links' ? parseUrlLines(values.urls) : []
        const validLines = lines.filter((line) => line.valid)
        const unused = [
          ...new Map(
            [...readPendingCreates(), ...submissionInputs.current].map(
              (input) => [input.id, input]
            )
          ).values(),
        ]
        const inputs = requests.map((request) => {
          const identity = createInputIdentity(
            createRequestScope === undefined
              ? request
              : { scope: createRequestScope, request }
          )
          const index = unused.findIndex((input) => input.identity === identity)
          return index < 0
            ? { id: uuidv7(), identity }
            : unused.splice(index, 1)[0]
        })
        submissionInputs.current = inputs
        const completedLines = new Set<number>()
        const successes: Array<
          Extract<TaskCreateCommandResult, { gid: string }>
        > = []
        let failed = lines.length - validLines.length
        let firstFailureReason: string | null = null
        let unconfirmed = false
        let blockedByConflict = false
        for (const [index, originalRequest] of requests.entries()) {
          const request =
            originalRequest.type === 'http'
              ? { ...originalRequest, requestId: inputs[index].id }
              : originalRequest
          try {
            if (request.type === 'http') rememberPendingCreate(inputs[index])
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
            firstFailureReason ??= taskCreateFailureReason(err)
            console.error(err)
          }
        }
        if (values.tab === 'links' && form.getValues('urls') === values.urls) {
          form.setValue(
            'urls',
            values.urls
              .split('\n')
              .filter((_, index) => !completedLines.has(index))
              .join('\n'),
            // A concurrent resolver pass would erase the submission error below.
            { shouldDirty: true, shouldValidate: false }
          )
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
        if (successes.length > 0 && failed === 0) {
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
        const remaining = conflict.draft
          .split('\n')
          .filter((_, index) => index !== conflict.line)
          .join('\n')
        form.setValue('urls', remaining, {
          shouldDirty: true,
          shouldValidate: true,
        })
        if (remaining.trim()) return
      }
      await completeCurrentSubmission(taskId)
    },
    [duplicateConflict, form, completeCurrentSubmission]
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
        notifyTaskCreateFailure(platform.notify, taskCreateFailureReason(error))
      } finally {
        setSubmitting(false)
      }
    },
    [active, completeConflict, duplicateConflict, platform]
  )

  // Submit only the focused form, never a draft underneath another dialog.
  useEffect(() => {
    if (!active) return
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
        if (
          values.tab === 'links' &&
          !parseUrlLines(values.urls).some((line) => line.valid)
        )
          return
        void form.handleSubmit(onSubmit)()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [active, form, onSubmit])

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
                <LinksTabPanel advancedDefaultOpen />
              ) : (
                <TabsSection
                  onTorrentFilesLoaded={handleLocalTorrentFilesLoaded}
                />
              )}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar />
        </ScrollArea>
        <div
          ref={footerRef}
          data-slot="add-task-form-footer"
          className={cn(
            taskFormFooter,
            presentation === 'window' && 'fixed bottom-0 left-0'
          )}
        >
          <FooterActionsBridge
            submitLabel={
              purpose === 'redownload'
                ? t('panel.downloads.action.redownload')
                : undefined
            }
            onCancel={() => void handleCancel()}
            onDownloadAll={handleDownloadAllTorrents}
            onSubmit={() => void form.handleSubmit(onSubmit)()}
            submitting={submitting || advancingTorrent || batchSubmitting}
            torrentQueue={torrentQueue}
          />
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
  onTorrentFilesLoaded,
}: {
  onTorrentFilesLoaded: (files: ParsedTorrentFile[]) => void
}) {
  const { t } = useTranslation()
  const { setValue } = useFormContext<AddTaskFormValues>()
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  return (
    <Tabs
      value={tab ?? 'links'}
      onValueChange={(v) =>
        setValue('tab' as never, v as never, { shouldDirty: true })
      }
      className="flex min-h-0 flex-1 flex-col"
    >
      <TabsList className="shrink-0 bg-tab-background">
        <TabsTrigger value="links">{t('task.add.links')}</TabsTrigger>
        <TabsTrigger value="torrent">{t('task.add.torrent')}</TabsTrigger>
      </TabsList>
      <TabsContent
        value="links"
        keepMounted
        className="mt-2 flex min-h-0 min-w-0 flex-1 data-hidden:hidden"
      >
        <LinksTabPanel />
      </TabsContent>
      <TabsContent
        value="torrent"
        keepMounted
        className="mt-2 flex min-h-0 min-w-0 flex-1 data-hidden:hidden"
      >
        <TorrentTabPanel onFilesLoaded={onTorrentFilesLoaded} />
      </TabsContent>
    </Tabs>
  )
}

function FooterActionsBridge({
  submitLabel,
  onCancel,
  onDownloadAll,
  onSubmit,
  submitting,
  torrentQueue,
}: {
  submitLabel?: string
  onCancel: () => void
  onDownloadAll: () => void
  onSubmit: () => void
  submitting: boolean
  torrentQueue: TorrentQueueState | null
}) {
  const tab = useWatch<AddTaskFormValues, 'tab'>({ name: 'tab' })
  const urls = useWatch<AddTaskFormValues, 'urls'>({ name: 'urls' })
  const saveDir = useWatch<AddTaskFormValues, 'saveDir'>({ name: 'saveDir' })
  const selectedFiles = useWatch<AddTaskFormValues, 'selectedFiles'>({
    name: 'selectedFiles',
  })
  const torrentMeta = useWatch<AddTaskFormValues, 'torrentMeta'>({
    name: 'torrentMeta',
  })

  const hasSaveDir = Boolean((saveDir ?? '').trim())
  const inputLines = tab === 'links' ? parseUrlLines(urls ?? '') : []
  const validLinks = inputLines.filter((line) => line.valid).length
  const canSubmit =
    hasSaveDir &&
    (tab === 'links'
      ? validLinks > 0
      : Boolean(torrentMeta) && (selectedFiles ?? []).length > 0)

  return (
    <FooterActions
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
