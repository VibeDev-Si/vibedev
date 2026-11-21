/**
 * Navigation, request and authorization rules of the Messages guest. Every origin, path and identity comes from the
 * validated {@link MessagesDeployment}; the Synapse page paths below are Synapse's own fixed endpoints.
 */
import { createHash } from 'node:crypto'
import type { MessagesDeployment } from './messages-deployment.ts'

const SUBJECT = /^[1-9]\d{0,18}$/u
const HANDLE = /^[A-Za-z0-9_-]{43}$/u
const STATE = /^[A-Za-z0-9_-]{16,256}$/u
const CODE = /^[A-Za-z0-9_-]{43}$/u
const ROOM_ID = /^![A-Za-z0-9_+=/-]{1,256}$/u
/** The first document of a guest is `about:blank#<lease>`, where the lease is a UUID. */
const LEASE_DOCUMENT = /^about:blank#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
/** Synapse's OIDC redirect endpoint. */
const OIDC_CALLBACK_PATH = '/_synapse/client/oidc/callback'
/** Synapse pages of an SSO sign-in after the identity provider answers. */
const SYNAPSE_SSO_PAGES = new Set([OIDC_CALLBACK_PATH, '/_synapse/client/pick_idp', '/_synapse/client/pick_username/account_details',
  '/_synapse/client/pick_username/check', '/_synapse/client/new_user_consent', '/_synapse/client/sso_register'])
/** Read-only media requests that Element's service worker sends with the access token. */
const WORKER_PATHS = ['/_matrix/client/v1/media/download/', '/_matrix/client/v1/media/thumbnail/',
  '/_matrix/media/v3/download/', '/_matrix/media/v3/thumbnail/']
const LOGOUT = /^\/_matrix\/client\/(?:v3|r0)\/logout(?:\/all)?$/u

/** Where a guest navigation comes from: a server redirect, or a document of the guest. */
export type MessagesNavigationSource = { readonly kind: 'redirect' } | { readonly kind: 'document'; readonly url: string }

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
 * @param deployment - Validated deployment.
 * @param value - URL of a guest document or request.
 * @returns Whether it is the Element application document.
 */
export function isMessagesChatDocument(deployment: MessagesDeployment, value: string): boolean {
  const url = parsed(value)
  return url !== undefined && url.origin === chatOrigin(deployment) && (url.pathname === '/' || url.pathname === '/index.html')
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
export function messagesNavigationAllowed(deployment: MessagesDeployment, target: string, source: MessagesNavigationSource): boolean {
  const url = parsed(target)
  if (url?.protocol !== 'https:') return false
  if (isMessagesChatDocument(deployment, target) || ssoPage(deployment, url)) return true
  if (!deployment.accountOrigins.includes(url.origin)) return false
  if (source.kind === 'redirect') return true
  const from = parsed(source.url)
  if (from === undefined) return false
  return deployment.accountOrigins.includes(from.origin)
    || (from.origin === deployment.homeserverUrl && url.pathname === deployment.authorizePath)
}

/**
 * Requests of the Messages partition: documents follow the navigation rules (a redirect may land on any of them);
 * subresources stay on the chat, homeserver and account origins.
 * @param deployment - Validated deployment.
 * @param value - Request URL.
 * @param mainFrame - Whether the request loads a main-frame document.
 * @returns Whether the request may be sent.
 */
export function messagesRequestAllowed(deployment: MessagesDeployment, value: string, mainFrame: boolean): boolean {
  const url = parsed(value)
  if (url === undefined) return false
  if (mainFrame) {
    return LEASE_DOCUMENT.test(value) || messagesNavigationAllowed(deployment, value, { kind: 'redirect' })
      || (url.protocol === 'blob:' && url.origin === chatOrigin(deployment))
  }
  if (url.protocol === 'https:' || url.protocol === 'blob:') {
    return url.origin === chatOrigin(deployment) || url.origin === deployment.homeserverUrl
      || deployment.accountOrigins.includes(url.origin)
  }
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
 * Check the Matrix callback returned for one authorization request.
 * @param deployment - Validated deployment; the callback is the homeserver's OIDC redirect endpoint.
 * @param value - URL returned by the consent service.
 * @param approve - Whether the request was approved; an approval carries `code`, a refusal `error=access_denied`.
 * @returns The callback URL, or undefined when it is not exactly the expected callback.
 */
export function messagesConsentCallback(deployment: MessagesDeployment, value: string, approve: boolean): string | undefined {
  if (value.length > 1024) return undefined
  const url = parsed(value)
  if (url?.protocol !== 'https:' || url.origin !== deployment.homeserverUrl || url.pathname !== OIDC_CALLBACK_PATH
    || url.hash !== '') return undefined
  const names = [...url.searchParams.keys()]
  const state = url.searchParams.get('state')
  if (names.length !== 2 || new Set(names).size !== 2 || state === null || !STATE.test(state)) return undefined
  if (approve) {
    const code = url.searchParams.get('code')
    return code !== null && CODE.test(code) ? url.href : undefined
  }
  return url.searchParams.get('error') === 'access_denied' ? url.href : undefined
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
