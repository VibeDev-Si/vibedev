/**
 * VibeDev: answer the desktop shell's chat authorization requests with the `vibedevChatConsent` service of the VibeDev
 * account plugin (`@vibedev-si/dsh-vibedev` 0.11.0 and later). The bundled plugin may predate the service, so the
 * service is looked up per request and every answer it gives is checked here: the shell receives `unavailable` when no
 * service is registered and `failed` for anything outside the service contract.
 */

/** Service key of the account plugin's chat consent service. */
export const CHAT_CONSENT_SERVICE = 'vibedevChatConsent'

/** What the shell asks; the same rules hold in the shell and in the plugin. */
export interface MessagesConsentRequest {
  readonly subject: string
  readonly handle: string
  readonly approve: boolean
}

/** The answer sent back to the shell. */
export type MessagesConsentReply =
  | { readonly status: 'redirect'; readonly url: string }
  | { readonly status: 'signed-out' | 'mismatch' | 'rejected' | 'failed' | 'unavailable' }

/** The consent service as the Host uses it: version 1 with a `resolve` method. */
export interface ChatConsentService {
  resolve(request: MessagesConsentRequest): Promise<unknown>
}

const SUBJECT = /^[1-9]\d{0,18}$/u
const HANDLE = /^[A-Za-z0-9_-]{43}$/u
const STATE = /^[A-Za-z0-9_-]{16,256}$/u
const CODE = /^[A-Za-z0-9_-]{43}$/u
/** Synapse's OIDC redirect endpoint; the shell also checks the origin against its deployment. */
const OIDC_CALLBACK_PATH = '/_synapse/client/oidc/callback'
const FAILURES = new Set(['signed-out', 'mismatch', 'rejected', 'failed'])

/**
 * Read a `messages-consent` control message.
 * @param message - control message from the shell.
 * @returns undefined when it carries no usable request id (no answer is possible); the request when its fields hold,
 * otherwise only the id, which is answered with `failed`.
 */
export function readMessagesConsentRequest(
  message: object,
): { readonly requestId: number; readonly request?: MessagesConsentRequest } | undefined {
  if (!('requestId' in message) || typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)) return undefined
  const { requestId } = message
  if (!('subject' in message) || typeof message.subject !== 'string' || !SUBJECT.test(message.subject)
    || !('handle' in message) || typeof message.handle !== 'string' || !HANDLE.test(message.handle)
    || !('approve' in message) || typeof message.approve !== 'boolean') return { requestId }
  return { requestId, request: { subject: message.subject, handle: message.handle, approve: message.approve } }
}

/**
 * @param value - the value registered under {@link CHAT_CONSENT_SERVICE}, if any.
 * @returns the service when it is version 1 with a `resolve` method.
 */
export function chatConsentService(value: unknown): ChatConsentService | undefined {
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1
    || !('resolve' in value) || typeof value.resolve !== 'function') return undefined
  const service = value as { resolve(request: MessagesConsentRequest): unknown }
  return { resolve: async request => await service.resolve(request) }
}

function callback(value: string, approve: boolean): boolean {
  if (value.length > 1024 || !URL.canParse(value)) return false
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '' || url.pathname !== OIDC_CALLBACK_PATH) return false
  const names = [...url.searchParams.keys()]
  const state = url.searchParams.get('state')
  if (names.length !== 2 || new Set(names).size !== 2 || state === null || !STATE.test(state)) return false
  if (!approve) return url.searchParams.get('error') === 'access_denied'
  const code = url.searchParams.get('code')
  return code !== null && CODE.test(code)
}

/**
 * Check the service's answer against the service contract.
 * @param value - what `resolve` returned.
 * @param approve - the person's answer; an approval redirects with `code`, a refusal with `error=access_denied`.
 * @returns the answer, or `failed` when it is outside the contract.
 */
export function messagesConsentReply(value: unknown, approve: boolean): MessagesConsentReply {
  if (typeof value !== 'object' || value === null || !('status' in value)) return { status: 'failed' }
  if (value.status === 'redirect') {
    return 'url' in value && typeof value.url === 'string' && callback(value.url, approve) ? { status: 'redirect', url: value.url } : { status: 'failed' }
  }
  return typeof value.status === 'string' && FAILURES.has(value.status)
    ? { status: value.status as 'signed-out' | 'mismatch' | 'rejected' | 'failed' } : { status: 'failed' }
}

/**
 * Answer one request.
 * @param service - the value registered under {@link CHAT_CONSENT_SERVICE}, or undefined.
 * @param request - a validated request.
 * @returns `unavailable` without a usable service, `failed` when it throws or answers outside its contract.
 */
export async function resolveMessagesConsent(service: unknown, request: MessagesConsentRequest): Promise<MessagesConsentReply> {
  const consent = chatConsentService(service)
  if (consent === undefined) return { status: 'unavailable' }
  let value: unknown
  try {
    value = await consent.resolve(request)
  } catch (error) {
    // Only the error class is logged: a plugin error message can carry the request or a credential.
    console.error(`desktop messages: the consent service failed (${error instanceof Error ? error.name : typeof error})`)
    return { status: 'failed' }
  }
  return messagesConsentReply(value, request.approve)
}
