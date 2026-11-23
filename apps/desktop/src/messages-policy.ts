/**
 * Navigation, request and authorization rules of the Messages guest. Every origin, path and identity comes from the
 * validated {@link MessagesDeployment}; the Synapse page paths below are Synapse's own fixed endpoints.
 */
import { createHash } from 'node:crypto'
import type { DesktopGuestNavigationSource } from './browser-guests.ts'
import type { MessagesDeployment } from './messages-deployment.ts'

// The consent fields of the cross-repository contract (section 3); the account plugin and the Host check the same.
const SUBJECT = /^[1-9]\d{0,18}$/u
const HANDLE = /^[A-Za-z0-9_-]{43}$/u
const STATE = /^[A-Za-z0-9_-]{16,256}$/u
const CODE = /^[A-Za-z0-9_-]{43}$/u
const MAX_CALLBACK_LENGTH = 1024
const ROOM_ID = /^![A-Za-z0-9_+=/-]{1,256}$/u
/** The first document of a guest is `about:blank#<lease>`, where the lease is a UUID. */
const LEASE_DOCUMENT = /^about:blank#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
/**
 * Element routes a chat link or a plugin may open in the guest: a room (by id, or by alias, raw `#…` or `%23…`, as
 * Element's own address bar shows it), a user, or home.
 */
const CHAT_ROUTE = /^#\/(?:home|room\/\S+|user\/\S+)$/u
/** Synapse's OIDC redirect endpoint. */
const OIDC_CALLBACK_PATH = '/_synapse/client/oidc/callback'
/** Synapse pages of an SSO sign-in after the identity provider answers. */
const SYNAPSE_SSO_PAGES = new Set([OIDC_CALLBACK_PATH, '/_synapse/client/pick_idp', '/_synapse/client/pick_username/account_details',
  '/_synapse/client/pick_username/check', '/_synapse/client/new_user_consent', '/_synapse/client/sso_register'])
/** Read-only media requests that Element's service worker sends with the access token. */
const WORKER_PATHS = ['/_matrix/client/v1/media/download/', '/_matrix/client/v1/media/thumbnail/',
  '/_matrix/media/v3/download/', '/_matrix/media/v3/thumbnail/']
const LOGOUT = /^\/_matrix\/client\/(?:v3|r0)\/logout(?:\/all)?$/u

/** What a request carrying an `Authorization` header needs before it is sent. */
export type MessagesCredentialUse = 'verify' | 'logout' | 'none'

function parsed(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  return url.username === '' && url.password === '' ? url : undefined
}

function chatOrigin(deployment: MessagesDeployment): string { return new URL(deployment.chatUrl).origin }

/**
 * @param value - Candidate VibeDev user id.
 * @returns Whether it is a VibeDev user id the consent service accepts.
 */
export function isMessagesSubject(value: unknown): value is string {
  return typeof value === 'string' && SUBJECT.test(value)
}

/**
 * @param deployment - Validated deployment.
 * @param subject - VibeDev user id.
 * @returns The Matrix user id the deployment maps that user to.
 */
export function messagesMatrixUserId(deployment: MessagesDeployment, subject: string): string {
  return deployment.matrixUserIdTemplate.replace('{sub}', subject)
}

/**
 * Persistent partition of one VibeDev user on one homeserver; another deployment never shares its storage.
 * @param deployment - Validated deployment.
 * @param subject - VibeDev user id.
 * @returns Electron partition name.
 */
export function messagesPartition(deployment: MessagesDeployment, subject: string): string {
  const key = createHash('sha256').update(JSON.stringify([deployment.homeserverUrl, subject])).digest('hex')
  return `persist:vdm-${key.slice(0, 32)}`
}

/**
 * @param directory - an entry of Electron's `Partitions` directory, which keeps `persist:<name>` under `<name>`.
 * @returns the Messages partition stored there, of any account and deployment, or undefined.
 */
export function messagesPartitionOfDirectory(directory: string): string | undefined {
  return /^vdm-[0-9a-f]{32}$/u.test(directory) ? `persist:${directory}` : undefined
}

/**
 * @param deployment - Validated deployment.
 * @param value - URL of a guest document or request.
 * @returns Whether it is the Element application document.
 */
export function isMessagesChatDocument(deployment: MessagesDeployment, value: string): boolean {
  const url = parsed(value)
  return url !== undefined && url.origin === chatOrigin(deployment) && (url.pathname === '/' || url.pathname === '/index.html')
}

/**
 * @param value - URL of a guest document.
 * @returns Whether it is the blank page a lease starts with, `about:blank#<lease>`.
 */
export function isMessagesLeaseDocument(value: string): boolean {
  return LEASE_DOCUMENT.test(value)
}

/**
 * Element documents a link in the chat or a plugin may open in the guest: no query, which the server would see, and
 * no fragment except a room, a user or home, so nothing can start a sign-in or registration this way.
 * @param deployment - Validated deployment.
 * @param value - Requested URL.
 * @returns Whether it is such an Element document.
 */
export function isMessagesChatRoute(deployment: MessagesDeployment, value: string): boolean {
  const fragment = value.indexOf('#')
  if ((fragment < 0 ? value : value.slice(0, fragment)).includes('?') || !isMessagesChatDocument(deployment, value)) return false
  const { hash } = new URL(value)
  return hash === '' || CHAT_ROUTE.test(hash)
}

/**
 * A query on the Element document reaches the server, and `loginToken` there signs Element in, so only the sign-in's
 * own redirect or the homeserver's confirmation page may add one; a document of the chat or the account site may not.
 */
function chatDocumentReachable(deployment: MessagesDeployment, target: string, source: DesktopGuestNavigationSource): boolean {
  const fragment = target.indexOf('#')
  if (!(fragment < 0 ? target : target.slice(0, fragment)).includes('?') || source.kind === 'redirect') return true
  return parsed(source.url)?.origin === deployment.homeserverUrl
}

function ssoPage(deployment: MessagesDeployment, url: URL): boolean {
  if (url.origin !== deployment.homeserverUrl) return false
  return SYNAPSE_SSO_PAGES.has(url.pathname) || url.pathname === `/_matrix/client/v3/login/sso/redirect/${deployment.idpId}`
    || url.pathname === `/_matrix/client/r0/login/sso/redirect/${deployment.idpId}`
}

/**
 * Main-frame destinations of the guest. Element and the SSO pages are always reachable. The VibeDev account pages are
 * reachable through redirects of the sign-in and from account documents; a homeserver document reaches only the
 * authorization endpoint, and the Element document none of them, so chat content cannot open the authorization pages.
 * @param deployment - Validated deployment.
 * @param target - Requested main-frame URL.
 * @param source - The redirect or the document that started the navigation.
 * @returns Whether the navigation may proceed.
 */
export function messagesNavigationAllowed(deployment: MessagesDeployment, target: string, source: DesktopGuestNavigationSource): boolean {
  const url = parsed(target)
  if (url?.protocol !== 'https:') return false
  if (isMessagesChatDocument(deployment, target)) return chatDocumentReachable(deployment, target, source)
  if (ssoPage(deployment, url)) return true
  if (!deployment.accountOrigins.includes(url.origin)) return false
  if (source.kind === 'redirect') return true
  const from = parsed(source.url)
  if (from === undefined) return false
  return deployment.accountOrigins.includes(from.origin)
    || (from.origin === deployment.homeserverUrl && url.pathname === deployment.authorizePath)
}

/** What a request loads: the guest's document, a frame's document, or anything else. */
export type MessagesRequestKind = 'mainFrame' | 'subFrame' | 'other'

/**
 * VibeDev: scheme of the page a blocked frame shows instead of the site it asked for (messages-embeds.ts). The shell
 * serves it in Messages partitions only; it runs no script and shows no content of the blocked site.
 */
export const MESSAGES_EMBED_SCHEME = 'vibedev-embed'

/**
 * Downloads of the chat: Element saves files from the homeserver's media and from its own `blob:` URLs. It decrypts an
 * encrypted attachment in its sandboxed `usercontent/` frame, whose blob URLs have an opaque origin (`blob:null/…`) and
 * cannot be attributed to a frame; any other sandboxed frame makes the same URLs, so the session lets one start only
 * shortly after the person's click in the guest, one per click ({@link isMessagesOpaqueDownload}). Electron reports no
 * initiating frame for any download, so the address decides; every download shows the save dialog. Element makes no
 * `data:` download, so none is accepted.
 * @param deployment - Validated deployment.
 * @param value - The download's URL.
 * @returns whether the chat may download it.
 */
export function messagesDownloadAllowed(deployment: MessagesDeployment, value: string): boolean {
  const url = parsed(value)
  if (url === undefined) return false
  if (url.protocol === 'blob:' && url.origin === 'null') return true
  if (url.protocol !== 'https:' && url.protocol !== 'blob:') return false
  return url.origin === chatOrigin(deployment) || url.origin === deployment.homeserverUrl
}

/**
 * @param value - a download's URL.
 * @returns whether it is an opaque `blob:null` URL, as Element's sandboxed attachment frame makes, and any other
 * sandboxed frame can.
 */
export function isMessagesOpaqueDownload(value: string): boolean {
  const url = parsed(value)
  return url?.protocol === 'blob:' && url.origin === 'null'
}

/**
 * @param value - a URL.
 * @param prefix - an origin and path; the path matches whole segments when it ends in `/`.
 * @returns whether the URL lies under the prefix, whatever query or fragment follows.
 */
function under(value: string, prefix: string): boolean {
  const url = parsed(value)
  if (url === undefined || !URL.canParse(prefix)) return false
  const base = new URL(prefix)
  if (url.protocol !== base.protocol || url.host !== base.host) return false
  const path = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`
  return url.pathname === base.pathname || url.pathname.startsWith(path)
}

/** Path of Element Web's bundled Element Call page on the chat origin (Element Web 1.12.35, `ElementCall.generateWidgetUrl`). */
export const MESSAGES_CALL_PATH = '/widgets/element-call/'

/**
 * Characters no call path may hold: percent-encoding, path parameters and backslashes, which a proxy or a server could
 * resolve to another path (`..%2F`) than the one compared here.
 */
const UNSAFE_PATH = /[%;\\]/u

/**
 * @param deployment - Validated deployment.
 * @param value - URL a frame navigates to.
 * @returns whether it loads the Element Call page: the chat origin and exactly {@link MESSAGES_CALL_PATH}, whatever query
 * or fragment follows, in a deployment that configures `rtc`.
 */
export function isMessagesCallPage(deployment: MessagesDeployment, value: string): boolean {
  const url = parsed(value)
  return deployment.rtc !== undefined && url?.origin === chatOrigin(deployment) && url.pathname === MESSAGES_CALL_PATH
}

/**
 * @param deployment - Validated deployment.
 * @param value - The current URL of a frame that loaded the call page; Element Call may route within its path.
 * @returns whether it lies within {@link MESSAGES_CALL_PATH} on the chat origin, without unsafe characters.
 */
export function isMessagesCallDocument(deployment: MessagesDeployment, value: string): boolean {
  const url = parsed(value)
  return deployment.rtc !== undefined && url?.origin === chatOrigin(deployment) && url.pathname.startsWith(MESSAGES_CALL_PATH)
    && !UNSAFE_PATH.test(url.pathname)
}

/**
 * What a request of the call page reaches:
 * - `jwt`: the LiveKit JWT service, at or below `rtc.jwtServiceUrl`;
 * - `sfu`: the SFU's signalling WebSocket (`{sfuUrl}/rtc`, `{sfuUrl}/rtc/v1`) or LiveKit's HTTPS connection check on the
 *   same host and path (`/rtc/validate`, `/rtc/v1/validate`), exactly;
 * - `media`: an HTTPS URL of a media origin.
 * @param deployment - Validated deployment.
 * @param value - Request URL.
 * @returns the target, or undefined for any other URL, a path with unsafe characters included.
 */
export function messagesCallTarget(deployment: MessagesDeployment, value: string): 'jwt' | 'sfu' | 'media' | undefined {
  const rtc = deployment.rtc
  const url = parsed(value)
  if (rtc === undefined || url === undefined || UNSAFE_PATH.test(url.pathname)) return undefined
  if (under(value, rtc.jwtServiceUrl)) return 'jwt'
  const sfu = new URL(rtc.sfuUrl)
  const base = sfu.pathname.replace(/\/$/u, '')
  if (url.host === sfu.host && url.protocol === 'wss:' && [`${base}/rtc`, `${base}/rtc/v1`].includes(url.pathname)) return 'sfu'
  if (url.host === sfu.host && url.protocol === 'https:' && [`${base}/rtc/validate`, `${base}/rtc/v1/validate`].includes(url.pathname)) {
    return 'sfu'
  }
  if (url.protocol === 'https:' && rtc.mediaOrigins?.includes(url.origin) === true) return 'media'
  return undefined
}

/**
 * Requests only the Element Call page may send ({@link messagesCallTarget}); every other WebSocket of the partition stays
 * refused. The session also requires the sending frame to be one that loaded the call page directly under the Element
 * document (messages-session.ts).
 * @param deployment - Validated deployment.
 * @param value - Request URL.
 * @param frameUrl - current URL of the frame that sends it; undefined for a request without a frame.
 * @returns Whether a call page at that URL may send the request.
 */
export function messagesCallRequestAllowed(deployment: MessagesDeployment, value: string, frameUrl: string | undefined): boolean {
  return frameUrl !== undefined && isMessagesCallDocument(deployment, frameUrl) && messagesCallTarget(deployment, value) !== undefined
}

/**
 * LiveKit puts its own access token in the query of the SFU's requests (the WebSocket and the HTTPS `/rtc/validate`);
 * the rules for the Matrix access token, which refuse a token in a query, do not concern exactly these paths.
 * @param deployment - Validated deployment.
 * @param value - Request URL.
 * @param frameUrl - current URL of the frame that sends it; undefined for a request without a frame.
 * @returns whether a call page at that URL sends the request to the SFU.
 */
export function isMessagesCallSfuRequest(deployment: MessagesDeployment, value: string, frameUrl: string | undefined): boolean {
  return frameUrl !== undefined && isMessagesCallDocument(deployment, frameUrl) && messagesCallTarget(deployment, value) === 'sfu'
}

/** Origins a frame inside the chat may show besides the chat, the homeserver and the integrations site. */
export type MessagesEmbedOrigins = ReadonlySet<string>

const NO_EMBEDS: MessagesEmbedOrigins = new Set()

/**
 * Requests of the Messages partition: documents follow the navigation rules (a redirect may land on any of them);
 * frames show only chat, homeserver and integrations documents, documents of the trusted embed origins the chat site
 * lists (messages-embeds.ts) and the shell's page for a blocked frame, so a page inside the chat never shows an account
 * page; other requests stay on the chat, homeserver, integrations, trusted embed and account origins. No frame or
 * resource rule ever admits a main document: the chat's main frame stays on the chat site.
 * @param deployment - Validated deployment.
 * @param value - Request URL.
 * @param kind - What the request loads.
 * @param embeds - Trusted embed origins, each an HTTPS origin; empty when the chat site lists none.
 * @returns Whether the request may be sent.
 */
export function messagesRequestAllowed(deployment: MessagesDeployment, value: string, kind: MessagesRequestKind,
  embeds: MessagesEmbedOrigins = NO_EMBEDS): boolean {
  const url = parsed(value)
  if (url === undefined) return false
  if (kind === 'mainFrame') {
    return LEASE_DOCUMENT.test(value) || messagesNavigationAllowed(deployment, value, { kind: 'redirect' })
      || (url.protocol === 'blob:' && url.origin === chatOrigin(deployment))
  }
  if (url.protocol === 'https:' || url.protocol === 'blob:') {
    if (url.origin === chatOrigin(deployment) || url.origin === deployment.homeserverUrl) return true
    if (url.origin === deployment.integrationsOrigin || embeds.has(url.origin)) return true
    return kind === 'other' && deployment.accountOrigins.includes(url.origin)
  }
  if (kind === 'subFrame' && url.protocol === `${MESSAGES_EMBED_SCHEME}:`) return true
  return url.protocol === 'data:' || value === 'about:blank'
}

/**
 * Recognize the gateway's redirect to the authorization page.
 * @param deployment - Validated deployment.
 * @param value - Redirect or navigation target.
 * @returns The request handle when the URL is exactly the authorization page with one valid `request` parameter.
 */
export function messagesConsentHandle(deployment: MessagesDeployment, value: string): string | undefined {
  if (value.length > 1024) return undefined
  const url = parsed(value)
  const page = new URL(deployment.consentPageUrl)
  if (url === undefined || url.origin !== page.origin || url.pathname !== page.pathname || url.hash !== '') return undefined
  const [first, ...rest] = url.searchParams
  if (first === undefined || rest.length > 0 || first[0] !== 'request' || !HANDLE.test(first[1])) return undefined
  return first[1]
}

/**
 * The Matrix callback a consent answer must lead to. The account plugin checks the same callback against its own
 * `chatConsent.callbackUrl`, which `@vibedev/dsh-defaults` sets (or leaves at the plugin default); the two must match.
 * @param deployment - Validated deployment.
 * @returns The homeserver's Synapse OIDC callback URL (origin and path).
 */
export function messagesOidcCallbackUrl(deployment: MessagesDeployment): string {
  return `${deployment.homeserverUrl}${OIDC_CALLBACK_PATH}`
}

/**
 * Check the Matrix callback returned for one authorization request, by the account plugin's rules
 * (`readChatConsentCallback`): at most 1024 characters, in canonical form (`new URL(value).href === value`), https,
 * without credentials or any `#`, on the homeserver's OIDC callback path, with exactly two raw query parameters —
 * `state` and `code` for an approval, `state` and `error=access_denied` for a refusal — compared as sent, never decoded.
 * @param deployment - Validated deployment; the callback is the homeserver's OIDC redirect endpoint.
 * @param value - URL returned by the consent service.
 * @param approve - Whether the request was approved.
 * @returns The callback URL unchanged, or undefined when it is not exactly the expected callback.
 */
export function messagesConsentCallback(deployment: MessagesDeployment, value: string, approve: boolean): string | undefined {
  if (value.length === 0 || value.length > MAX_CALLBACK_LENGTH || value.includes('#') || !URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.href !== value || url.protocol !== 'https:' || url.username !== '' || url.password !== ''
    || `${url.origin}${url.pathname}` !== messagesOidcCallbackUrl(deployment)) return undefined
  const pairs = url.search.slice(1).split('&')
  if (pairs.length !== 2) return undefined
  const query = new Map<string, string>()
  for (const pair of pairs) {
    const separator = pair.indexOf('=')
    if (separator <= 0 || query.has(pair.slice(0, separator))) return undefined
    query.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
  if (!STATE.test(query.get('state') ?? '')) return undefined
  const valid = approve ? CODE.test(query.get('code') ?? '') : query.get('error') === 'access_denied'
  return valid ? value : undefined
}

/**
 * Requests that carry the Matrix access token: the homeserver API and the support endpoint are verified against the
 * expected Matrix user; logout always passes so a mismatched session can still end.
 * @param deployment - Validated deployment.
 * @param value - Request URL.
 * @returns How a request with an `Authorization` header is treated.
 */
export function messagesCredentialUse(deployment: MessagesDeployment, value: string): MessagesCredentialUse {
  const url = parsed(value)
  if (url === undefined) return 'none'
  if (url.origin === deployment.homeserverUrl) return LOGOUT.test(url.pathname) ? 'logout' : 'verify'
  return deployment.supportPath !== undefined && url.origin === chatOrigin(deployment) && url.pathname === deployment.supportPath
    ? 'verify' : 'none'
}

/**
 * Requests without a guest document: Element's service worker fetches authenticated media and the version list.
 * @param deployment - Validated deployment.
 * @param value - Request URL.
 * @param method - HTTP method.
 * @returns Whether a request from no guest document may carry the access token.
 */
export function messagesWorkerRequest(deployment: MessagesDeployment, value: string, method: string): boolean {
  const url = parsed(value)
  return method === 'GET' && url !== undefined && url.origin === deployment.homeserverUrl
    && (url.pathname === '/_matrix/client/versions' || WORKER_PATHS.some(path => url.pathname.startsWith(path)))
}

/**
 * @param value - A link the guest asked to open in a new window.
 * @returns The HTTP(S) URL without credentials to hand to the system browser, or undefined.
 */
export function messagesExternalUrl(value: string): string | undefined {
  const url = parsed(value)
  return url !== undefined && (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : undefined
}

/**
 * @param deployment - Validated deployment.
 * @param value - Room id from the support endpoint.
 * @returns Whether it is an opaque room id, optionally on the deployment's server name.
 */
export function isMessagesSupportRoom(deployment: MessagesDeployment, value: unknown): value is string {
  if (typeof value !== 'string') return false
  const separator = value.indexOf(':')
  if (separator < 0) return ROOM_ID.test(value)
  const serverName = deployment.matrixUserIdTemplate.slice(deployment.matrixUserIdTemplate.indexOf(':') + 1)
  return ROOM_ID.test(value.slice(0, separator)) && value.slice(separator + 1) === serverName
}
