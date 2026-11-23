/** The Host side of the shell's chat translations. */
import { describe, expect, it, vi } from 'vitest'
import {
  MESSAGES_TRANSLATE_MAX_CHARS,
  MessagesTranslateControl,
  messagesTranslate,
  readMessagesTranslateRequest,
  TRANSLATOR_SERVICE,
} from '../src/messages-translate.ts'

const REQUEST = { text: 'See you tomorrow', targetLanguage: 'zh', provider: 'bing' } as const
const BING = 'https://edge.microsoft.com/translate/translatetext'
const GOOGLE = 'https://translate.googleapis.com/translate_a/single'
/** What the workspace translator reports: its default endpoints. */
const DEFAULTS = { endpoint: (provider: string) => provider === 'google' ? GOOGLE : BING }

/** @param fields - fields of a control message. @returns the message as the Host receives it. */
function message(fields: Readonly<Record<string, unknown>>): object & { readonly type: unknown } {
  return { type: 'messages-translate', ...fields }
}

describe('requests', () => {
  it('reads the request id and checks every field', () => {
    expect(readMessagesTranslateRequest({ type: 'messages-translate', requestId: 4, ...REQUEST })).toEqual({ requestId: 4, request: REQUEST })
    expect(readMessagesTranslateRequest({ type: 'messages-translate', requestId: 1.5, ...REQUEST })).toBeUndefined()
    for (const bad of [{ text: ' ' }, { text: 'a'.repeat(MESSAGES_TRANSLATE_MAX_CHARS + 1) }, { targetLanguage: 'fr' },
      { provider: 'deepseek-account' }, { provider: 'deepseek-official' }]) {
      expect(readMessagesTranslateRequest({ type: 'messages-translate', requestId: 4, ...REQUEST, ...bad })).toEqual({ requestId: 4 })
    }
  })
})

describe('translations', () => {
  it('uses the translator\'s resolve and translate with the anonymous provider asked for', async () => {
    const translator = {
      ...DEFAULTS,
      resolve: vi.fn((request: object) => ({ ...request, sourceLanguage: 'auto' })),
      translate: vi.fn(async (_spec: unknown, _signal?: AbortSignal) => '明天见'),
    }
    await expect(messagesTranslate(translator, REQUEST)).resolves.toEqual({ status: 'translated', text: '明天见' })
    expect(translator.resolve).toHaveBeenCalledExactlyOnceWith({ text: 'See you tomorrow', targetLanguage: 'zh', provider: 'bing' })
    expect(translator.translate.mock.calls[0]![1]).toBeInstanceOf(AbortSignal)
  })

  it('answers unavailable without a translator and failed for its errors and empty answers', async () => {
    await expect(messagesTranslate(undefined, REQUEST)).resolves.toEqual({ status: 'unavailable' })
    await expect(messagesTranslate({ resolve: () => ({}) }, REQUEST)).resolves.toEqual({ status: 'unavailable' })
    const failing = { ...DEFAULTS, resolve: () => ({}), translate: async () => { throw new Error('Bing translation failed: HTTP 429') } }
    await expect(messagesTranslate(failing, REQUEST)).resolves.toEqual({ status: 'failed', reason: 'Bing translation failed: HTTP 429' })
    const empty = { ...DEFAULTS, resolve: () => ({}), translate: async () => '  ' }
    await expect(messagesTranslate(empty, REQUEST)).resolves.toEqual({ status: 'failed', reason: 'The translator returned no text.' })
    const throwing = { ...DEFAULTS, resolve: () => { throw new Error('text too long') }, translate: async () => 'x' }
    await expect(messagesTranslate(throwing, REQUEST)).resolves.toEqual({ status: 'failed', reason: 'text too long' })
  })
})

describe('limits and endpoints', () => {
  it('sends chat text only to the translator\'s default endpoints', async () => {
    const translate = vi.fn(async () => '明天见')
    const resolve = (request: object) => request
    const elsewhere = { status: 'failed', reason: 'The translator sends bing requests to a custom endpoint, which chat translation does not use.' }
    // As the translator reports it.
    const reported = { endpoint: (provider: string) => provider === 'google' ? GOOGLE : 'https://translate.example.org/bing', resolve, translate }
    await expect(messagesTranslate(reported, REQUEST)).resolves.toEqual(elsewhere)
    await expect(messagesTranslate(reported, { ...REQUEST, provider: 'google' })).resolves.toEqual({ status: 'translated', text: '明天见' })
    // A translator without endpoint() is read from the configuration it keeps.
    const configured = { config: { bingEndpoint: 'https://translate.example.org/bing', googleEndpoint: GOOGLE }, resolve, translate }
    await expect(messagesTranslate(configured, REQUEST)).resolves.toEqual(elsewhere)
    await expect(messagesTranslate(configured, { ...REQUEST, provider: 'google' })).resolves.toEqual({ status: 'translated', text: '明天见' })
    expect(translate).toHaveBeenCalledTimes(2)
  })

  // Review of #41 (#40 leftover): a translator that does not say where it sends text was used as if it sent it to the
  // default endpoints.
  it('translates nothing when the translator does not say where it sends text', async () => {
    const translate = vi.fn(async () => '明天见')
    const resolve = (request: object) => request
    const silent = { status: 'failed', reason: 'The translator does not say where it sends bing requests, so chat translation does not use it.' }
    for (const service of [
      { resolve, translate },
      { config: { bing: BING }, resolve, translate },
      { config: 'bing', resolve, translate },
      { config: { bingEndpoint: new URL(BING) }, resolve, translate },
      { endpoint: () => undefined, config: { bingEndpoint: BING }, resolve, translate },
      { endpoint: () => { throw new Error('no route') }, resolve, translate },
    ]) {
      await expect(messagesTranslate(service, REQUEST)).resolves.toEqual(silent)
    }
    expect(translate).not.toHaveBeenCalled()
  })

  // Audit #39 re-review (L8): the Host cut to the translator's limit without telling the panel.
  it('cuts the text to the translator\'s own limit without splitting a character, and says how much it translated', async () => {
    const resolve = vi.fn((request: { text: string }) => request)
    const service = { ...DEFAULTS, maxTextChars: 10, resolve, translate: vi.fn(async () => 'x') }
    await expect(messagesTranslate(service, { ...REQUEST, text: `${'a'.repeat(9)}😀 and more` }))
      .resolves.toEqual({ status: 'translated', text: 'x', translatedChars: 9 })
    expect(resolve.mock.calls[0]![0].text).toBe('a'.repeat(9))
    await expect(messagesTranslate(service, { ...REQUEST, text: 'short' })).resolves.toEqual({ status: 'translated', text: 'x' })
    // A translator limit above the shell's counts as the shell's.
    const roomy = { ...DEFAULTS, maxTextChars: 10_000, resolve, translate: vi.fn(async () => 'y') }
    await expect(messagesTranslate(roomy, { ...REQUEST, text: 'a'.repeat(MESSAGES_TRANSLATE_MAX_CHARS) }))
      .resolves.toEqual({ status: 'translated', text: 'y' })
  })
})

describe('control', () => {
  it('answers each request with the translator\'s result and settles before shutdown', async () => {
    const send = vi.fn(async (_message: object) => {})
    const translator = { ...DEFAULTS, resolve: (request: object) => request, translate: vi.fn(async () => '明天见') }
    const context = async () => ({ get: (name: string) => name === TRANSLATOR_SERVICE ? translator : undefined })
    const control = new MessagesTranslateControl({ context, stopping: () => false, send })
    expect(control.handle({ type: 'messages-consent' })).toBe(false)
    expect(control.handle(message({ requestId: 7, ...REQUEST }))).toBe(true)
    expect(control.handle(message({ requestId: 8, ...REQUEST, provider: 'deepseek-account' }))).toBe(true)
    expect(control.handle(message({ requestId: 'x' }))).toBe(true)
    await control.settle()
    const sent = send.mock.calls.map(([message]) => message as { requestId: number })
    expect(sent.toSorted((a, b) => a.requestId - b.requestId)).toEqual([
      { type: 'messages-translate', requestId: 7, result: { status: 'translated', text: '明天见' } },
      { type: 'messages-translate', requestId: 8, result: { status: 'failed', reason: 'The request was not valid.' } },
    ])
  })

  it('stops a translation the shell no longer waits for', async () => {
    const send = vi.fn(async (_message: object) => {})
    let signal: AbortSignal | undefined
    const translator = {
      ...DEFAULTS,
      resolve: (request: object) => request,
      translate: vi.fn(async (_spec: unknown, aborted: AbortSignal) => {
        signal = aborted
        return await new Promise<string>((_resolve, reject) => { aborted.addEventListener('abort', () => { reject(new Error('aborted')) }) })
      }),
    }
    const control = new MessagesTranslateControl({ context: async () => ({ get: () => translator }), stopping: () => false, send })
    control.handle(message({ requestId: 11, ...REQUEST }))
    await vi.waitFor(() => { expect(signal).toBeDefined() })
    const cancel = { type: 'messages-translate-cancel', requestId: 11 }
    expect(control.handle(cancel)).toBe(true)
    await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce() })
    expect(signal?.aborted).toBe(true)
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'messages-translate', requestId: 11, result: { status: 'failed', reason: 'aborted' } })
    // A cancel for a request that is not running is taken and changes nothing.
    const unknown = { type: 'messages-translate-cancel', requestId: 99 }
    expect(control.handle(unknown)).toBe(true)
    await control.settle()
  })

  it('takes no part in the desktop-auth handoff and translates after it', async () => {
    const send = vi.fn(async (_message: object) => {})
    const translator = { ...DEFAULTS, resolve: (request: object) => request, translate: vi.fn(async () => '明天见') }
    const control = new MessagesTranslateControl({ context: async () => ({ get: () => translator }), stopping: () => false, send })
    const handoff = { type: 'desktop-auth', secret: 'A'.repeat(43) }
    expect(control.handle(handoff)).toBe(false)
    control.handle(message({ requestId: 15, ...REQUEST }))
    await control.settle()
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'messages-translate', requestId: 15, result: { status: 'translated', text: '明天见' } })
  })

  it('settles when the authentication ends while a translation runs and the channel is gone', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const lost = new Error('channel closed')
    const send = vi.fn(async (_message: object) => { throw lost })
    const done = Promise.withResolvers<string>()
    const translator = { ...DEFAULTS, resolve: (request: object) => request, translate: vi.fn(async () => await done.promise) }
    const control = new MessagesTranslateControl({ context: async () => ({ get: () => translator }), stopping: () => false, send })
    control.handle(message({ requestId: 16, ...REQUEST }))
    await vi.waitFor(() => { expect(translator.translate).toHaveBeenCalledOnce() })
    const settling = control.settle()
    done.resolve('明天见')
    await expect(settling).resolves.toBeUndefined()
    expect(logged).toHaveBeenCalledWith('desktop messages: a translation reply was not sent', lost)
    logged.mockRestore()
  })

  it('answers without translating while the Host stops', async () => {
    const send = vi.fn(async (_message: object) => {})
    const context = vi.fn(async () => ({ get: () => undefined }))
    const control = new MessagesTranslateControl({ context, stopping: () => true, send })
    control.handle(message({ requestId: 9, ...REQUEST }))
    await control.settle()
    expect(context).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'messages-translate', requestId: 9, result: { status: 'failed', reason: 'The request was not valid.' } })
  })
})
