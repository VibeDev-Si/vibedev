/**
 * VibeDev: who needs a window's taskbar button flashing (Windows, Linux). Each need is registered by its source — new
 * chat messages, a waiting mandatory update — and the flashing stops only when no source needs it any more, so one
 * source clearing its need never ends another's.
 */

/** The parts of a window the registry uses. */
export type AttentionWindow = { flashFrame(flag: boolean): void; isDestroyed(): boolean }

/** Flashing needs by window and source. */
export class WindowAttention {
  private readonly needs = new WeakMap<AttentionWindow, Set<string>>()

  /**
   * @param window - the window whose taskbar button flashes.
   * @param source - who needs it, such as `messages` or `update`.
   * @param flashing - true starts (or restarts) the flashing for this source; false withdraws its need.
   */
  set(window: AttentionWindow, source: string, flashing: boolean): void {
    if (window.isDestroyed()) return
    let sources = this.needs.get(window)
    if (sources === undefined) {
      sources = new Set()
      this.needs.set(window, sources)
    }
    const before = sources.size > 0
    if (flashing) sources.add(source)
    else sources.delete(source)
    if (flashing) window.flashFrame(true)
    else if (before && sources.size === 0) window.flashFrame(false)
  }
}
