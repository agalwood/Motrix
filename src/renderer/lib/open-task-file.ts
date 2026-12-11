import { toast } from '@renderer/components/ui/toast'
import { FnosHostRequiredError } from '@renderer/platform/fnos'
import { ErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import { TransportError } from '@shared/protocol/errors'
import { revealInFolderResultSchema } from '@shared/schemas/open-task-file'
import type { TFunction } from 'i18next'
import {
  type CheckableTask,
  markTaskOutputExists,
  markTaskOutputMissing,
  probeTaskOutput,
  taskOutputPath,
} from './task-output-missing'
import { transport } from './transport'

/** Shared failure presentation for the context menu and task inspector. */
export async function openTaskFile(
  taskOrId: string | CheckableTask,
  t: TFunction
): Promise<void> {
  const taskId = typeof taskOrId === 'string' ? taskOrId : taskOrId.id
  try {
    await transport.invoke(Commands.OpenTaskFile, { taskId })
    markTaskOutputExists(taskId)
  } catch (error) {
    const fileMissing =
      error instanceof TransportError &&
      error.code === ErrorCode.TaskFileNotFound
    if (fileMissing && typeof taskOrId !== 'string') {
      markTaskOutputMissing(taskOrId)
    }
    toast.add({
      title: t('panel.downloads.action.openFileFailed'),
      description:
        error instanceof FnosHostRequiredError
          ? error.message
          : t(
              error instanceof TransportError &&
                error.code === ErrorCode.TaskOpenAppFailed
                ? 'panel.downloads.action.openFileAppFailed'
                : fileMissing
                  ? 'panel.downloads.fileCheck.missingDescription'
                  : 'panel.downloads.action.openFileFailedHint'
            ),
      type: 'error',
    })
  }
}

export async function revealTaskFolder(
  task: { id: string; name: string } & Partial<CheckableTask>,
  t: TFunction
): Promise<void> {
  try {
    const result = await transport.invoke(Commands.RevealInFolder, {
      taskId: task.id,
    })
    const parsed = revealInFolderResultSchema.safeParse(result)
    if (parsed.success) {
      if (parsed.data.targetExists) {
        markTaskOutputExists(task.id)
      } else if (
        task.status !== undefined &&
        taskOutputPath(task as CheckableTask) !== null
      ) {
        markTaskOutputMissing(task as CheckableTask)
        toast.add({
          title: t('panel.downloads.fileCheck.singleMissingTitle'),
          description: t('panel.downloads.fileCheck.revealMissingDescription'),
          type: 'warning',
        })
      }
    }
  } catch (error) {
    if (
      !(error instanceof FnosHostRequiredError) &&
      task.status !== undefined &&
      taskOutputPath(task as CheckableTask) !== null
    ) {
      const outcome = await probeTaskOutput(task.id)
      if (outcome === 'missing') {
        markTaskOutputMissing(task as CheckableTask)
      }
    }
    toast.add({
      title: t('panel.downloads.action.singleTaskFailed', {
        name: task.name,
        reason: error instanceof Error ? error.message : String(error),
      }),
      type: 'error',
    })
  }
}
