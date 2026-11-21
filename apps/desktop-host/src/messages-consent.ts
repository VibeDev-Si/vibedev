/**
 * VibeDev: answer the desktop shell's chat authorization requests with the `vibedevDesktopChatConsent` service of the
 * VibeDev account plugin (`@vibedev-si/dsh-vibedev` 0.11.0 and later). The bundled plugin may predate the service, so
 * the service is looked up per request and every answer it gives is checked here: the shell receives `unavailable`
 * when no service is registered and `failed` for anything outside the service contract.
 */

/**
 * Service key of the account plugin's chat consent service. It replaced `vibedevChatConsent`, which the rc.2 beta's
 * Host looks up and whose answer that beta's main process cannot read; nothing registers or looks up the old key.
 */
export const CHAT_CONSENT_SERVICE = 'vibedevDesktopChatConsent'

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

// The consent fields of the cross-repository contract (section 3); the account plugin and the shell check the same.
const SUBJECT = /^[1-9]\d{0,18}$/u
const HANDLE = /^[A-Za-z0-9_-]{43}$/u
const STATE = /^[A-Za-z0-9_-]{16,256}$/u
const CODE = /^[A-Za-z0-9_-]{43}$/u
const MAX_CALLBACK_LENGTH = 1024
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

/**
 * The account plugin's callback rules (`readChatConsentCallback`) without the origin, which only the shell knows: at
 * most 1024 characters, in canonical form (`new URL(value).href === value`), https, without credentials or any `#`, on
 * Synapse's OIDC callback path, with exactly two raw query parameters compared as sent, never decoded.
 */
function callback(value: string, approve: boolean): boolean {
  if (value.length === 0 || value.length > MAX_CALLBACK_LENGTH || value.includes('#') || !URL.canParse(value)) return false
  const url = new URL(value)
  if (url.href !== value || url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.pathname !== OIDC_CALLBACK_PATH) return false
  const pairs = url.search.slice(1).split('&')
  if (pairs.length !== 2) return false
  const query = new Map<string, string>()
  for (const pair of pairs) {
    const separator = pair.indexOf('=')
    if (separator <= 0 || query.has(pair.slice(0, separator))) return false
    query.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
  if (!STATE.test(query.get('state') ?? '')) return false
  return approve ? CODE.test(query.get('code') ?? '') : query.get('error') === 'access_denied'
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

/** What the consent control needs from the Host process. */
export interface MessagesConsentControlHost {
  /** @returns the booted application context; rejects when the Host failed to start. */
  context(): Promise<{ get(name: string): unknown }>
  /** @returns whether the Host is shutting down; it then answers without asking the plugin. */
  stopping(): boolean
  /** @param message - a control reply to the shell. @returns after it is sent; rejects when the channel is gone. */
  send(message: object): Promise<void>
}

/**
 * The Host side of the shell's `messages-consent-status` and `messages-consent` control requests. It owns every
 * answer it is still preparing, so shutdown can wait for them.
 */
export class MessagesConsentControl {
  private readonly tasks = new Set<Promise<void>>()

  /** @param host - the Host process's context, state and reply channel. */
  constructor(private readonly host: MessagesConsentControlHost) {}

  /**
   * Take a control message that belongs to this control; a malformed request id gets no answer.
   * @param message - a control message from the shell.
   * @returns whether the message was a consent request.
   */
  handle(message: object & { readonly type: unknown }): boolean {
    if (message.type === 'messages-consent-status') {
      if (!('requestId' in message) || typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)) return true
      const requestId = message.requestId
      this.track(async () => {
        let available = false
        if (!this.host.stopping()) available = chatConsentService((await this.host.context()).get(CHAT_CONSENT_SERVICE)) !== undefined
        return { type: 'messages-consent-status', requestId, available }
      }, { type: 'messages-consent-status', requestId, available: false })
      return true
    }
    if (message.type !== 'messages-consent') return false
    const consent = readMessagesConsentRequest(message)
    if (consent === undefined) return true
    const { requestId, request } = consent
    this.track(async () => {
      let result: MessagesConsentReply = { status: 'failed' }
      if (request !== undefined && !this.host.stopping()) {
        result = await resolveMessagesConsent((await this.host.context()).get(CHAT_CONSENT_SERVICE), request)
      }
      return { type: 'messages-consent', requestId, result }
    }, { type: 'messages-consent', requestId, result: { status: 'failed' } })
    return true
  }

  /** @returns after every answer in preparation has been sent or has failed to send. */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.tasks])
  }

  private track(answer: () => Promise<object>, failure: object): void {
    const task = (async () => {
      let reply = failure
      try {
        reply = await answer()
      } catch (error) {
        console.error('desktop messages: answering a consent request failed', error instanceof Error ? error.name : typeof error)
      }
      await this.host.send(reply)
    })().catch((error: unknown) => { console.error('desktop messages: a consent reply was not sent', error) })
      .finally(() => { this.tasks.delete(task) })
    this.tasks.add(task)
  }
}
