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
import { MESSAGES_EMBED_LIST_MAX_AGE_MS, MessagesEmbedList, messagesEmbedExplanation, parseMessagesEmbedList } from '../src/messages-embeds.ts'
import { messagesLinkConcern, messagesStripTokens } from '../src/messages-links.ts'
import { isMessagesCallDocument, isMessagesCallPage, isMessagesCallSfuRequest, messagesCallRequestAllowed } from '../src/messages-policy.ts'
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
    fire: (name: string, ...args: unknown[]) => { for (const listener of listeners.get(name) ?? []) listener(...args) },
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
    // An undefined answer is what ask() gives when another shell question replaced this one; it stays undefined.
    ask: vi.fn(async (_options: MessagesDialogOptions): Promise<number | undefined> => answers.length > 0 ? answers.shift() : 1),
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
    dialogOpen: vi.fn(() => false),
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

/** An account page's cookie for the parent domain, which must not reach the integrations site. */
const ACCOUNT_COOKIE = { name: 'session', value: 'account', domain: '.example.org', hostOnly: false } as Electron.Cookie

/**
 * @param embeds - trusted embed origins.
 * @param cookies - what the cookie store holds for a request, or how it answers.
 * @param guests - the opaque-download decisions, normally the controller's.
 */
function session(embeds: readonly string[], cookies: readonly Electron.Cookie[] | (() => Promise<Electron.Cookie[]>) = [ACCOUNT_COOKIE],
  guests: Pick<MessagesSessionGuests, 'download' | 'downloadDismissed'> = { download: (_contents, opaque) => !opaque, downloadDismissed: vi.fn() },
  settings = deployment) {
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
    cookies: { get: vi.fn(async (_filter: Electron.CookiesGetFilter): Promise<Electron.Cookie[]> =>
      typeof cookies === 'function' ? await cookies() : [...cookies]) },
  } satisfies MessagesPartitionSession
  const guest = { id: 1, isDestroyed: () => false, getURL: () => 'https://chat.example.org/#/home' } as Partial<WebContents> as WebContents
  // The session's guests offer no notification counter: a permission request counts nothing.
  configureMessagesSession(partition, '8451', { approved: () => true, mismatch: vi.fn(), ...guests }, {
    deployment: settings, platform: 'win32',
    whoami: vi.fn(async () => ({ kind: 'user' as const, userId: '@example_8451:example.org' })),
    ask: vi.fn(async () => 1), dialogOpen: () => false, locale: () => resolveDesktopLocale('en'), sources: vi.fn(async () => []), pickShareSource: vi.fn(async () => undefined),
    systemAccess: vi.fn(async () => true), contentsOf: () => guest, contentsById: () => guest,
    embeds: () => new Set(embeds), guestPreload: 'preload.cjs',
  })
  const beforeSend = partition.webRequest.onBeforeSendHeaders.mock.calls[0]![0]
  const send = (url: string, requestHeaders: Record<string, string>) => new Promise<Electron.BeforeSendResponse>((resolve) => {
    beforeSend({ url, method: 'GET', requestHeaders, webContents: guest } as unknown as Electron.OnBeforeSendHeadersListenerDetails, resolve)
  })
  const download = partition.on.mock.calls.find(([name]) => name === 'will-download')![1]
  return { send, permission: partition.setPermissionRequestHandler.mock.calls[0]![0]!, guest, download }
}

describe('credentials to third parties (L4)', () => {
  it('never sends the Matrix access token to the integrations site or a trusted embed', async () => {
    const { send } = session(['https://player.example.com'])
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
    f.messages.notificationShown(f.target, f.guest.mainFrame)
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

// Re-review of #39 (audit-next-desktop, 2026-11-23): the auditor's 12 reproductions of residual behavior, now refused. The
// Host-side case (L8, the Host cut the text without telling the panel) is in apps/desktop-host/tests/messages-translate.spec.ts.
describe('re-review: page loops to suspicious addresses (M3)', () => {
  it.each([
    ['an IP address', (n: number) => `https://203.0.113.${String(n)}/`],
    ['localhost', (n: number) => `http://localhost/${String(n)}`],
    ['a Punycode name', (n: number) => `https://xn--pple-43d.com/${String(n)}`],
    ['a non-default port', (n: number) => `https://e.example:8443/${String(n)}`],
    ['a long address', (n: number) => `https://e.example/${'a'.repeat(1100)}${String(n)}`],
  ])('stops asking after a cancel when a page opens windows to %s in a loop', async (_kind, url) => {
    const f = await controller([1, 1, 1])
    for (let round = 1; round <= 3; round++) {
      f.policy.open(f.target, url(round))
      await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
      await settle()
    }
    expect(f.host.ask).toHaveBeenCalledOnce()
    expect(f.host.openExternal).not.toHaveBeenCalled()
  })
})

describe('re-review: notification count (M2)', () => {
  it('counts notifications the Element document created, never permission requests', async () => {
    const { permission, guest } = session([])
    for (let request = 0; request < 3; request++) {
      const respond = vi.fn()
      permission(guest, 'notifications', respond, { isMainFrame: true, requestingUrl: 'https://chat.example.org/' })
      expect(respond).toHaveBeenCalledOnce()
    }
    const f = await controller()
    f.messages.notificationClicked(f.target, f.guest.mainFrame)
    expect(f.host.focus).not.toHaveBeenCalled()
    f.messages.notificationShown(f.target, f.guest.mainFrame)
    f.messages.notificationClicked(f.target, f.guest.mainFrame)
    expect(f.host.focus).toHaveBeenCalledOnce()
  })
})

describe('re-review: sign-in tokens (L1)', () => {
  it('leaves an address without a token exactly as it is, and keeps the separators of one with a token', () => {
    expect(messagesStripTokens('https://e.example/search?q=a;b')).toBe('https://e.example/search?q=a;b')
    expect(messagesStripTokens('https://e.example/#k=a;b')).toBe('https://e.example/#k=a;b')
    expect(messagesStripTokens('https://e.example/?a=1;access_token=x;b=2&c=3')).toBe('https://e.example/?a=1;b=2&c=3')
  })
})

describe('re-review: the integrations site\'s own cookies (L4)', () => {
  it('keeps the cookies the integrations site set for itself', async () => {
    const { send } = session([], [{ name: 'im_session', value: 'own-cookie', domain: 'integrations.example.org', hostOnly: true } as Electron.Cookie])
    await expect(send('https://integrations.example.org/api/session', { Cookie: 'im_session=own-cookie' }))
      .resolves.toEqual({ requestHeaders: { Cookie: 'im_session=own-cookie' } })
  })
})

describe('re-review: a cached list dated in the future (L5)', () => {
  it('still expires seven days after now', async () => {
    let now = 1_000_000_000
    const host = {
      deployment,
      fetch: vi.fn(async (): Promise<Response> => { throw new Error('offline') }),
      readCache: vi.fn(async () => JSON.stringify({ chatUrl: 'https://chat.example.org/', fetchedAt: now + 10 * 365 * 24 * 3600 * 1000,
        list: { version: 1, origins: ['https://player.example.com'] } })),
      writeCache: vi.fn(async (_text: string) => {}),
    }
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const list = new MessagesEmbedList(host, () => now)
    await list.start()
    list.stop()
    now += 30 * MESSAGES_EMBED_LIST_MAX_AGE_MS
    expect(list.origins().size).toBe(0)
  })
})

describe('re-review: "$" in a blocked host name (L3)', () => {
  it('renders the host name as it is', async () => {
    const html = await messagesEmbedExplanation('https://a$`b.example/', { lang: 'en', title: 'T', detail: 'from {site} inside', open: 'Open' }).text()
    expect(html).toContain('<span class="site">https://a$`b.example</span>')
  })
})

describe('re-review: client certificates (L10)', () => {
  it('declines a client-certificate request', async () => {
    const f = await controller()
    const event = { preventDefault: vi.fn() }
    const callback = vi.fn()
    f.guest.fire('select-client-certificate', event, 'https://player.example.com', [{}], callback)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(callback).toHaveBeenCalledExactlyOnceWith()
  })
})

// Third review of #39: the auditor's 5 reproductions, now refused.
describe('third review: replaced questions (M3)', () => {
  it('takes a question another shell question replaced as a cancel, so a looping page asks once', async () => {
    const f = await controller([undefined, undefined, undefined])
    for (let round = 1; round <= 3; round++) {
      f.policy.open(f.target, `https://spam.example/${String(round)}`)
      await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
      await settle()
    }
    expect(f.host.ask).toHaveBeenCalledOnce()
  })
})

describe('third review: what ends a quiet period (M3)', () => {
  it('ends it only on a click in the Element document, and not at all after three cancels in a row', async () => {
    const f = await controller([1, 1, 1, 1])
    f.policy.open(f.target, 'https://spam.example/1')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    await settle()
    // A mouse press the guest reports for any frame, an embed's included, ends nothing.
    f.guest.input('before-mouse-event', 'mouseDown')
    f.policy.open(f.target, 'https://spam.example/2')
    await settle()
    expect(f.host.ask).toHaveBeenCalledOnce()
    // Clicks in the Element document end it, twice more.
    for (const round of [2, 3]) {
      f.messages.documentClicked(f.target, f.guest.mainFrame)
      f.policy.open(f.target, `https://spam.example/after-click-${String(round)}`)
      await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledTimes(round) })
      await settle()
    }
    // The third cancel in a row: now only time ends it.
    f.messages.documentClicked(f.target, f.guest.mainFrame)
    f.policy.open(f.target, 'https://spam.example/after-third-cancel')
    await settle()
    expect(f.host.ask).toHaveBeenCalledTimes(3)
  })
})

describe('third review: opaque blob downloads (medium)', () => {
  it('lets one start per click in the Element document, one save dialog at a time, none after a dismissed dialog', async () => {
    const f = await controller()
    const guests = f.host.configure.mock.calls[0]![2]
    const { download, guest } = session([], [], guests)
    const items: Array<{ done: (state: string) => void }> = []
    const attempt = (n: number): boolean => {
      const event = { preventDefault: vi.fn() }
      const listeners = new Map<string, (...args: unknown[]) => void>()
      const item = { getURL: () => `blob:null/0000000${String(n)}-0000-4000-8000-000000000000`, getFilename: () => `VibeDev-update-${String(n)}.exe`,
        setSaveDialogOptions: vi.fn(), getSavePath: () => '', on: vi.fn((name: string, l: (...args: unknown[]) => void) => { listeners.set(name, l) }),
        once: vi.fn((name: string, l: (...args: unknown[]) => void) => { listeners.set(name, l) }), off: vi.fn() }
      download(event as unknown as Electron.Event, item as unknown as Electron.DownloadItem, guest)
      const allowed = event.preventDefault.mock.calls.length === 0
      if (allowed) items.push({ done: (state) => { listeners.get('done')?.({}, state) } })
      return allowed
    }
    // No click: none of ten starts, whatever their names.
    expect(Array.from({ length: 10 }, (_, n) => attempt(n)).filter(Boolean)).toHaveLength(0)
    // One click in the Element document: one starts; its save dialog is open, so the rest are dropped.
    f.messages.documentClicked(f.target, f.guest.mainFrame)
    expect(Array.from({ length: 10 }, (_, n) => attempt(n)).filter(Boolean)).toHaveLength(1)
    // The person cancels that dialog: none starts during the quiet period. A click in the Element document ends it (it was
    // the first cancel) and lets exactly one start again.
    items[0]!.done('cancelled')
    expect(attempt(20)).toBe(false)
    f.messages.documentClicked(f.target, f.guest.mainFrame)
    expect(attempt(21)).toBe(true)
    expect(attempt(22)).toBe(false)
  })
})

describe('third review: cookies of the integrations site (L4)', () => {
  it('removes a parent-domain cookie by name, even when its value changed after the header was made', async () => {
    const { send } = session([], async () => [{ name: 'session', value: 'NEW', domain: '.example.org', hostOnly: false } as Electron.Cookie])
    await expect(send('https://integrations.example.org/api', { Cookie: 'session=OLD; im=1' })).resolves.toEqual({ requestHeaders: { Cookie: 'im=1' } })
  })

  it('does not hold the request when the cookie store does not answer, and sends no cookie', async () => {
    const { send } = session([], async () => await new Promise<Electron.Cookie[]>(() => {}))
    const settled = vi.fn()
    void send('https://integrations.example.org/api', { Cookie: 'im=1' }).then(settled)
    await new Promise((resolve) => { setTimeout(resolve, 1_700) })
    expect(settled).toHaveBeenCalledExactlyOnceWith({ requestHeaders: {} })
  })
})

// Fourth review of #39: the count of cancels in a row, dismissed downloads of any kind.
describe('fourth review: cancels in a row', () => {
  it('keeps the count after a quiet period at its limit, so clicks still cannot end the next one', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    const f = await controller([1, 1, 1, 1, 1, 1, 1])
    const cancel = async (round: number): Promise<void> => {
      f.policy.open(f.target, `https://spam.example/${String(round)}`)
      await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledTimes(round) })
    }
    // Six cancels, each after the previous quiet period ran out: 1, 2, 4, 8, 15, 15 minutes.
    for (let round = 1; round <= 6; round++) {
      await cancel(round)
      vi.advanceTimersByTime(15 * 60_000)
    }
    // The seventh window right after another click: still dropped, the count held across the longest period.
    await cancel(7)
    f.messages.documentClicked(f.target, f.guest.mainFrame)
    f.policy.open(f.target, 'https://spam.example/after-click')
    await Promise.resolve()
    expect(f.host.ask).toHaveBeenCalledTimes(7)
    vi.useRealTimers()
  })
})

describe('fourth review: dismissed downloads of any kind', () => {
  it('drops the next download of the chat itself after its save dialog was cancelled, until a click', async () => {
    const f = await controller()
    const guests = f.host.configure.mock.calls[0]![2]
    const { download, guest } = session([], [], guests)
    const attempt = (url: string): { allowed: boolean; done: (state: string) => void } => {
      const event = { preventDefault: vi.fn() }
      const listeners = new Map<string, (...args: unknown[]) => void>()
      const item = { getURL: () => url, getFilename: () => 'export.zip', setSaveDialogOptions: vi.fn(), getSavePath: () => '',
        on: vi.fn((name: string, l: (...args: unknown[]) => void) => { listeners.set(name, l) }),
        once: vi.fn((name: string, l: (...args: unknown[]) => void) => { listeners.set(name, l) }), off: vi.fn() }
      download(event as unknown as Electron.Event, item as unknown as Electron.DownloadItem, guest)
      return { allowed: event.preventDefault.mock.calls.length === 0, done: (state) => { listeners.get('done')?.({}, state) } }
    }
    const first = attempt('https://chat.example.org/export.zip')
    expect(first.allowed).toBe(true)
    first.done('cancelled')
    expect(attempt('https://chat.example.org/export-again.zip').allowed).toBe(false)
    f.messages.documentClicked(f.target, f.guest.mainFrame)
    expect(attempt('https://chat.example.org/export-after-click.zip').allowed).toBe(true)
  })
})

describe('fourth review: attachment downloads after slow fetches', () => {
  it('lets one opaque download start within 30 seconds of a click anywhere in the guest, and none after', async () => {
    vi.useFakeTimers({ now: 5_000_000 })
    const f = await controller()
    const guests = f.host.configure.mock.calls[0]![2]
    const { download, guest } = session([], [], guests)
    const attempt = (n: number): boolean => {
      const event = { preventDefault: vi.fn() }
      const item = { getURL: () => `blob:null/0000000${String(n)}-0000-4000-8000-000000000000`, getFilename: () => 'big.bin', setSaveDialogOptions: vi.fn(),
        getSavePath: () => 'C:/Downloads/big.bin', on: vi.fn(), once: vi.fn((_name: string, l: (...args: unknown[]) => void) => { l({}, 'completed') }), off: vi.fn() }
      download(event as unknown as Electron.Event, item as unknown as Electron.DownloadItem, guest)
      return event.preventDefault.mock.calls.length === 0
    }
    // Element fetches and decrypts a large attachment first: the download comes 22 seconds after the click.
    f.guest.input('before-mouse-event', 'mouseUp')
    vi.advanceTimersByTime(22_000)
    expect(attempt(1)).toBe(true)
    expect(attempt(2)).toBe(false)
    // A mouse press alone is no click; a click older than 30 seconds lets nothing start.
    f.guest.input('before-mouse-event', 'mouseDown')
    expect(attempt(3)).toBe(false)
    f.guest.input('before-mouse-event', 'mouseUp')
    vi.advanceTimersByTime(30_001)
    expect(attempt(4)).toBe(false)
    vi.useRealTimers()
  })

  it('does not end a quiet period on a mouse-up the guest reports for any frame', async () => {
    const f = await controller([1])
    f.policy.open(f.target, 'https://spam.example/1')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    await settle()
    f.guest.input('before-mouse-event', 'mouseUp')
    f.policy.open(f.target, 'https://spam.example/2')
    await settle()
    expect(f.host.ask).toHaveBeenCalledOnce()
  })
})

// Review of #41: the auditor's 4 reproductions, now refused. The call page's frame structure (nested in an embed,
// rewritten by the history API) is covered in messages-session.spec.ts, with frames as Electron reports them.
describe('#41 review: encoded paths', () => {
  const calls = parseMessagesDeployment({ ...deployment, rtc: { jwtServiceUrl: 'https://matrix.example.org/livekit/jwt',
    sfuUrl: 'wss://matrix.example.org/livekit/sfu' } })
  const PAGE = 'https://chat.example.org/widgets/element-call/#?roomId=!r:example.org'

  it('takes no encoded traversal below the call path for the call page', () => {
    expect(isMessagesCallPage(calls, 'https://chat.example.org/widgets/element-call/..%2F..%2Fusercontent/')).toBe(false)
    expect(isMessagesCallDocument(calls, 'https://chat.example.org/widgets/element-call/..%2F..%2Fusercontent/')).toBe(false)
  })

  it('lets the call page open no WebSocket whose encoded path leaves the SFU path', () => {
    expect(messagesCallRequestAllowed(calls, 'wss://matrix.example.org/livekit/sfu/..%2F..%2F_synapse/admin/x', PAGE)).toBe(false)
  })

  it('exempts no Matrix query token on an encoded path below the SFU path from the query-token rule', async () => {
    expect(isMessagesCallSfuRequest(calls, 'https://matrix.example.org/livekit/sfu/..%2F..%2F_matrix/client/v3/sync?access_token=syt_x', PAGE)).toBe(false)
    const { send } = session([], [], { download: () => false, downloadDismissed: vi.fn() }, calls)
    await expect(send('https://matrix.example.org/livekit/sfu/..%2F..%2F_matrix/client/v3/sync?access_token=syt_x', {})).resolves.toEqual({ cancel: true })
  })
})

describe('#41 review: rtc validation', () => {
  it('refuses LiveKit services anywhere but on the homeserver', () => {
    const base = { ...deployment }
    expect(() => parseMessagesDeployment({ ...base, rtc: { jwtServiceUrl: 'https://matrix.example.org/livekit/jwt', sfuUrl: 'wss://account.example.org/sfu' } }))
      .toThrow(/rtc\.sfuUrl must be on the homeserver's host/u)
    expect(() => parseMessagesDeployment({ ...base, rtc: { jwtServiceUrl: 'https://integrations.example.org/jwt', sfuUrl: 'wss://integrations.example.org/sfu' } }))
      .toThrow(/rtc\.jwtServiceUrl must be on the homeserver origin/u)
  })
})

/** A frame's navigation to `url`, as Electron reports it to the request filter. */
const subFrameRequest = (url: string, frame: WebFrameMain): Electron.OnBeforeRequestListenerDetails =>
  ({ id: 1, url, method: 'GET', resourceType: 'subFrame', frame, referrer: '', timestamp: 0, uploadData: [] })

// Second review of #41: a camera question nobody answered counted as the person's refusal in that call page.
describe('#41 review: unanswered device questions', () => {
  it('asks again for the camera after a question nobody answered (another shell dialog, a mandatory update)', async () => {
    // Since the review of #42 the same request asks again; the answer then decides it.
    const calls = parseMessagesDeployment({ ...deployment, rtc: { jwtServiceUrl: 'https://matrix.example.org/livekit/jwt',
      sfuUrl: 'wss://matrix.example.org/livekit/sfu' } })
    const CALL = 'https://chat.example.org/widgets/element-call/#?roomId=!r:example.org'
    const partition = {
      webRequest: { onBeforeRequest: vi.fn<MessagesPartitionSession['webRequest']['onBeforeRequest']>(), onBeforeSendHeaders: vi.fn() },
      setPermissionRequestHandler: vi.fn<Session['setPermissionRequestHandler']>(),
      setPermissionCheckHandler: vi.fn<Session['setPermissionCheckHandler']>(),
      setDevicePermissionHandler: vi.fn<Session['setDevicePermissionHandler']>(),
      setDisplayMediaRequestHandler: vi.fn<Session['setDisplayMediaRequestHandler']>(),
      on: vi.fn<MessagesPartitionSession['on']>(),
      protocol: { handle: vi.fn<MessagesPartitionSession['protocol']['handle']>() },
      getUserAgent: vi.fn(() => 'Electron'), setUserAgent: vi.fn<Session['setUserAgent']>(),
      registerPreloadScript: vi.fn<Session['registerPreloadScript']>(() => 'p'),
      cookies: { get: vi.fn(async () => []) },
    } satisfies MessagesPartitionSession
    const main = { detached: false, parent: null, url: 'https://chat.example.org/#/home', origin: 'https://chat.example.org',
      frameTreeNodeId: 1, frames: [] as WebFrameMain[] } as Partial<WebFrameMain> as WebFrameMain
    const call = { detached: false, parent: main, url: CALL, origin: 'https://chat.example.org', frameTreeNodeId: 2,
      frames: [] as WebFrameMain[] } as Partial<WebFrameMain> as WebFrameMain
    Object.defineProperty(main, 'framesInSubtree', { get: () => [main, ...main.frames] })
    Object.defineProperty(call, 'framesInSubtree', { get: () => [call] })
    const guest = { id: 7, isDestroyed: () => false, getURL: () => main.url, mainFrame: main } as Partial<WebContents> as WebContents
    const queue: Array<number | undefined> = [undefined, 0]
    const ask = vi.fn(async () => queue.length > 0 ? queue.shift() : 1)
    configureMessagesSession(partition, '8451', { approved: () => true, mismatch: vi.fn(), download: () => false, downloadDismissed: vi.fn() }, {
      deployment: calls, platform: 'win32', whoami: vi.fn(async () => ({ kind: 'unavailable' as const })), ask, dialogOpen: () => false,
      locale: () => resolveDesktopLocale('en'), sources: vi.fn(async () => []), pickShareSource: vi.fn(async () => undefined), systemAccess: vi.fn(async () => true),
      contentsOf: () => guest, contentsById: () => guest, embeds: () => new Set(), guestPreload: 'p.cjs',
    })
    main.frames.push(call)
    partition.webRequest.onBeforeRequest.mock.calls[0]![0](subFrameRequest(CALL, call), () => {})
    const request = partition.setPermissionRequestHandler.mock.calls[0]![0]!
    const camera = () => new Promise<boolean>((resolve) => {
      request(guest, 'media', resolve, { isMainFrame: false, requestingUrl: CALL, securityOrigin: 'https://chat.example.org', mediaTypes: ['video'] } as never)
    })
    await expect(camera()).resolves.toBe(true)
    expect(ask).toHaveBeenCalledTimes(2)
    await expect(camera()).resolves.toBe(true)
    expect(ask).toHaveBeenCalledTimes(2)
  })
})

// Review of #42: a device question replaced another of the same guest, so Element Call's microphone request and its
// microphone and camera request both failed although the person allowed the camera.
describe('#42 review: device questions of one guest', () => {
  /** A guest with its Element Call page, and the shell's dialog as main.ts shows it: a new question replaces the open one. */
  function setup() {
    const calls = parseMessagesDeployment({ ...deployment, rtc: { jwtServiceUrl: 'https://matrix.example.org/livekit/jwt',
      sfuUrl: 'wss://matrix.example.org/livekit/sfu' } })
    const CALL = 'https://chat.example.org/widgets/element-call/#?roomId=!r:example.org'
    const partition = {
      webRequest: { onBeforeRequest: vi.fn<MessagesPartitionSession['webRequest']['onBeforeRequest']>(), onBeforeSendHeaders: vi.fn() },
      setPermissionRequestHandler: vi.fn<Session['setPermissionRequestHandler']>(),
      setPermissionCheckHandler: vi.fn<Session['setPermissionCheckHandler']>(),
      setDevicePermissionHandler: vi.fn<Session['setDevicePermissionHandler']>(),
      setDisplayMediaRequestHandler: vi.fn<Session['setDisplayMediaRequestHandler']>(),
      on: vi.fn<MessagesPartitionSession['on']>(),
      protocol: { handle: vi.fn<MessagesPartitionSession['protocol']['handle']>() },
      getUserAgent: vi.fn(() => 'Electron'), setUserAgent: vi.fn<Session['setUserAgent']>(),
      registerPreloadScript: vi.fn<Session['registerPreloadScript']>(() => 'p'),
      cookies: { get: vi.fn(async () => []) },
    } satisfies MessagesPartitionSession
    const main = { detached: false, parent: null, url: 'https://chat.example.org/#/home', origin: 'https://chat.example.org',
      frameTreeNodeId: 1, frames: [] as WebFrameMain[] } as Partial<WebFrameMain> as WebFrameMain
    const call = { detached: false, parent: main, url: CALL, origin: 'https://chat.example.org', frameTreeNodeId: 2,
      frames: [] as WebFrameMain[] } as Partial<WebFrameMain> as WebFrameMain
    Object.defineProperty(main, 'framesInSubtree', { get: () => [main, ...main.frames] })
    Object.defineProperty(call, 'framesInSubtree', { get: () => [call] })
    const guest = { id: 7, isDestroyed: () => false, getURL: () => main.url, mainFrame: main } as Partial<WebContents> as WebContents
    let open: { readonly resolve: (value: number | undefined) => void } | undefined
    const asked: string[] = []
    const ask = vi.fn(async (options: { readonly message: string }) => await new Promise<number | undefined>((resolve) => {
      open?.resolve(undefined)
      asked.push(options.message)
      open = { resolve }
    }))
    const answer = (value: number): void => { const current = open; open = undefined; current?.resolve(value) }
    configureMessagesSession(partition, '8451', { approved: () => true, mismatch: vi.fn(), download: () => false, downloadDismissed: vi.fn() }, {
      deployment: calls, platform: 'win32', whoami: vi.fn(async () => ({ kind: 'unavailable' as const })), ask, dialogOpen: () => open !== undefined,
      locale: () => resolveDesktopLocale('en'), sources: vi.fn(async () => []), pickShareSource: vi.fn(async () => undefined), systemAccess: vi.fn(async () => true),
      contentsOf: () => guest, contentsById: () => guest, embeds: () => new Set(), guestPreload: 'p.cjs',
    })
    main.frames.push(call)
    partition.webRequest.onBeforeRequest.mock.calls[0]![0](subFrameRequest(CALL, call), () => {})
    const request = partition.setPermissionRequestHandler.mock.calls[0]![0]!
    const media = (mediaTypes: Array<'audio' | 'video'>) => new Promise<boolean>((resolve) => {
      request(guest, 'media', resolve, { isMainFrame: false, requestingUrl: CALL, securityOrigin: 'https://chat.example.org', mediaTypes })
    })
    return { asked, answer, media, ask }
  }
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 0) })

  it('asks once for the microphone and the microphone and camera requested together, and grants both after Allow', async () => {
    const f = setup()
    const first = f.media(['audio'])
    await settle()
    const second = f.media(['audio', 'video'])
    await vi.waitFor(() => { expect(f.asked).toEqual(['Allow Messages to use your microphone and camera?']) })
    f.answer(0)
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
    expect(f.ask).toHaveBeenCalledOnce()
  })

  it('refuses without asking once the person chose Cancel, however the page alternates its requests', async () => {
    const f = setup()
    const one = f.media(['video'])
    await vi.waitFor(() => { expect(f.asked).toHaveLength(1) })
    f.answer(1)
    await expect(one).resolves.toBe(false)
    for (let round = 0; round < 3; round++) await expect(f.media(['video'])).resolves.toBe(false)
    expect(f.asked).toEqual(['Allow Messages to use your camera?'])
  })
})
