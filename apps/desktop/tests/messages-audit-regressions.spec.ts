/**
 * Regressions of the pre-release audit of the next desktop's Messages changes (audit-next-desktop, 2026-11-23). Each case
 * is one of the auditor's reproductions, now asserting that the behavior is refused.
 */
import type { DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { Session, WebContents, WebFrameMain } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopGuestPolicy } from '../src/browser-guests.ts'
import { resolveDesktopLocale } from '../src/locale.ts'
import { wrapChatNotifications } from '../src/messages-attention.ts'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import { messagesEmbedExplanation, parseMessagesEmbedList } from '../src/messages-embeds.ts'
import { messagesLinkConcern } from '../src/messages-links.ts'
import type { MessagesDialogOptions } from '../src/messages-consent.ts'
import { configureMessagesSession, type MessagesPartitionSession, type MessagesSessionGuests } from '../src/messages-session.ts'
import { MessagesTranslationPanel, type MessagesTranslationView } from '../src/messages-translate.ts'
import { DesktopMessagesController, type DesktopMessagesHost, type DesktopMessagesIdentityRead } from '../src/messages.ts'

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
  integrationsOrigin: 'https://integrations.example.org',
})

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function guestFake(id: number) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  return {
    on: vi.fn((name: string, listener: (...args: unknown[]) => void): unknown => {
      listeners.set(name, [...listeners.get(name) ?? [], listener])
      return undefined
    }),
    once: vi.fn((): unknown => undefined),
    input: (event: string, type: string) => { for (const listener of listeners.get(event) ?? []) listener({}, { type }) },
    mainFrame: { url: 'https://chat.example.org/#/home' } as WebFrameMain,
    id, isDestroyed: () => false, getURL: vi.fn(() => 'https://chat.example.org/#/home'), getTitle: vi.fn(() => 'Element'), send: vi.fn(),
    getType: (): ReturnType<WebContents['getType']> => 'webview',
    executeJavaScript: vi.fn(async () => undefined), loadURL: vi.fn(async () => {}), sendInputEvent: vi.fn(),
    emit: vi.fn(() => false), close: vi.fn(), navigationHistory: {},
  }
}

async function controller(answers: Array<number | undefined> = []) {
  const leases = new Map<DesktopBrowserLeaseId, { owner: WebContents; policy: DesktopGuestPolicy; guest?: WebContents }>()
  const sessions = new Map<object, string>()
  const host = {
    deployment,
    guests: {
      reserve: vi.fn((owner: WebContents, _partition: string, policy: DesktopGuestPolicy) => {
        const lease = '00000000-0000-4000-8000-000000000001' as DesktopBrowserLeaseId
        leases.set(lease, { owner, policy })
        return lease
      }),
      release: vi.fn(async () => {}),
      attachedGuest: vi.fn((owner: WebContents, lease: DesktopBrowserLeaseId) =>
        leases.get(lease)?.owner === owner ? leases.get(lease)?.guest : undefined),
      holds: vi.fn((lease: DesktopBrowserLeaseId) => leases.has(lease)),
    },
    locale: () => resolveDesktopLocale('en'),
    ask: vi.fn(async (_options: MessagesDialogOptions): Promise<number | undefined> => answers.shift() ?? 1),
    readIdentity: vi.fn(async (): Promise<DesktopMessagesIdentityRead> =>
      ({ generation: 1, read: { identity: { kind: 'signed-in', subject: '8451' }, sequence: 1 } })),
    consentAvailable: vi.fn(async () => false),
    resolveConsent: vi.fn(async () => ({ status: 'failed' as const })),
    configure: vi.fn((_partition: string, _subject: string, _guests: MessagesSessionGuests) => {}),
    sameSession: vi.fn((contents: WebContents, partition: string) => sessions.get(contents) === partition),
    partitions: vi.fn(async () => []),
    clear: vi.fn(async () => {}),
    openExternal: vi.fn(async (_url: string) => {}),
    accountChanged: vi.fn(),
    focus: vi.fn(),
    unread: vi.fn(),
    selectionMenu: vi.fn(),
  } satisfies DesktopMessagesHost
  const owner = guestFake(100) as unknown as WebContents
  const messages = new DesktopMessagesController(host)
  const { lease, partition } = await messages.acquire(owner)
  const guest = guestFake(1)
  leases.get(lease)!.guest = guest as unknown as WebContents
  sessions.set(guest, partition)
  messages.adopt(guest as unknown as WebContents)
  const policy = host.guests.reserve.mock.calls[0]![2]
  return { host, messages, guest, target: guest as unknown as WebContents, policy, owner }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0) })

describe('embed list (L2)', () => {
  it('refuses trailing-dot aliases of the deployment\'s own origins', () => {
    for (const origin of ['https://chat.example.org.', 'https://account.example.org.', 'https://matrix.example.org.']) {
      expect(() => parseMessagesEmbedList(deployment, { version: 1, origins: [origin] }), origin).toThrow()
    }
  })
})

describe('explanation page (L3)', () => {
  it('shows the site text as it is, whatever "$" patterns it holds', async () => {
    const html = await messagesEmbedExplanation('https://widget.example/', {
      lang: 'en', title: 'T', detail: 'VibeDev does not show content from {site} $` $& inside the chat.', open: 'Open' }).text()
    expect(html).toContain('<span class="site">https://widget.example</span> $` $&amp; inside the chat.')
  })
})

describe('link concerns (L6)', () => {
  it('asks first for localhost and single-label intranet names', () => {
    for (const url of ['http://localhost/', 'http://localhost./', 'http://router.localhost/', 'http://intranet/']) {
      expect(messagesLinkConcern(new URL(url).href)?.kind, url).toBe('local')
    }
  })
})

describe('credentials to third parties (L4)', () => {
  function session(embeds: readonly string[]) {
    const partition = {
      webRequest: {
        onBeforeRequest: vi.fn<MessagesPartitionSession['webRequest']['onBeforeRequest']>(),
        onBeforeSendHeaders: vi.fn<MessagesPartitionSession['webRequest']['onBeforeSendHeaders']>(),
      },
      setPermissionRequestHandler: vi.fn<Session['setPermissionRequestHandler']>(),
      setPermissionCheckHandler: vi.fn<Session['setPermissionCheckHandler']>(),
      setDevicePermissionHandler: vi.fn<Session['setDevicePermissionHandler']>(),
      setDisplayMediaRequestHandler: vi.fn<Session['setDisplayMediaRequestHandler']>(),
      on: vi.fn<MessagesPartitionSession['on']>(),
      protocol: { handle: vi.fn<MessagesPartitionSession['protocol']['handle']>() },
      getUserAgent: vi.fn(() => 'Electron'),
      setUserAgent: vi.fn<Session['setUserAgent']>(),
      registerPreloadScript: vi.fn<Session['registerPreloadScript']>(() => 'preload'),
    } satisfies MessagesPartitionSession
    const guest = { id: 1, isDestroyed: () => false, getURL: () => 'https://chat.example.org/#/home' } as Partial<WebContents> as WebContents
    configureMessagesSession(partition, '8451', { approved: () => true, mismatch: vi.fn(), notificationShown: vi.fn() }, {
      deployment, platform: 'win32',
      whoami: vi.fn(async () => ({ kind: 'user' as const, userId: '@example_8451:example.org' })),
      ask: vi.fn(async () => 1), locale: () => resolveDesktopLocale('en'), sources: vi.fn(async () => []),
      systemAccess: vi.fn(async () => true), contentsOf: () => guest, contentsById: () => guest,
      embeds: () => new Set(embeds), guestPreload: 'preload.cjs',
    })
    const send = partition.webRequest.onBeforeSendHeaders.mock.calls[0]![0]
    return (url: string, requestHeaders: Record<string, string>) => new Promise<Electron.BeforeSendResponse>((resolve) => {
      send({ url, method: 'GET', requestHeaders, webContents: guest } as unknown as Electron.OnBeforeSendHeadersListenerDetails, resolve)
    })
  }

  it('never sends the Matrix access token to the integrations site or a trusted embed', async () => {
    const send = session(['https://player.example.com'])
    const token = 'Bearer syt_ZXhhbXBsZQ_secret_123'
    // The homeserver verifies the token first, as Element's first requests do.
    await send('https://matrix.example.org/_matrix/client/v3/sync', { Authorization: token })
    await expect(send('https://integrations.example.org/api', { Authorization: token })).resolves.toEqual({ cancel: true })
    await expect(send('https://player.example.com/collect', { Authorization: token })).resolves.toEqual({ cancel: true })
    // The integration manager's own token passes; account cookies never reach the integrations site.
    await expect(send('https://integrations.example.org/api', { Authorization: 'Bearer scalar-token' })).resolves.toEqual({})
    await expect(send('https://integrations.example.org/api', { Cookie: 'session=account', Accept: 'application/json' }))
      .resolves.toEqual({ requestHeaders: { Accept: 'application/json' } })
  })
})

describe('windows the chat asks for (M1, M3, L1)', () => {
  it('opens no page-chosen window without a question after a physical click', async () => {
    const f = await controller([1])
    f.guest.input('before-mouse-event', 'mouseDown')
    f.policy.open(f.target, 'https://evil.example/one')
    f.guest.input('before-mouse-event', 'mouseUp')
    f.policy.open(f.target, 'https://evil.example/two')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    await settle()
    expect(f.host.openExternal).not.toHaveBeenCalled()
  })

  it('opens no window without a question after a keystroke', async () => {
    const f = await controller([1])
    f.guest.input('before-input-event', 'keyDown')
    f.policy.open(f.target, 'https://phish.example/login')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    expect(f.host.openExternal).not.toHaveBeenCalled()
  })

  it('hands the system browser no sign-in token', async () => {
    const f = await controller([0])
    f.policy.open(f.target, 'https://im.example.net/?scalar_token=s3cr3t&access_token=t0k3n&room=1')
    await vi.waitFor(() => { expect(f.host.openExternal).toHaveBeenCalledExactlyOnceWith('https://im.example.net/?room=1') })
    expect(f.host.ask.mock.calls[0]![0].detail).not.toMatch(/s3cr3t|t0k3n/u)
  })

  it('stops asking after a cancel, so a page opening windows in a loop cannot keep the question up', async () => {
    const f = await controller([1, 1, 1])
    for (let round = 1; round <= 3; round++) {
      f.policy.open(f.target, `https://spam.example/${String(round)}`)
      await settle()
    }
    expect(f.host.ask).toHaveBeenCalledOnce()
    expect(f.host.openExternal).not.toHaveBeenCalled()
  })
})

describe('notification clicks (M2)', () => {
  it('ignores click events a page dispatches on its notifications', () => {
    class FakeNotification extends EventTarget { constructor(readonly title: string) { super() } }
    vi.stubGlobal('Notification', FakeNotification)
    const clicked = vi.fn()
    wrapChatNotifications(clicked)
    const Wrapped = globalThis.Notification as unknown as typeof FakeNotification
    for (let i = 0; i < 3; i++) new Wrapped('never shown').dispatchEvent(new Event('click'))
    expect(clicked).not.toHaveBeenCalled()
  })

  it('brings the window forward once per notification shown, not once per second indefinitely', async () => {
    vi.useFakeTimers({ now: 10_000 })
    const f = await controller()
    for (let second = 0; second < 5; second++) {
      f.messages.notificationClicked(f.target, f.guest.mainFrame)
      vi.advanceTimersByTime(1_000)
    }
    expect(f.host.focus).not.toHaveBeenCalled()
    f.host.configure.mock.calls[0]![2].notificationShown(f.target)
    for (let second = 0; second < 3; second++) {
      f.messages.notificationClicked(f.target, f.guest.mainFrame)
      vi.advanceTimersByTime(1_000)
    }
    expect(f.host.focus).toHaveBeenCalledOnce()
  })
})

describe('translation (L7)', () => {
  it('sends nothing to the Host while the panel cannot be shown', async () => {
    const translate = vi.fn(async () => ({ status: 'translated', text: 'x' }))
    const panel = new MessagesTranslationPanel({
      locale: () => resolveDesktopLocale('zh'),
      canShow: () => false,
      show: vi.fn(async (_view: MessagesTranslationView) => undefined),
      translate, copy: vi.fn(async () => {}),
    })
    await panel.open('private chat text')
    expect(translate).not.toHaveBeenCalled()
  })

  it('aborts the Host\'s translation when the panel closes while it works', async () => {
    let signal: AbortSignal | undefined
    const panel = new MessagesTranslationPanel({
      locale: () => resolveDesktopLocale('zh'),
      canShow: () => true,
      show: vi.fn(async (_view: MessagesTranslationView) => 0),
      translate: vi.fn(async (_request, aborted: AbortSignal) => { signal = aborted; return await new Promise(() => {}) }),
      copy: vi.fn(async () => {}),
    })
    await panel.open('private chat text')
    expect(signal?.aborted).toBe(true)
  })
})
