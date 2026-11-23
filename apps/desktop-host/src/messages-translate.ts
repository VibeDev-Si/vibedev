/**
 * VibeDev: translate a selection from the Messages chat for the desktop shell with the application's `translator`
 * service, the one the VibeDev island uses (`resolve({ text, targetLanguage, provider })`, then `translate(spec)`). Only
 * the anonymous providers are used, Bing (the default) and Google: the paid providers bind a Session and record the
 * translation there, and a chat selection belongs to no Session. The service is looked up per request; a profile
 * without it answers `unavailable`, and any failure answers `failed` without stopping the Host.
 */

/** Service key of the translator (`@deepseek-ai/dsh-experimental-translator`). */
export const TRANSLATOR_SERVICE = 'translator'
/** Providers the shell may ask for. */
export const MESSAGES_TRANSLATE_PROVIDERS = ['bing', 'google'] as const
/** Target languages the shell may ask for. */
export const MESSAGES_TRANSLATE_LANGUAGES = ['zh', 'en'] as const
/** Longest text the shell sends, in UTF-16 code units; the translator's own default limit. */
export const MESSAGES_TRANSLATE_MAX_CHARS = 4000
/** Deadline of one translation in the Host; the shell waits a little longer. */
export const MESSAGES_TRANSLATE_TIMEOUT_MS = 20_000
/** The translator's default anonymous endpoints; chat text goes to no other (`@deepseek-ai/dsh-experimental-translator`). */
const DEFAULT_ENDPOINTS = { bing: 'https://edge.microsoft.com/translate/translatetext',
  google: 'https://translate.googleapis.com/translate_a/single' } as const
/** Longest translation sent back. */
const MAX_RESULT_CHARS = 20_000

/** What the shell asks. */
export interface MessagesTranslateRequest {
  readonly text: string
  readonly targetLanguage: (typeof MESSAGES_TRANSLATE_LANGUAGES)[number]
  readonly provider: (typeof MESSAGES_TRANSLATE_PROVIDERS)[number]
}

/** The answer sent back to the shell. */
export type MessagesTranslateReply =
  /** `translatedChars`: the UTF-16 length of the part translated, when the translator's limit cut the text. */
  | { readonly status: 'translated'; readonly text: string; readonly translatedChars?: number }
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed'; readonly reason: string }

interface TranslatorService {
  readonly maxTextChars?: unknown
  /** `endpoint(provider)`: where a provider's requests go (VibeDev fork of the translator). */
  readonly endpoint?: unknown
  resolve(request: { readonly text: string; readonly targetLanguage: string; readonly provider: string }): unknown
  translate(spec: unknown, signal?: AbortSignal): Promise<unknown>
}

function limit(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

/**
 * @param found - the translator.
 * @param provider - an anonymous provider.
 * @returns where the translator sends that provider's requests, or undefined when it does not say: its
 * `endpoint(provider)`, or for a translator without it, the endpoint field of the configuration it keeps on the instance.
 */
function endpointOf(found: TranslatorService, provider: MessagesTranslateRequest['provider']): string | undefined {
  try {
    const reported: unknown = typeof found.endpoint === 'function' ? Reflect.apply(found.endpoint, found, [provider])
      : Reflect.get(Reflect.get(found, 'config') ?? {}, `${provider}Endpoint`)
    return typeof reported === 'string' ? reported : undefined
  } catch (_error) {
    return undefined
  }
}

function translator(value: unknown): TranslatorService | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const service = value as Partial<Record<'resolve' | 'translate', unknown>>
  return typeof service.resolve === 'function' && typeof service.translate === 'function' ? value as TranslatorService : undefined
}

/**
 * @param message - a control message from the shell.
 * @returns its request id and request, `request` absent for malformed fields; undefined without a usable request id.
 */
export function readMessagesTranslateRequest(
  message: object,
): { readonly requestId: number; readonly request?: MessagesTranslateRequest } | undefined {
  const record = message as Readonly<Record<string, unknown>>
  const { requestId, text, targetLanguage, provider } = record
  if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId)) return undefined
  const valid = typeof text === 'string' && text.trim() !== '' && text.length <= MESSAGES_TRANSLATE_MAX_CHARS
    && MESSAGES_TRANSLATE_LANGUAGES.includes(targetLanguage as MessagesTranslateRequest['targetLanguage'])
    && MESSAGES_TRANSLATE_PROVIDERS.includes(provider as MessagesTranslateRequest['provider'])
  return valid ? { requestId, request: { text, targetLanguage, provider } as MessagesTranslateRequest } : { requestId }
}

/**
 * @param service - whatever the Host registers under {@link TRANSLATOR_SERVICE}.
 * @param request - a checked request.
 * @param signal - cancellation, such as the Host stopping.
 * @returns the translation, `unavailable` without a translator, or `failed` with the translator's reason.
 */
export async function messagesTranslate(
  service: unknown, request: MessagesTranslateRequest, signal?: AbortSignal,
): Promise<MessagesTranslateReply> {
  const found = translator(service)
  if (found === undefined) return { status: 'unavailable' }
  // A profile may point the translator at another endpoint; chat text goes only to the default HTTPS ones, and to none
  // when the translator does not say where it sends it.
  const endpoint = endpointOf(found, request.provider)
  if (endpoint === undefined) {
    return { status: 'failed', reason: `The translator does not say where it sends ${request.provider} requests, so chat translation does not use it.` }
  }
  if (endpoint !== DEFAULT_ENDPOINTS[request.provider]) {
    return { status: 'failed', reason: `The translator sends ${request.provider} requests to a custom endpoint, which chat translation does not use.` }
  }
  try {
    // The smaller of the shell's limit and the translator's own, cut without splitting a surrogate pair.
    const own = typeof found.maxTextChars === 'number' && Number.isSafeInteger(found.maxTextChars) && found.maxTextChars > 1
      ? found.maxTextChars : MESSAGES_TRANSLATE_MAX_CHARS
    const text = limit(request.text, Math.min(MESSAGES_TRANSLATE_MAX_CHARS, own))
    const spec = found.resolve({ text, targetLanguage: request.targetLanguage, provider: request.provider })
    const deadline = AbortSignal.timeout(MESSAGES_TRANSLATE_TIMEOUT_MS)
    const translated = await found.translate(spec, signal === undefined ? deadline : AbortSignal.any([signal, deadline]))
    if (typeof translated !== 'string' || translated.trim() === '') return { status: 'failed', reason: 'The translator returned no text.' }
    const cut = text.length < request.text.length ? { translatedChars: text.length } : {}
    return { status: 'translated', text: translated.slice(0, MAX_RESULT_CHARS), ...cut }
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message.slice(0, 300) : 'The translation failed.' }
  }
}

/** What the control needs from the Host process. */
export interface MessagesTranslateControlHost {
  /** @returns the booted application context; rejects when the Host failed to start. */
  context(): Promise<{ get(name: string): unknown }>
  /** @returns whether the Host is shutting down; it then answers without translating. */
  stopping(): boolean
  /** @param message - a control reply to the shell. @returns after it is sent; rejects when the channel is gone. */
  send(message: object): Promise<void>
}

/** The Host side of the shell's `messages-translate` control request; shutdown waits for the answers in preparation. */
export class MessagesTranslateControl {
  private readonly tasks = new Set<Promise<void>>()
  private readonly abort = new AbortController()
  /** Translations in progress by request id; the shell's `messages-translate-cancel` aborts one. */
  private readonly running = new Map<number, AbortController>()

  /** @param host - the Host process's context, state and reply channel. */
  constructor(private readonly host: MessagesTranslateControlHost) {}

  /**
   * Take a control message that belongs to this control; a message without a usable request id gets no answer.
   * @param message - a control message from the shell.
   * @returns whether the message was a translation request.
   */
  handle(message: object & { readonly type: unknown }): boolean {
    if (message.type === 'messages-translate-cancel') {
      if ('requestId' in message && typeof message.requestId === 'number') this.running.get(message.requestId)?.abort()
      return true
    }
    if (message.type !== 'messages-translate') return false
    const read = readMessagesTranslateRequest(message)
    if (read === undefined) return true
    const { requestId, request } = read
    const cancel = new AbortController()
    this.running.set(requestId, cancel)
    const task = (async () => {
      let result: MessagesTranslateReply = { status: 'failed', reason: 'The request was not valid.' }
      try {
        if (request !== undefined && !this.host.stopping()) {
          result = await messagesTranslate((await this.host.context()).get(TRANSLATOR_SERVICE), request,
            AbortSignal.any([this.abort.signal, cancel.signal]))
        }
      } catch (error) {
        console.error('desktop messages: translating a selection failed', error instanceof Error ? error.name : typeof error)
      }
      this.running.delete(requestId)
      await this.host.send({ type: 'messages-translate', requestId, result })
    })().catch((error: unknown) => { console.error('desktop messages: a translation reply was not sent', error) })
    this.tasks.add(task)
    void task.finally(() => { this.tasks.delete(task) })
    return true
  }

  /** Cancel the translations in progress and wait until every answer has been sent or has failed to send. */
  async settle(): Promise<void> {
    this.abort.abort()
    await Promise.allSettled([...this.tasks])
  }
}
