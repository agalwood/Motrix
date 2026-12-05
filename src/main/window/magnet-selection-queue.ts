import type { MagnetFileSelectionPayload } from '@shared/schemas/add-task'

interface Deps {
  canOpen: () => boolean
  isPending: (taskId: string) => boolean
  read: (taskId: string) => Promise<MagnetFileSelectionPayload | undefined>
  show: (selection: MagnetFileSelectionPayload) => void
  onReadError: (taskId: string, error: unknown) => void
}

/** Only the visible form retains torrent bytes. Waiting tasks are read by ID
 *  from their persisted metadata when the previous window is dismissed. */
export class MagnetSelectionQueue {
  private readonly waiting = new Set<string>()
  private current?: string
  private reading = false

  constructor(private readonly deps: Deps) {}

  offer(selection: MagnetFileSelectionPayload): void {
    const id = selection.taskId
    if (id === this.current || !this.deps.isPending(id)) return
    if (
      this.current ||
      this.reading ||
      this.waiting.size ||
      !this.deps.canOpen()
    ) {
      this.waiting.add(id)
      return
    }
    this.present(selection)
  }

  dismiss(): void {
    this.current = undefined
  }

  async openNext(): Promise<void> {
    if (this.reading) return
    this.reading = true
    try {
      for (const id of this.waiting) {
        if (this.current || !this.deps.canOpen()) return
        if (this.deps.isPending(id)) {
          try {
            const selection = await this.deps.read(id)
            if (selection && this.deps.isPending(id)) {
              // Another form may have opened while the metadata was read.
              if (!this.deps.canOpen()) return
              this.waiting.delete(id)
              this.present(selection)
              return
            }
          } catch (error) {
            this.deps.onReadError(id, error)
          }
        }
        this.waiting.delete(id)
      }
    } finally {
      this.reading = false
    }
  }

  private present(selection: MagnetFileSelectionPayload): void {
    this.current = selection.taskId
    this.deps.show(selection)
  }
}
