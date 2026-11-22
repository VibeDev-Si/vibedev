/**
 * VibeDev Messages: what the chat guest's preload (preload-messages-guest.ts) reports to the shell besides clicked
 * notifications. It runs in the preload's isolated world of the Element document and imports nothing but the DOM, so
 * the sandboxed preload can bundle it.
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
