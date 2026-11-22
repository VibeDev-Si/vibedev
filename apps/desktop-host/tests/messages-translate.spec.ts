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
    const failing = { resolve: () => ({}), translate: async () => { throw new Error('Bing translation failed: HTTP 429') } }
    await expect(messagesTranslate(failing, REQUEST)).resolves.toEqual({ status: 'failed', reason: 'Bing translation failed: HTTP 429' })
    const empty = { resolve: () => ({}), translate: async () => '  ' }
    await expect(messagesTranslate(empty, REQUEST)).resolves.toEqual({ status: 'failed', reason: 'The translator returned no text.' })
    const throwing = { resolve: () => { throw new Error('text too long') }, translate: async () => 'x' }
    await expect(messagesTranslate(throwing, REQUEST)).resolves.toEqual({ status: 'failed', reason: 'text too long' })
  })
})

describe('control', () => {
  it('answers each request with the translator\'s result and settles before shutdown', async () => {
    const send = vi.fn(async (_message: object) => {})
    const translator = { resolve: (request: object) => request, translate: vi.fn(async () => '明天见') }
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
