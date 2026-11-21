/**
 * VibeDev Messages: what a chat guest refuses its `<webview>` element and what the element learns of it. Any client
 * plugin in the application document can reach that element; it can show the chat but not script it, capture or export
 * it, read its selection, open DevTools on it, or see the one-time login token that a sign-in passes in Element's URL.
 */
import { guardGuest, type GuardableGuest } from './guest-guard.ts'
import type { MessagesDeployment } from './messages-deployment.ts'
import { isMessagesChatDocument } from './messages-policy.ts'

/**
 * Methods that run script in the page, change its styles or text, send it input or messages, capture, print, save or
 * download from it, search its text, or open DevTools on it. The last two of the first line are no `<webview>` methods
 * in Electron 44; they are refused in case a later release adds them.
 */
export const MESSAGES_GUEST_REFUSED = [
  'executeJavaScript', 'executeJavaScriptInIsolatedWorld', 'savePage',
  'insertCSS', 'removeInsertedCSS', 'insertText', 'send', 'sendToFrame', 'sendInputEvent',
  'capturePage', 'print', 'printToPDF', 'downloadURL', 'findInPage',
  'openDevTools', 'inspectElement', 'inspectSharedWorker', 'inspectServiceWorker',
] as const

/**
 * Edit commands, which read or change the selection and the draft. They do nothing instead of throwing because
 * Electron's edit-menu roles call them on the focused guest on Linux; the keyboard keeps working in the page itself.
 */
export const MESSAGES_GUEST_INERT = [
  'undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll', 'unselect', 'adjustSelection',
  'replace', 'replaceMisspelling',
] as const

/** Events that carry the person's selection or Element's log. */
export const MESSAGES_GUEST_WITHHELD = ['context-menu', 'console-message', 'found-in-page'] as const

/** A parameter whose value signs in: Synapse's single sign-on login token, or a Matrix access token. */
const SECRET_PARAMETER = /([?&#](?:loginToken|access_token)=)[^&#\s"'<>]*/giu

/**
 * @param text - a URL, title or other string a chat guest reports.
 * @returns the text with the values of `loginToken` and `access_token` parameters removed.
 */
export function redactMessagesSecrets(text: string): string {
  return text.replace(SECRET_PARAMETER, '$1')
}

/**
 * @param deployment - Validated deployment.
 * @param url - a URL a caller of the guest's `loadURL` asks for.
 * @returns whether it is the blank page a lease starts with or the Element document.
 */
export function messagesGuestLoadable(deployment: MessagesDeployment, url: string): boolean {
  return url === 'about:blank' || url.startsWith('about:blank#') || isMessagesChatDocument(deployment, url)
}

/**
 * Guard a guest of a Messages partition; the shell's own calls use `shellGuestMethods`.
 * @param contents - the guest, before its `<webview>` element can reach it.
 * @param deployment - Validated deployment.
 */
export function guardMessagesGuest(contents: GuardableGuest, deployment: MessagesDeployment): void {
  guardGuest(contents, {
    refused: MESSAGES_GUEST_REFUSED,
    inert: MESSAGES_GUEST_INERT,
    withheld: MESSAGES_GUEST_WITHHELD,
    loadable: url => messagesGuestLoadable(deployment, url),
    redact: redactMessagesSecrets,
    refusal: method => new Error(`desktop messages: ${method} is not available for the chat`),
  })
}
