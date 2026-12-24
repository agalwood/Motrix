/**
 * Lets the pause and resume actions reach a yt-dlp-run download without
 * extra wiring. The coordinator registers itself when it is created.
 */
export interface YtdlpDirectController {
  pause: (taskId: string) => Promise<boolean>
  resume: (taskId: string) => Promise<boolean>
}

const controllers = new Set<YtdlpDirectController>()

export function registerYtdlpDirectController(
  controller: YtdlpDirectController
): void {
  controllers.add(controller)
}

/** True when a running yt-dlp download was stopped (its partial files stay). */
export async function pauseYtdlpDirect(taskId: string): Promise<boolean> {
  for (const c of controllers) {
    if (await c.pause(taskId)) return true
  }
  return false
}

/** True when a paused yt-dlp download was started again. */
export async function resumeYtdlpDirect(taskId: string): Promise<boolean> {
  for (const c of controllers) {
    if (await c.resume(taskId)) return true
  }
  return false
}

let restartHandler: ((taskId: string) => Promise<boolean>) | null = null

export function registerYtdlpRestartHandler(
  handler: (taskId: string) => Promise<boolean>
): void {
  restartHandler = handler
}

/** True when a restart-stopped engine download was searched again and started anew. */
export async function resumeYtdlpRestart(taskId: string): Promise<boolean> {
  return restartHandler ? restartHandler(taskId) : false
}
