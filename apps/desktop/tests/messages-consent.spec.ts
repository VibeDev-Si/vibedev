/** One-time chat authorization: native confirmation, the plugin's answer, and the web authorization fallback. */
import type { WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import {
  MessagesConsent,
  parseMessagesConsentResult,
  type MessagesConsentHost,
  type MessagesConsentResult,
  type MessagesDialogOptions,
} from '../src/messages-consent.ts'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
})
const HANDLE = 'h'.repeat(43)
const CONSENT = `https://account.example.org/chat-consent?request=${HANDLE}`
const CALLBACK = `https://matrix.example.org/_synapse/client/oidc/callback?state=${'s'.repeat(24)}&code=${'c'.repeat(43)}`
const LOGIN = 'https://chat.example.org/#/login'

/** A dialog answer: a button index, or undefined when nobody answered (a mandatory update, no window). */
function fixture(options: { available?: boolean; result?: MessagesConsentResult; answers?: Array<number | undefined> } = {}) {
  const answers = [...options.answers ?? [0]]
  const host = {
    deployment,
    locale: () => resolveDesktopLocale('zh-CN'),
    available: vi.fn(async (): Promise<boolean | undefined> => options.available ?? true),
    resolve: vi.fn(async () => options.result ?? { status: 'redirect' as const, url: CALLBACK }),
    account: () => '测试用户 · user@example.org',
    ask: vi.fn(async (_options: MessagesDialogOptions): Promise<number | undefined> => answers.length > 0 ? answers.shift() : 1),
    shellMethods: (guest: WebContents) => guest,
  } satisfies MessagesConsentHost
  const loads: string[] = []
  const settled = Promise.withResolvers<string>()
  const guest = { loadURL: vi.fn(async (url: string) => { loads.push(url); settled.resolve(url) }) } as Partial<WebContents> as WebContents
  return { host, guest, loads, settled: settled.promise, consent: new MessagesConsent(host) }
}

describe('consent answers from the Host', () => {
  it('keeps contract answers and turns anything else into failed', () => {
    expect(parseMessagesConsentResult({ status: 'redirect', url: CALLBACK })).toEqual({ status: 'redirect', url: CALLBACK })
    for (const status of ['signed-out', 'mismatch', 'rejected', 'failed', 'unavailable'] as const) {
      expect(parseMessagesConsentResult({ status })).toEqual({ status })
    }
    for (const value of [null, 'redirect', {}, { status: 'ok' }, { status: 'redirect' }, { status: 'redirect', url: 42 },
      { status: 'redirect', url: `${CALLBACK}${'x'.repeat(1024)}` }]) {
      expect(parseMessagesConsentResult(value)).toEqual({ status: 'failed' })
    }
  })
})

describe('native authorization', () => {
  it('leaves other navigations to the navigation rules', () => {
    const f = fixture()
    expect(f.consent.intercept(f.guest, '8451', 'https://account.example.org/login', () => true)).toBe(false)
    expect(f.host.available).not.toHaveBeenCalled()
  })

  it('confirms with the account, Matrix id and chat site, then completes at the homeserver callback', async () => {
    const f = fixture()
    expect(f.consent.intercept(f.guest, '8451', CONSENT, () => true)).toBe(true)
    await f.settled
    expect(f.host.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: '允许「消息」使用当前 VibeDev 账号登录？', buttons: ['允许登录', '取消'], cancelId: 1,
      detail: expect.stringContaining('测试用户 · user@example.org') as string,
    }))
    const detail = f.host.ask.mock.calls[0]![0].detail
    expect(detail).toContain('@example_8451:example.org')
    expect(detail).toContain('chat.example.org')
    expect(f.host.resolve).toHaveBeenCalledExactlyOnceWith({ subject: '8451', handle: HANDLE, approve: true })
    expect(f.loads).toEqual([CALLBACK])
  })

  it('loads the web authorization page without asking when the account plugin offers no service, once per request', async () => {
    const f = fixture({ available: false })
    expect(f.consent.intercept(f.guest, '8451', CONSENT, () => true)).toBe(true)
    await f.settled
    expect(f.host.ask).not.toHaveBeenCalled()
    expect(f.host.resolve).not.toHaveBeenCalled()
    expect(f.loads).toEqual([CONSENT])
    expect(f.consent.intercept(f.guest, '8451', CONSENT, () => true)).toBe(false)
  })

  it('sends a refusal and returns to the Element sign-in page', async () => {
    const f = fixture({ answers: [1], result: { status: 'redirect', url: CALLBACK.replace(/code=.*/u, 'error=access_denied') } })
    f.consent.intercept(f.guest, '8451', CONSENT, () => true)
    await f.settled
    expect(f.host.resolve).toHaveBeenCalledExactlyOnceWith({ subject: '8451', handle: HANDLE, approve: false })
    expect(f.loads).toEqual([LOGIN])
  })

  it.each([
    ['rejected', { status: 'rejected' as const }, '这次登录请求已过期或被拒绝'],
    ['signed-out', { status: 'signed-out' as const }, '应用当前没有登录可授权'],
    ['mismatch', { status: 'mismatch' as const }, '账号发生了变化'],
    ['failed', { status: 'failed' as const }, 'VibeDev 暂时无法确认'],
    ['a callback that is not the homeserver', { status: 'redirect' as const, url: CALLBACK.replace('matrix.example.org', 'evil.example') }, 'VibeDev 暂时无法确认'],
  ])('offers web authorization after %s', async (_name, result, detail) => {
    const f = fixture({ result, answers: [0, 0] })
    f.consent.intercept(f.guest, '8451', CONSENT, () => true)
    await f.settled
    expect(f.host.ask).toHaveBeenCalledTimes(2)
    expect(f.host.ask.mock.calls[1]![0]).toEqual(expect.objectContaining({ buttons: ['改用网页授权', '取消'], cancelId: 1,
      detail: expect.stringContaining(detail) as string }))
    expect(f.loads).toEqual([CONSENT])
    expect(f.consent.intercept(f.guest, '8451', CONSENT, () => true)).toBe(false)
  })

  it('returns to the sign-in page when the person declines web authorization after a failure', async () => {
    const f = fixture({ result: { status: 'failed' }, answers: [0, 1] })
    f.consent.intercept(f.guest, '8451', CONSENT, () => true)
    await f.settled
    expect(f.loads).toEqual([LOGIN])
  })

  it('falls back to web authorization when the service disappears before it answers', async () => {
    const f = fixture({ result: { status: 'unavailable' } })
    f.consent.intercept(f.guest, '8451', CONSENT, () => true)
    await f.settled
    expect(f.loads).toEqual([CONSENT])
  })

  it('stops when the guest leaves its lease during the confirmation, and runs one authorization per guest', async () => {
    const f = fixture()
    let alive = true
    const live = vi.fn(() => alive)
    const answered = Promise.withResolvers<number | undefined>()
    f.host.ask.mockImplementationOnce(() => answered.promise)
    expect(f.consent.intercept(f.guest, '8451', CONSENT, live)).toBe(true)
    expect(f.consent.intercept(f.guest, '8451', CONSENT, live)).toBe(true)
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledTimes(1) })
    const before = live.mock.calls.length
    alive = false
    answered.resolve(0)
    // The authorization reads `live` once after the answer and stops right there when the lease is gone.
    await vi.waitFor(() => { expect(live).toHaveBeenCalledTimes(before + 1) })
    expect(f.host.available).toHaveBeenCalledOnce()
    expect(f.host.resolve).not.toHaveBeenCalled()
    expect(f.loads).toEqual([])
  })

  it('sends no answer for the person when nobody could answer the confirmation', async () => {
    const f = fixture({ answers: [undefined] })
    f.consent.intercept(f.guest, '8451', CONSENT, () => true)
    await f.settled
    expect(f.host.resolve).not.toHaveBeenCalled()
    expect(f.loads).toEqual([LOGIN])
  })

  it('asks a Host that did not answer once more before it uses web authorization', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const recovered = fixture()
      recovered.host.available.mockResolvedValueOnce(undefined)
      recovered.consent.intercept(recovered.guest, '8451', CONSENT, () => true)
      await recovered.settled
      expect(recovered.host.available).toHaveBeenCalledTimes(2)
      expect(recovered.loads).toEqual([CALLBACK])
      const silent = fixture()
      silent.host.available.mockResolvedValue(undefined)
      silent.consent.intercept(silent.guest, '8451', CONSENT, () => true)
      await silent.settled
      expect(silent.host.available).toHaveBeenCalledTimes(2)
      expect(silent.host.ask).not.toHaveBeenCalled()
      expect(silent.loads).toEqual([CONSENT])
      expect(warn).toHaveBeenCalledWith('desktop messages: the Host did not report the consent service; using web authorization')
    } finally { warn.mockRestore() }
  })
})
