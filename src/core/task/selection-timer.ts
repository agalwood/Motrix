/** A host-owned alarm for tasks waiting for the user's selection. Replacing the
 * deadline invalidates the old callback; closing a renderer has no effect. */
export class SelectionTimer {
  private timer?: ReturnType<typeof setTimeout>

  clear() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  after(delayMs: number, callback: () => void) {
    this.clear()
    this.timer = setTimeout(callback, Math.max(0, delayMs))
    this.timer.unref?.()
  }
}
