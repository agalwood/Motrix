import { AddTaskForm } from '@renderer/components/add-task/add-task-form'
import { RendererToaster } from '@renderer/components/renderer-recovery-notice'
import { useAdaptiveWindowHeight } from '@renderer/hooks/use-adaptive-window-height'
import { transport } from '@renderer/lib/transport'
import { electronServices } from '@renderer/platform/electron-services'
import { PlatformServicesProvider } from '@renderer/platform/services'
import {
  ADD_TASK_COLLAPSED_HEIGHT,
  ADD_TASK_MAX_HEIGHT,
  TASK_FORM_WIDTH,
} from '@shared/constants/add-task'
import { Commands } from '@shared/protocol/commands'
import {
  addTaskUrlParamsSchema,
  urlParamsToFormDefaults,
} from '@shared/schemas/add-task'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { WindowChrome } from '../components/window-chrome/window-chrome'

export function AddTaskWindow() {
  const { t } = useTranslation()

  useAdaptiveWindowHeight({
    width: TASK_FORM_WIDTH,
    minHeight: ADD_TASK_COLLAPSED_HEIGHT,
    maxHeight: ADD_TASK_MAX_HEIGHT,
    enabled: __MOTRIX_TARGET__ === 'electron',
  })

  const defaultValues = useMemo(() => {
    if (typeof window === 'undefined') return undefined
    const params = Object.fromEntries(
      new URLSearchParams(window.location.search)
    )
    const parsed = addTaskUrlParamsSchema.safeParse(params)
    if (!parsed.success) return undefined
    return urlParamsToFormDefaults(parsed.data)
  }, [])

  return (
    <div className="flex h-screen flex-col">
      <WindowChrome
        variant="titled"
        compact
        maximizable={false}
        title={t('task.add.title')}
      />
      <PlatformServicesProvider services={electronServices}>
        <AddTaskForm
          defaultValues={defaultValues}
          onOpenMediaSettings={() => {
            void transport
              .invoke(Commands.ShowMainWindow, { section: 'media-tools' })
              .catch(() =>
                electronServices.notify(
                  'error',
                  'settings.integration.media.detection.status.failed'
                )
              )
          }}
          onMediaSelectionClosed={() =>
            void electronServices.closeHost({
              showMain: true,
              navigateMainTo: '/downloads/all',
            })
          }
          onSubmitSuccess={(taskId) =>
            void electronServices.closeHost({
              showMain: true,
              navigateMainTo: `/downloads/all?task=${encodeURIComponent(taskId)}`,
            })
          }
          onCancel={() =>
            void electronServices.closeHost({ showMain: 'if-visible' })
          }
          subscribeEvents
        />
      </PlatformServicesProvider>
      <RendererToaster />
    </div>
  )
}
