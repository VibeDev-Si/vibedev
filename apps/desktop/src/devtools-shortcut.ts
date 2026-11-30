/**
 * DevTools keys of the product window, read before the page sees them.
 *
 * Off macOS, Electron only matches application-menu accelerators against a key the page leaves unhandled,
 * so an editor, a terminal or any page listener that consumes F12 or Ctrl+Shift+I would hide DevTools.
 * The main process reads these two keys first instead; macOS menus take key equivalents before the page.
 */
import type { Input, WebContents } from 'electron'

/** The part of a page whose DevTools these functions open and close; Electron's WebContents is one. */
export type DevToolsPage = Pick<WebContents, 'isDestroyed' | 'isDevToolsOpened' | 'openDevTools' | 'closeDevTools'>

/** A page whose keys the DevTools shortcut reads; Electron's WebContents is one. */
export interface DevToolsKeyPage extends DevToolsPage {
  on(event: 'before-input-event', listener: (event: Electron.Event, input: Input) => void): unknown
  off(event: 'before-input-event', listener: (event: Electron.Event, input: Input) => void): unknown
}

/**
 * Whether one key event is a DevTools shortcut: F12 alone, or Ctrl+Shift+I.
 * @param input - Electron input event of a product page.
 * @returns Whether the press toggles DevTools; releases and auto-repeat do not.
 */
export function isDevToolsShortcut(input: Pick<Input, 'type' | 'key' | 'code' | 'control' | 'shift' | 'alt' | 'meta' | 'isAutoRepeat'>): boolean {
  if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt || input.meta) return false
  if (input.code === 'F12' || input.key === 'F12') return !input.control && !input.shift
  return input.control && input.shift && (input.code === 'KeyI' || input.key.toLowerCase() === 'i')
}

/**
 * Open detached DevTools for one page, or close them when they are open.
 * @param contents - Product page to inspect.
 */
export function toggleDevTools(contents: DevToolsPage): void {
  if (contents.isDestroyed()) return
  if (contents.isDevToolsOpened()) contents.closeDevTools()
  else contents.openDevTools({ mode: 'detach' })
}

/**
 * The page whose DevTools the menu item, F12 and Ctrl+Shift+I toggle: the one the user is looking at.
 *
 * Off macOS Electron runs the `toggleDevTools` role on `webContents.getFocusedWebContents()`, which is the first
 * attached `<webview>` guest (every attached guest reports its window's focus as its own), and a key pressed
 * inside a guest never reaches the product page. Both reach the target instead, so the window's owner points it
 * at whichever page is in front.
 */
export class DevToolsTarget {
  #resolve: () => DevToolsPage | undefined

  /**
   * @param resolve - Page in front now, or none while there is no page.
   */
  constructor(resolve: () => DevToolsPage | undefined) {
    this.#resolve = resolve
  }

  /**
   * Replace the resolver, for example when a remote page comes in front of the product page.
   * @param resolve - Page in front now, or none while there is no page.
   */
  set(resolve: () => DevToolsPage | undefined): void {
    this.#resolve = resolve
  }

  /** Toggle detached DevTools of the page in front; does nothing without one. */
  toggle(): void {
    const contents = this.#resolve()
    if (contents !== undefined) toggleDevTools(contents)
  }
}

/**
 * Toggle DevTools from F12 and Ctrl+Shift+I on a page. A listener that already consumed the key — an
 * update overlay blocking input, or a user shortcut bound to it — keeps it.
 * @param contents - Page whose keys are read; the listener ends with it.
 * @param toggle - What a press does; defaults to toggling DevTools of `contents` itself.
 * @returns Listener disposer.
 */
export function attachDevToolsShortcut(contents: DevToolsKeyPage, toggle: () => void = () => { toggleDevTools(contents) }): () => void {
  const listener = (event: Electron.Event, input: Input): void => {
    if (event.defaultPrevented || !isDevToolsShortcut(input)) return
    // The page and the menu accelerator never see the key, so one press toggles once.
    event.preventDefault()
    toggle()
  }
  contents.on('before-input-event', listener)
  return () => { if (!contents.isDestroyed()) contents.off('before-input-event', listener) }
}
