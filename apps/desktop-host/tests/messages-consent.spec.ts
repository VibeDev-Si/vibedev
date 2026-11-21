/** VibeDev: the Host answers chat authorization requests with the account plugin's service, or says it has none. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatConsentService, messagesConsentReply, readMessagesConsentRequest, resolveMessagesConsent } from '../src/messages-consent.ts'

const HANDLE = 'h'.repeat(43)
const STATE = 's'.repeat(24)
const APPROVED = `https://matrix.example.org/_synapse/client/oidc/callback?state=${STATE}&code=${'c'.repeat(43)}`
const REFUSED = `https://matrix.example.org/_synapse/client/oidc/callback?error=access_denied&state=${STATE}`
const REQUEST = { subject: '8451', handle: HANDLE, approve: true }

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
    for (const [value, approve] of [
      [{ status: 'redirect', url: APPROVED }, false], [{ status: 'redirect', url: REFUSED }, true],
      [{ status: 'redirect', url: `${APPROVED}&extra=1` }, true], [{ status: 'redirect', url: APPROVED.replace('https:', 'http:') }, true],
      [{ status: 'redirect', url: APPROVED.replace('/oidc/callback', '/elsewhere') }, true], [{ status: 'redirect', url: `${APPROVED}#x` }, true],
      [{ status: 'redirect', url: `${APPROVED}${'x'.repeat(1024)}` }, true], [{ status: 'redirect' }, true],
      [{ status: 'unavailable' }, true], [{ status: 'ok' }, true], ['redirect', true], [null, true],
    ] as const) {
      expect(messagesConsentReply(value, approve)).toEqual({ status: 'failed' })
    }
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
