/**
 * VibeDev Messages: what a chat guest lets its `<webview>` element do and learn. Any client plugin in the application
 * document can reach that element; it can show the chat, zoom, reload or stop it and read its loading state, but not
 * script, style, search or capture it, type into it, read its selection, open DevTools on it, move it through its
 * history, or see the one-time login token that a sign-in passes in Element's address.
 */
import type { GuardableGuest, GuestGuards, GuestGuardRules, GuestMethodRule } from './guest-guard.ts'
import type { MessagesDeployment } from './messages-deployment.ts'
import { isMessagesChatRoute, isMessagesLeaseDocument } from './messages-policy.ts'

/**
 * The Electron release whose `<webview>` lists below the rules classify. A test fails when the installed Electron is
 * another one: its element methods, the screen-capture grant (messages-session.ts) and the rule that a session's frame
 * preloads run in main frames only while `nodeIntegrationInSubFrames` is false (preload-messages-guest.ts, registered in
 * messages-session.ts) must then be audited again.
 */
export const MESSAGES_GUEST_ELECTRON = '44.11.5'

/**
 * Electron 44.11.5 `lib/common/web-view-methods.ts` (identical to 44.7.0's): `syncMethods` without the history methods,
 * then `asyncMethods`. The element calls each of them on the guest object.
 */
export const ELECTRON_WEBVIEW_METHODS = [
  'getURL', 'getTitle', 'isLoading', 'isLoadingMainFrame', 'isWaitingForResponse', 'stop', 'reload', 'reloadIgnoringCache',
  'isCrashed', 'setUserAgent', 'getUserAgent', 'openDevTools', 'closeDevTools', 'isDevToolsOpened', 'isDevToolsFocused',
  'inspectElement', 'setAudioMuted', 'isAudioMuted', 'isCurrentlyAudible', 'undo', 'redo', 'cut', 'copy', 'centerSelection',
  'paste', 'pasteAndMatchStyle', 'delete', 'selectAll', 'unselect', 'scrollToTop', 'scrollToBottom', 'adjustSelection',
  'replace', 'replaceMisspelling', 'findInPage', 'stopFindInPage', 'downloadURL', 'inspectSharedWorker',
  'inspectServiceWorker', 'showDefinitionForSelection', 'getZoomFactor', 'getZoomLevel', 'getZoomMode', 'setZoomFactor',
  'setZoomLevel', 'setZoomMode',
  'capturePage', 'loadURL', 'executeJavaScript', 'insertCSS', 'insertText', 'removeInsertedCSS', 'send', 'sendToFrame',
  'sendInputEvent', 'setLayoutZoomLevelLimits', 'setVisualZoomLevelLimits', 'print', 'printToPDF',
] as const

/**
 * Electron 44.11.5 `navigationHistorySyncMethods`, as the element names them; the guest-view IPC calls them on the
 * guest's `navigationHistory`, where `clearHistory` is `clear`.
 */
export const ELECTRON_WEBVIEW_HISTORY_METHODS = {
  canGoBack: 'canGoBack', canGoForward: 'canGoForward', canGoToOffset: 'canGoToOffset', clearHistory: 'clear',
  goBack: 'goBack', goForward: 'goForward', goToIndex: 'goToIndex', goToOffset: 'goToOffset',
} as const

/**
 * Electron 44.11.5 `properties`. Each is an accessor of the guest that calls the guest's own method, so the method
 * rules decide them: `userAgent` reads through `getUserAgent` and writes through the refused `setUserAgent`;
 * `audioMuted`, `zoomLevel`, `zoomFactor`, `zoomMode` and `frameRate` stay available.
 */
export const ELECTRON_WEBVIEW_PROPERTIES = ['audioMuted', 'userAgent', 'zoomLevel', 'zoomFactor', 'zoomMode', 'frameRate'] as const

/**
 * The element methods a chat guest keeps, ignores or rewrites; every other method of {@link ELECTRON_WEBVIEW_METHODS},
 * including one nobody classified, is refused. Edit commands do nothing instead of throwing because Electron's
 * edit-menu roles call them on the focused guest on Linux; the keyboard keeps working in the page itself.
 * `stopFindInPage` does nothing either: `findInPage` is refused, so there is no search to stop, and the page's own
 * search stays untouched.
 */
const PERMITTED: Partial<Record<(typeof ELECTRON_WEBVIEW_METHODS)[number], Exclude<GuestMethodRule, 'refuse'>>> = {
  getURL: 'redact', getTitle: 'redact', loadURL: 'load',
  isLoading: 'allow', isLoadingMainFrame: 'allow', isWaitingForResponse: 'allow', stop: 'allow', reload: 'allow',
  reloadIgnoringCache: 'allow', isCrashed: 'allow', getUserAgent: 'allow', closeDevTools: 'allow', isDevToolsOpened: 'allow',
  isDevToolsFocused: 'allow', setAudioMuted: 'allow', isAudioMuted: 'allow', isCurrentlyAudible: 'allow',
  scrollToTop: 'allow', scrollToBottom: 'allow', stopFindInPage: 'inert',
  getZoomFactor: 'allow', getZoomLevel: 'allow', getZoomMode: 'allow', setZoomFactor: 'allow', setZoomLevel: 'allow',
  setZoomMode: 'allow', setLayoutZoomLevelLimits: 'allow', setVisualZoomLevelLimits: 'allow',
  undo: 'inert', redo: 'inert', cut: 'inert', copy: 'inert', centerSelection: 'inert', paste: 'inert',
  pasteAndMatchStyle: 'inert', delete: 'inert', selectAll: 'inert', unselect: 'inert', adjustSelection: 'inert',
  replace: 'inert', replaceMisspelling: 'inert', showDefinitionForSelection: 'inert',
}

/** History queries stay available; moving through the history is refused, for Electron emits no `will-frame-navigate`. */
const PERMITTED_HISTORY: Partial<Record<keyof typeof ELECTRON_WEBVIEW_HISTORY_METHODS, 'allow'>> = {
  canGoBack: 'allow', canGoForward: 'allow', canGoToOffset: 'allow', clearHistory: 'allow',
}

/** Events that carry the person's selection, Element's log, its link hovers or its icons. */
export const MESSAGES_GUEST_WITHHELD = ['context-menu', 'console-message', 'found-in-page', 'update-target-url', 'page-favicon-updated'] as const

/**
 * A parameter whose value signs in: Synapse's single sign-on login token, a Matrix access token, or the token Element
 * hands an integration manager.
 */
const SECRET_PARAMETER = /([?&#](?:loginToken|access_token|scalar_token)=)[^&#\s"'<>]*/giu

/**
 * @param text - a URL, title or other string a chat guest reports.
 * @returns the text with the values of `loginToken`, `access_token` and `scalar_token` parameters removed.
 */
export function redactMessagesSecrets(text: string): string {
  return text.replace(SECRET_PARAMETER, '$1')
}

/**
 * @param deployment - Validated deployment.
 * @param url - a URL a caller of the guest's `loadURL` asks for.
 * @returns whether it is the blank page a lease starts and ends with, or an Element room, user or home without a query.
 */
export function messagesGuestLoadable(deployment: MessagesDeployment, url: string): boolean {
  return url === 'about:blank' || isMessagesLeaseDocument(url) || isMessagesChatRoute(deployment, url)
}

/**
 * @param deployment - Validated deployment.
 * @returns the rules of a chat guest: every method of Electron 44.11.5's lists classified, unclassified ones refused.
 */
export function messagesGuestRules(deployment: MessagesDeployment): GuestGuardRules {
  const methods: Record<string, GuestMethodRule> = {}
  for (const name of ELECTRON_WEBVIEW_METHODS) methods[name] = PERMITTED[name] ?? 'refuse'
  const history: Record<string, 'allow' | 'refuse'> = {}
  for (const [name, target] of Object.entries(ELECTRON_WEBVIEW_HISTORY_METHODS)) {
    history[target] = PERMITTED_HISTORY[name as keyof typeof ELECTRON_WEBVIEW_HISTORY_METHODS] ?? 'refuse'
  }
  return {
    methods,
    history,
    withheld: MESSAGES_GUEST_WITHHELD,
    loadable: url => messagesGuestLoadable(deployment, url),
    redact: redactMessagesSecrets,
    refusal: method => /* plain-error: The refused webview call fails in the app document through Electron's guest-view IPC; nothing routes on it. */ new Error(`desktop messages: ${method} is not available for the chat`),
  }
}

/**
 * Guard a guest of a Messages partition; the shell's own calls use `guards.shellMethods`.
 * @param guards - the guards the Messages controller owns.
 * @param contents - the guest, before its `<webview>` element can reach it.
 * @param deployment - Validated deployment.
 * @param observe - the shell's own view of the withheld events, such as the context menu of a selection.
 */
export function guardMessagesGuest(guards: GuestGuards, contents: GuardableGuest, deployment: MessagesDeployment,
  observe?: (name: string, args: readonly unknown[]) => void): void {
  // Only the context menu of a selection reaches the shell's observer; the console, hovers and icons reach nobody.
  guards.guard(contents, observe === undefined ? messagesGuestRules(deployment)
    : { ...messagesGuestRules(deployment), observed: ['context-menu'], observe })
}
