/**
 * DevTools keys of the product window, read before the page sees them.
 *
 * Off macOS, Electron only matches application-menu accelerators against a key the page leaves unhandled,
 * so an editor, a terminal or any page listener that consumes F12 or Ctrl+Shift+I would hide DevTools.
 * The main process reads these two keys first instead; macOS menus take key equivalents before the page.
 */
import type { Input, WebContents } from 'electron'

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
export function toggleDevTools(contents: WebContents): void {
  if (contents.isDestroyed()) return
  if (contents.isDevToolsOpened()) contents.closeDevTools()
  else contents.openDevTools({ mode: 'detach' })
}

/**
 * Toggle DevTools from F12 and Ctrl+Shift+I on a product page. A listener that already consumed the key — an
 * update overlay blocking input, or a user shortcut bound to it — keeps it.
 * @param contents - Product page; the listener ends with it.
 * @returns Listener disposer.
 */
export function attachDevToolsShortcut(contents: WebContents): () => void {
  const listener = (event: Electron.Event, input: Input): void => {
    if (event.defaultPrevented || !isDevToolsShortcut(input)) return
    // The page and the menu accelerator never see the key, so one press toggles once.
    event.preventDefault()
    toggleDevTools(contents)
  }
  contents.on('before-input-event', listener)
  return () => { if (!contents.isDestroyed()) contents.off('before-input-event', listener) }
}
