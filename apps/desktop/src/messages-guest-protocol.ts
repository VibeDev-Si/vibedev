/**
 * VibeDev Messages: what the chat guest's preload (preload-messages-guest.ts) reports to the shell besides clicked
 * notifications. It runs in the preload's isolated world of the Element document and imports nothing but the DOM, so
 * the sandboxed preload can bundle it.
 */

/** IPC channel of the guest preload: the person clicked a link in the Element document. */
export const MESSAGES_LINK_CLICKED_CHANNEL = 'dsh-desktop:messages-link-clicked'

/**
 * Report the HTTP(S) links the person clicks in a document: trusted `click` events (a primary click, or Enter on a
 * focused link) and middle clicks (`auxclick`) on an `<a href>`, seen in the capture phase before the page's own
 * handlers. Events a script dispatches are never trusted, so a page cannot report a click it made up.
 * @param target - the document's window.
 * @param send - receives the link's resolved address.
 */
export function watchChatLinkClicks(target: Pick<EventTarget, 'addEventListener'>, send: (href: string) => void): void {
  const report = (event: Event): void => {
    if (!event.isTrusted) return
    if (event.type === 'auxclick' && (event as MouseEvent).button !== 1) return
    const origin = event.target
    const element = origin instanceof Element ? origin : origin instanceof Node ? origin.parentElement : null
    const anchor = element?.closest('a[href]')
    const href = anchor instanceof HTMLAnchorElement ? anchor.href : undefined
    if (href !== undefined && /^https?:/iu.test(href)) send(href)
  }
  target.addEventListener('click', report, true)
  target.addEventListener('auxclick', report, true)
}
