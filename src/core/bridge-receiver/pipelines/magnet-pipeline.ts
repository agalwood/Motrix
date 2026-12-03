import type { BridgeSourceMeta } from '@shared/types/task'
import type { AdaptedMagnet } from '../submit-download-adapter'

export interface MagnetPipelineDeps {
  removeTask: (taskId: string) => Promise<void>
  submitMagnet: (
    uri: string,
    saveDir: string,
    sourceMeta: BridgeSourceMeta
  ) => Promise<string>
}

/** Keep the metadata deadline and the task identity for every bridge magnet. */
export class MagnetPipeline {
  constructor(private readonly deps: MagnetPipelineDeps) {}

  async dispatch(adapted: AdaptedMagnet): Promise<{ taskId: string }> {
    const taskId = await this.deps.submitMagnet(
      adapted.uri,
      adapted.saveDir,
      adapted.sourceMeta
    )
    return { taskId }
  }

  async cancel(taskId: string): Promise<void> {
    await this.deps.removeTask(taskId)
  }
}
