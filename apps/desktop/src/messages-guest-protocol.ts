/**
 * VibeDev Messages: what the chat guest's preload (preload-messages-guest.ts) does in the Element document besides
 * reporting clicked notifications: it reports the person's clicks, and lets the browser's menu open for a right-click on
 * the person's selection. It runs in the preload's isolated world and imports nothing but the DOM, so the sandboxed
 * preload can bundle it.
 */

/** IPC channel of the guest preload: the person clicked a link in the Element document. */
export const MESSAGES_LINK_CLICKED_CHANNEL = 'dsh-desktop:messages-link-clicked'

/** IPC channel of the guest preload: the person clicked anywhere in the Element document itself. */
export const MESSAGES_DOCUMENT_CLICKED_CHANNEL = 'dsh-desktop:messages-document-clicked'

/** What the click watcher reports. */
export interface ChatClickReports {
  /** Any trusted click in the document. */
  readonly clicked: () => void
  /** A trusted click on an HTTP(S) link, with its resolved address; follows `clicked`. */
  readonly link: (href: string) => void
}

/**
 * Report the person's clicks in a document: trusted `click` events (a primary click, or Enter or Space on a focused
 * control) and middle clicks (`auxclick`), seen in the capture phase before the page's own handlers, and the address
 * when the click is on an HTTP(S) `<a href>`. Events a script dispatches are never trusted, so a page cannot report a
 * click it made up; a click inside a frame of the document is that frame's event and never reaches this one.
 * @param target - the document's window.
 * @param report - receives the clicks.
 */
export function watchChatClicks(target: Pick<EventTarget, 'addEventListener'>, report: ChatClickReports): void {
  const handle = (event: Event): void => {
    if (!event.isTrusted) return
    if (event.type === 'auxclick' && (event as MouseEvent).button !== 1) return
    const origin = event.target
    const element = origin instanceof Element ? origin : origin instanceof Node ? origin.parentElement : null
    // A click on a frame or plugin element itself is aimed at its content, never at the Element document.
    if (element?.matches('iframe, frame, object, embed') === true) return
    report.clicked()
    const anchor = element?.closest('a[href]')
    const href = anchor instanceof HTMLAnchorElement ? anchor.href : undefined
    if (href !== undefined && /^https?:/iu.test(href)) report.link(href)
  }
  target.addEventListener('click', handle, true)
  target.addEventListener('auxclick', handle, true)

}

/** A right-click on these keeps the page's own handling: Element leaves links and images to the browser already, and a
 * frame or plugin element is aimed at its content. */
const PAGE_MENU_TARGETS = 'a, img, iframe, frame, object, embed'
/** Editable fields, where the browser's menu already opens. */
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

/**
 * Let the browser's own menu open for a right-click on the person's text selection, so the shell's menu (「复制」,
 * 「翻译」, messages.ts) gets the selection from Electron's `context-menu` event. Element Web 1.12 opens its own message
 * menu for every right-click on a message that is not on a link or an image, with or without a selection, and that menu
 * cannot translate. Registered in the preload's isolated world before any page script, the listener runs first in the
 * window's capture phase, where the page cannot replace the selection, range or event methods it uses, and stops a
 * trusted event whose point lies on a client rect of a selected range, so no page listener sees it. The browser's menu
 * is left to open (nothing calls `preventDefault`); only the selection's geometry is read, never its text, and nothing is
 * sent.
 * Left alone: events a script dispatches, an empty selection, a point outside it, links, images, frames, editable
 * fields, and a click inside a shadow tree, whose text the document's selection ranges do not locate.
 * @param target - the document's window.
 */
export function yieldSelectionMenus(target: Pick<Window, 'addEventListener' | 'getSelection'>): void {
  target.addEventListener('contextmenu', (event: Event) => {
    if (!event.isTrusted) return
    const { clientX, clientY } = event as MouseEvent
    if (typeof clientX !== 'number' || typeof clientY !== 'number') return
    const origin = event.composedPath()[0] ?? event.target
    const element = origin instanceof Element ? origin : origin instanceof Node ? origin.parentElement : null
    if (element === null || element.getRootNode() !== element.ownerDocument) return
    if (element.closest(PAGE_MENU_TARGETS) !== null || element.closest(EDITABLE) !== null) return
    if (element instanceof HTMLElement && element.isContentEditable) return
    const selection = target.getSelection()
    if (selection === null || selection.isCollapsed) return
    for (let index = 0; index < selection.rangeCount; index++) {
      const rects = selection.getRangeAt(index).getClientRects()
      for (let item = 0; item < rects.length; item++) {
        const rect = rects[item]
        if (rect !== undefined && rect.width > 0 && rect.height > 0
          && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
          event.stopImmediatePropagation()
          return
        }
      }
    }
  }, true)
}
