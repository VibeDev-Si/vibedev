/** VibeDev: the Host answers chat authorization requests with the account plugin's service, or says it has none. */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHAT_CONSENT_SERVICE,
  chatConsentService,
  MessagesConsentControl,
  messagesConsentReply,
  readMessagesConsentRequest,
  resolveMessagesConsent,
} from '../src/messages-consent.ts'

const HANDLE = 'h'.repeat(43)
const STATE = 's'.repeat(24)
const CODE = 'c'.repeat(43)
const MATRIX = 'https://matrix.example.org'
const APPROVED = `${MATRIX}/_synapse/client/oidc/callback?state=${STATE}&code=${CODE}`
const REFUSED = `${MATRIX}/_synapse/client/oidc/callback?error=access_denied&state=${STATE}`
const REQUEST = { subject: '8451', handle: HANDLE, approve: true }

/** The callback cases the shell's tests decide too (`apps/desktop/tests/messages-policy.spec.ts`). */
const CALLBACK_CASES = (JSON.parse(readFileSync(new URL('../../desktop/tests/fixtures/messages-consent-callbacks.json', import.meta.url), 'utf8')) as {
  readonly cases: ReadonlyArray<{ readonly url: string; readonly approve: boolean; readonly valid: boolean }>
}).cases

afterEach(() => { vi.restoreAllMocks() })

describe('requests from the shell', () => {
  it('reads a valid request and answers an invalid one by its id', () => {
    expect(readMessagesConsentRequest({ type: 'messages-consent', requestId: 3, ...REQUEST })).toEqual({ requestId: 3, request: REQUEST })
    for (const fields of [{ subject: '0' }, { subject: 8451 }, { handle: 'short' }, { approve: 'yes' }, { subject: undefined }]) {
      expect(readMessagesConsentRequest({ type: 'messages-consent', requestId: 4, ...REQUEST, ...fields })).toEqual({ requestId: 4 })
    }
    for (const requestId of [undefined, '5', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(readMessagesConsentRequest({ type: 'messages-consent', requestId, ...REQUEST })).toBeUndefined()
    }
  })
})

describe('the consent service', () => {
  it('is looked up as vibedevDesktopChatConsent, never under the beta name', () => {
    expect(CHAT_CONSENT_SERVICE).toBe('vibedevDesktopChatConsent')
  })

  it('uses only a version 1 service with a resolve method', async () => {
    const resolve = vi.fn(async () => ({ status: 'rejected' }))
    const service = { version: 1, resolve }
    await expect(chatConsentService(service)?.resolve(REQUEST)).resolves.toEqual({ status: 'rejected' })
    expect(resolve).toHaveBeenCalledExactlyOnceWith(REQUEST)
    for (const value of [undefined, null, {}, { version: 2, resolve }, { version: 1, resolve: 'x' }]) expect(chatConsentService(value)).toBeUndefined()
  })

  it('keeps answers inside the service contract and fails the rest', () => {
    expect(messagesConsentReply({ status: 'redirect', url: APPROVED }, true)).toEqual({ status: 'redirect', url: APPROVED })
    expect(messagesConsentReply({ status: 'redirect', url: REFUSED }, false)).toEqual({ status: 'redirect', url: REFUSED })
    for (const status of ['signed-out', 'mismatch', 'rejected', 'failed']) expect(messagesConsentReply({ status }, true)).toEqual({ status })
    for (const value of [{ status: 'redirect' }, { status: 'redirect', url: 42 }, { status: 'unavailable' }, { status: 'ok' }, 'redirect', null]) {
      expect(messagesConsentReply(value, true)).toEqual({ status: 'failed' })
    }
  })

  const callbackRows = CALLBACK_CASES.map(entry => [entry.url, entry.approve, entry] as const)
  it.each(callbackRows)('decides the callback %j (approve %s) as the shell and the account plugin do', (_url, _approve, entry) => {
    // The Host does not know the deployment, so the shell checks the origin; every other rule is the same.
    const url = entry.url.replaceAll('{homeserver}', MATRIX).replaceAll('{homeserver-upper}', 'https://MATRIX.example.org')
      .replaceAll('{homeserver-user}', 'https://user@matrix.example.org').replaceAll('{homeserver-http}', 'http://matrix.example.org')
      .replaceAll('{state}', STATE).replaceAll('{code}', CODE).replaceAll('{long}', 'x'.repeat(1024))
    expect(messagesConsentReply({ status: 'redirect', url }, entry.approve)).toEqual(entry.valid ? { status: 'redirect', url } : { status: 'failed' })
  })

  it('answers unavailable without a service and failed when it throws, without logging the error message', async () => {
    await expect(resolveMessagesConsent(undefined, REQUEST)).resolves.toEqual({ status: 'unavailable' })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const service = { version: 1, resolve: vi.fn(async () => { throw new TypeError('token abc failed') }) }
    await expect(resolveMessagesConsent(service, REQUEST)).resolves.toEqual({ status: 'failed' })
    expect(logged).toHaveBeenCalledExactlyOnceWith('desktop messages: the consent service failed (TypeError)')
    await expect(resolveMessagesConsent({ version: 1, resolve: async () => ({ status: 'redirect', url: APPROVED }) }, REQUEST))
      .resolves.toEqual({ status: 'redirect', url: APPROVED })
  })
})

describe('the consent control of the Host process', () => {
  /** A control message as the Host's message listener passes it: any object with a `type`. */
  const message = (fields: Record<string, unknown> & { readonly type: unknown }): object & { readonly type: unknown } => fields

  function control(services: Record<string, unknown> = {}) {
    const sent: object[] = []
    const state = { stopping: false }
    const get = vi.fn((name: string): unknown => services[name])
    const host = {
      context: vi.fn(async () => ({ get })),
      stopping: () => state.stopping,
      send: vi.fn(async (message: object) => { sent.push(message) }),
    }
    return { control: new MessagesConsentControl(host), host, get, sent, state }
  }

  it('reports whether the service is registered under its key, and ignores one under the beta name', async () => {
    const resolve = vi.fn(async () => ({ status: 'mismatch' }))
    const registered = control({ vibedevDesktopChatConsent: { version: 1, resolve } })
    expect(registered.control.handle(message({ type: 'messages-consent-status', requestId: 7 }))).toBe(true)
    await registered.control.settle()
    expect(registered.sent).toEqual([{ type: 'messages-consent-status', requestId: 7, available: true }])
    const beta = control({ vibedevChatConsent: { version: 1, resolve } })
    beta.control.handle(message({ type: 'messages-consent-status', requestId: 8 }))
    beta.control.handle(message({ type: 'messages-consent', requestId: 9, ...REQUEST }))
    await beta.control.settle()
    expect(beta.sent).toEqual([{ type: 'messages-consent-status', requestId: 8, available: false },
      { type: 'messages-consent', requestId: 9, result: { status: 'unavailable' } }])
    expect(beta.get.mock.calls.map(([name]) => name)).toEqual(['vibedevDesktopChatConsent', 'vibedevDesktopChatConsent'])
    expect(resolve).not.toHaveBeenCalled()
  })

  it('routes a consent request to the service and answers it by its id', async () => {
    const resolve = vi.fn(async () => ({ status: 'redirect', url: APPROVED }))
    const f = control({ vibedevDesktopChatConsent: { version: 1, resolve } })
    f.control.handle(message({ type: 'messages-consent', requestId: 11, ...REQUEST }))
    f.control.handle(message({ type: 'messages-consent', requestId: 12, ...REQUEST, handle: 'short' }))
    f.control.handle(message({ type: 'messages-consent', requestId: '13', ...REQUEST }))
    f.control.handle(message({ type: 'messages-consent-status', requestId: 1.5 }))
    await f.control.settle()
    expect(resolve).toHaveBeenCalledExactlyOnceWith(REQUEST)
    // Each answer goes out when it is ready; the request id pairs it with its request.
    expect(f.sent).toHaveLength(2)
    expect(f.sent).toEqual(expect.arrayContaining([
      { type: 'messages-consent', requestId: 11, result: { status: 'redirect', url: APPROVED } },
      { type: 'messages-consent', requestId: 12, result: { status: 'failed' } },
    ]))
  })

  it('leaves other control messages to the Host', () => {
    const f = control()
    for (const type of ['shutdown', 'file-drag-resource', 'messages-other', undefined]) expect(f.control.handle(message({ type }))).toBe(false)
    expect(f.host.context).not.toHaveBeenCalled()
  })

  it('answers without the plugin while the Host stops, and fails when the Host did not boot', async () => {
    const resolve = vi.fn(async () => ({ status: 'mismatch' }))
    const stopping = control({ vibedevDesktopChatConsent: { version: 1, resolve } })
    stopping.state.stopping = true
    stopping.control.handle(message({ type: 'messages-consent-status', requestId: 1 }))
    stopping.control.handle(message({ type: 'messages-consent', requestId: 2, ...REQUEST }))
    await stopping.control.settle()
    expect(stopping.sent).toEqual([{ type: 'messages-consent-status', requestId: 1, available: false },
      { type: 'messages-consent', requestId: 2, result: { status: 'failed' } }])
    expect(stopping.host.context).not.toHaveBeenCalled()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = control()
    failed.host.context.mockRejectedValue(new Error('boot failed'))
    failed.control.handle(message({ type: 'messages-consent-status', requestId: 3 }))
    failed.control.handle(message({ type: 'messages-consent', requestId: 4, ...REQUEST }))
    await failed.control.settle()
    expect(failed.sent).toEqual([{ type: 'messages-consent-status', requestId: 3, available: false },
      { type: 'messages-consent', requestId: 4, result: { status: 'failed' } }])
    expect(logged).toHaveBeenCalledWith('desktop messages: answering a consent request failed', 'Error')
  })

  it('takes no part in the desktop-auth handoff and answers consent requests after it', async () => {
    const resolve = vi.fn(async () => ({ status: 'redirect', url: APPROVED }))
    const f = control({ vibedevDesktopChatConsent: { version: 1, resolve } })
    // Host authentication v5: the secret arrives on the same channel before the Host creates this control; one that came
    // later is not the control's to take.
    expect(f.control.handle(message({ type: 'desktop-auth', secret: 'A'.repeat(43) }))).toBe(false)
    expect(f.control.handle(message({ type: 'messages-consent', requestId: 31, ...REQUEST }))).toBe(true)
    await f.control.settle()
    expect(f.sent).toEqual([{ type: 'messages-consent', requestId: 31, result: { status: 'redirect', url: APPROVED } }])
  })

  it('settles when the authentication ends while an answer is in preparation and the channel is gone', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const answer = Promise.withResolvers<unknown>()
    const f = control({ vibedevDesktopChatConsent: { version: 1, resolve: () => answer.promise } })
    f.control.handle(message({ type: 'messages-consent', requestId: 41, ...REQUEST }))
    await vi.waitFor(() => { expect(f.get).toHaveBeenCalledOnce() })
    // The authentication ends: the Host stops, and its channel to the shell is gone.
    f.state.stopping = true
    const lost = new Error('channel closed')
    f.host.send.mockRejectedValue(lost)
    const settling = f.control.settle()
    answer.resolve({ status: 'rejected' })
    await expect(settling).resolves.toBeUndefined()
    expect(logged).toHaveBeenCalledWith('desktop messages: a consent reply was not sent', lost)
  })

  it('logs a reply the channel could not carry', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = control()
    const lost = new Error('channel closed')
    f.host.send.mockRejectedValueOnce(lost)
    f.control.handle(message({ type: 'messages-consent-status', requestId: 5 }))
    await f.control.settle()
    expect(logged).toHaveBeenCalledWith('desktop messages: a consent reply was not sent', lost)
  })

  it('settles only after every answer in preparation has been sent', async () => {
    const answer = Promise.withResolvers<unknown>()
    const f = control({ vibedevDesktopChatConsent: { version: 1, resolve: () => answer.promise } })
    f.control.handle(message({ type: 'messages-consent', requestId: 21, ...REQUEST }))
    let settled = false
    const settling = f.control.settle().then(() => { settled = true })
    await vi.waitFor(() => { expect(f.get).toHaveBeenCalledOnce() })
    expect(settled).toBe(false)
    expect(f.sent).toEqual([])
    answer.resolve({ status: 'rejected' })
    await settling
    expect(f.sent).toEqual([{ type: 'messages-consent', requestId: 21, result: { status: 'rejected' } }])
    // A settled control owns nothing more; settling again returns at once.
    await f.control.settle()
  })
})
