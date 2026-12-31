import path from 'node:path'
import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import type { SettingsManager } from '@core/settings/settings-manager'
import { pauseTask } from '@core/task/actions/pause-task'
import { resumeTask } from '@core/task/actions/resume-task'
import type { TaskActionDeps } from '@core/task/actions/shared'
import { EngineState } from '@shared/types/engine'
import { v7 as uuidv7 } from 'uuid'
import { DownloadQueueManager } from './download-queue-manager'
import { createDownloadQueueStore } from './download-queue-store'

export const DOWNLOAD_QUEUES_FILE = 'download-queues.json'

export interface CreateDownloadQueuesInput {
  userDataDir: string
  /** Action deps without `queueControl`: the queue's own requests. */
  actions: TaskActionDeps
  supervisor: Pick<EngineSupervisor, 'getState'>
  settingsManager: Pick<SettingsManager, 'getEngine'>
}

/** Shared by the desktop and server shells. */
export function createDownloadQueues(
  input: CreateDownloadQueuesInput
): DownloadQueueManager {
  const { actions } = input
  return new DownloadQueueManager({
    store: createDownloadQueueStore(
      path.join(input.userDataDir, DOWNLOAD_QUEUES_FILE),
      actions.log
    ),
    eventBus: actions.eventBus,
    log: actions.log,
    getTask: (taskId) => actions.taskManager.getById(taskId),
    pauseTask: (taskId) => pauseTask(taskId, actions),
    resumeTask: (taskId) => resumeTask(taskId, actions),
    isEngineReady: () => input.supervisor.getState() === EngineState.Ready,
    getGlobalLimit: () =>
      input.settingsManager.getEngine().maxConcurrentDownloads,
    newId: () => uuidv7(),
  })
}
