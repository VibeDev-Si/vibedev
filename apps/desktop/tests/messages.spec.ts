/** Messages controller: account-bound leases, identity ordering, the bridge operations, and the guest policy. */
import type { DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopGuestPolicy } from '../src/browser-guests.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { resolveDesktopLocale } from '../src/locale.ts'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import { messagesPartition } from '../src/messages-policy.ts'
import type { MessagesDialogOptions } from '../src/messages-consent.ts'
import type { MessagesSessionGuests } from '../src/messages-session.ts'
import { DesktopMessagesController, installDesktopMessagesIpc, type DesktopMessagesHost, type DesktopMessagesIdentityRead } from '../src/messages.ts'
import type { VibeDevIdentity } from '../src/vibedev-account-backend.ts'

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
  communityRoomAlias: '#community:example.org',
  supportPath: '/api/support/room',
})
const CHAT = 'https://chat.example.org'
const SIGNED_IN: VibeDevIdentity = { kind: 'signed-in', subject: '8451', name: 'Ada', email: 'ada@example.org' }

afterEach(() => { vi.useRealTimers() })

function webContents(id: number, url = `${CHAT}/#/home`) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  return {
    // Electron's on() and once() return the WebContents; unknown keeps the fake convertible to one.
    on: vi.fn((name: string, listener: (...args: unknown[]) => void): unknown => {
      listeners.set(name, [...listeners.get(name) ?? [], listener])
      return undefined
    }),
    once: vi.fn((_name: string, _listener: (...args: unknown[]) => void): unknown => undefined),
    /** @param event - an Electron event of the guest. @param args - its arguments after the event object. */
    fire: (event: string, ...args: unknown[]) => { for (const listener of listeners.get(event) ?? []) listener({}, ...args) },
    mainFrame: { url } as Partial<Electron.WebFrameMain> as Electron.WebFrameMain,
    /** @param event - an Electron input event of the guest. @param type - the input's type. */
    input: (event: string, type: string) => { for (const listener of listeners.get(event) ?? []) listener({}, { type }) },
    id, isDestroyed: () => false, getURL: vi.fn(() => url), getTitle: vi.fn(() => 'Element'), send: vi.fn(),
    getType: (): ReturnType<WebContents['getType']> => 'webview',
    executeJavaScript: vi.fn(async (_code: string): Promise<unknown> => ({ status: 'pending' })),
    loadURL: vi.fn(async (_url: string) => {}),
    sendInputEvent: vi.fn(),
    emit: vi.fn((_name: string | symbol, ..._args: unknown[]) => false),
    close: vi.fn(),
    navigationHistory: {} as Partial<Electron.NavigationHistory>,
  }
}

const asContents = (fake: ReturnType<typeof webContents>): WebContents => fake as Partial<WebContents> as WebContents

/** A dialog answer: a button index, or `none` when nobody answered (a mandatory update, no window). */
type Answer = number | 'none'

function fixture(initial: VibeDevIdentity = SIGNED_IN, answers: Answer[] = []) {
  let identity = initial
  let sequence = 0
  const leases = new Map<DesktopBrowserLeaseId, {
    owner: WebContents
    partition: string
    policy: DesktopGuestPolicy
    guest?: WebContents
  }>()
  let next = 0
  const guests = {
    reserve: vi.fn((owner: WebContents, partition: string, policy: DesktopGuestPolicy) => {
      const lease = `00000000-0000-4000-8000-00000000000${String(++next)}` as DesktopBrowserLeaseId
      leases.set(lease, { owner, partition, policy })
      return lease
    }),
    release: vi.fn(async (_owner: WebContents, lease: unknown) => { leases.delete(lease as DesktopBrowserLeaseId) }),
    attachedGuest: vi.fn((owner: WebContents, lease: DesktopBrowserLeaseId) =>
      leases.get(lease)?.owner === owner ? leases.get(lease)?.guest : undefined),
    holds: vi.fn((lease: DesktopBrowserLeaseId) => leases.has(lease)),
  }
  const queued = [...answers]
  const sessions = new Map<object, string>()
  const host = {
    deployment,
    guests,
    locale: () => resolveDesktopLocale('en'),
    ask: vi.fn(async (_options: MessagesDialogOptions): Promise<number | undefined> => {
      const answer = queued.shift() ?? 1
      return answer === 'none' ? undefined : answer
    }),
    readIdentity: vi.fn(async (): Promise<DesktopMessagesIdentityRead | undefined> =>
      ({ generation: 1, read: { identity, sequence: ++sequence } })),
    consentAvailable: vi.fn(async () => false),
    resolveConsent: vi.fn(async () => ({ status: 'failed' as const })),
    configure: vi.fn((_partition: string, _subject: string, _guests: MessagesSessionGuests) => {}),
    sameSession: vi.fn((contents: WebContents, partition: string) => sessions.get(contents) === partition),
    partitions: vi.fn(async (): Promise<readonly string[]> => []),
    clear: vi.fn(async (_partition: string) => {}),
    openExternal: vi.fn(async () => {}),
    accountChanged: vi.fn(),
    focus: vi.fn(),
    unread: vi.fn((_count: number, _increased: boolean) => {}),
    selectionMenu: vi.fn((_selection: string) => {}),
    dialogOpen: vi.fn(() => false),
  } satisfies DesktopMessagesHost
  const ownerFake = webContents(100)
  const owner = ownerFake as Partial<WebContents> as WebContents
  const attach = (lease: DesktopBrowserLeaseId, url?: string) => {
    const guest = webContents(Number(lease.slice(-1)), url)
    const entry = leases.get(lease)
    if (entry !== undefined) entry.guest = guest as Partial<WebContents> as WebContents
    return guest
  }
  return {
    host, guests, leases, owner, ownerFake, attach, sessions, messages: new DesktopMessagesController(host),
    setIdentity: (value: VibeDevIdentity) => { identity = value },
  }
}

/**
 * Keep the next guest release waiting.
 * @returns a function that lets it finish.
 */
function holdRelease(f: ReturnType<typeof fixture>): () => void {
  const closing = Promise.withResolvers<undefined>()
  f.guests.release.mockImplementationOnce(async (_owner, lease) => {
    await closing.promise
    f.leases.delete(lease as DesktopBrowserLeaseId)
  })
  return () => { closing.resolve(undefined) }
}

describe('account state', () => {
  it('reports signed in, signed out, and nothing while the account is unknown', async () => {
    const f = fixture()
    await expect(f.messages.accountState()).resolves.toEqual({ signedIn: true })
    f.setIdentity({ kind: 'signed-out' })
    await expect(f.messages.accountState()).resolves.toEqual({ signedIn: false })
    f.setIdentity({ kind: 'unknown' })
    await expect(f.messages.accountState()).resolves.toEqual({})
    f.host.readIdentity.mockResolvedValueOnce(undefined)
    await expect(f.messages.accountState()).resolves.toEqual({})
  })

  it('reports the deployment chat site and that it offers a support room', () => {
    expect(fixture().messages.config())
      .toEqual({ chatUrl: 'https://chat.example.org/', communityRoomAlias: '#community:example.org', supportAvailable: true })
  })

  it('reports a deployment without a support endpoint, whose support requests answer unavailable', async () => {
    const { supportPath: _support, communityRoomAlias: _alias, ...plain } = deployment
    const f = fixture()
    const messages = new DesktopMessagesController({ ...f.host, deployment: plain })
    expect(messages.config()).toEqual({ chatUrl: 'https://chat.example.org/', supportAvailable: false })
    const { lease } = await messages.acquire(f.owner)
    await expect(messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'unavailable' })
  })
})

describe('leases', () => {
  it('refuses a reservation with localized text unless the account is signed in', async () => {
    await expect(fixture({ kind: 'signed-out' }).messages.acquire(fixture().owner)).rejects.toThrow('Sign in to VibeDev to use Messages.')
    await expect(fixture({ kind: 'unknown' }).messages.acquire(fixture().owner)).rejects.toThrow(/account status is not available/u)
  })

  it('reserves one guest in the account partition, configured once, and releases the previous guest', async () => {
    const f = fixture()
    const first = await f.messages.acquire(f.owner)
    const partition = messagesPartition(deployment, '8451')
    expect(first).toEqual({ lease: expect.any(String) as string, partition, chatUrl: 'https://chat.example.org/' })
    const [configured, subject, sessionGuests] = f.host.configure.mock.calls[0]!
    expect([configured, subject, typeof sessionGuests.approved]).toEqual([partition, '8451', 'function'])
    const second = await f.messages.acquire(f.owner)
    expect(f.host.configure).toHaveBeenCalledTimes(1)
    expect(f.guests.release).toHaveBeenCalledExactlyOnceWith(f.owner, first.lease)
    expect([...f.leases.keys()]).toEqual([second.lease])
  })

  it('approves only the attached guest of a current lease of the partition account', async () => {
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    const sessionGuests = f.host.configure.mock.calls[0]![2]
    const guest = f.attach(lease)
    expect(sessionGuests.approved(guest as Partial<WebContents> as WebContents)).toBe(true)
    expect(sessionGuests.approved(webContents(9) as Partial<WebContents> as WebContents)).toBe(false)
    await f.messages.release(f.owner, lease)
    expect(sessionGuests.approved(guest as Partial<WebContents> as WebContents)).toBe(false)
  })

  it('reports an identity mismatch to the owner once per lease', async () => {
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease) as Partial<WebContents> as WebContents
    const sessionGuests = f.host.configure.mock.calls[0]![2]
    sessionGuests.mismatch(guest)
    sessionGuests.mismatch(guest)
    expect(f.ownerFake.send).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.messagesIdentityMismatch, lease)
  })
})

describe('identity changes', () => {
  it('applies only newer reads and keeps leases while the account is unknown', async () => {
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    f.host.accountChanged.mockClear()
    f.messages.observe({ generation: 1, read: { identity: { kind: 'signed-out' }, sequence: 0 } })
    f.messages.observe({ generation: 1, read: { identity: { kind: 'unknown' }, sequence: 50 } })
    f.messages.observe({ generation: 1, read: { identity: SIGNED_IN, sequence: 51 } })
    expect(f.leases.has(lease)).toBe(true)
    expect(f.host.accountChanged).not.toHaveBeenCalled()
  })

  it('releases the leases of another account and notifies the application', async () => {
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    f.host.accountChanged.mockClear()
    f.messages.observe({ generation: 2, read: { identity: { kind: 'signed-in', subject: '8452' }, sequence: 1 } })
    await vi.waitFor(() => { expect(f.host.accountChanged).toHaveBeenCalledOnce() })
    expect(f.leases.has(lease)).toBe(false)
    f.messages.observe({ generation: 2, read: { identity: { kind: 'signed-in', subject: '8452', name: 'Renamed' }, sequence: 2 } })
    f.messages.observe({ generation: 2, read: { identity: { kind: 'signed-out' }, sequence: 3 } })
    await vi.waitFor(() => { expect(f.host.accountChanged).toHaveBeenCalledTimes(2) })
  })

  it('notifies only after the other account\'s guests are closed', async () => {
    const f = fixture()
    await f.messages.acquire(f.owner)
    const closing = holdRelease(f)
    f.messages.observe({ generation: 2, read: { identity: { kind: 'signed-out' }, sequence: 1 } })
    await vi.waitFor(() => { expect(f.guests.release).toHaveBeenCalledOnce() })
    expect(f.host.accountChanged).not.toHaveBeenCalled()
    closing()
    await vi.waitFor(() => { expect(f.host.accountChanged).toHaveBeenCalledOnce() })
  })

  it('announces the first known account only after a bridge call answered while it was unknown', async () => {
    const known = fixture()
    await known.messages.accountState()
    known.messages.observe({ generation: 1, read: { identity: SIGNED_IN, sequence: 99 } })
    expect(known.host.accountChanged).not.toHaveBeenCalled()
    const waiting = fixture({ kind: 'unknown' })
    await expect(waiting.messages.accountState()).resolves.toEqual({})
    waiting.setIdentity(SIGNED_IN)
    waiting.messages.observe({ generation: 1, read: { identity: SIGNED_IN, sequence: 99 } })
    await vi.waitFor(() => { expect(waiting.host.accountChanged).toHaveBeenCalledOnce() })
    waiting.messages.observe({ generation: 1, read: { identity: SIGNED_IN, sequence: 100 } })
    await expect(waiting.messages.accountState()).resolves.toEqual({ signedIn: true })
    expect(waiting.host.accountChanged).toHaveBeenCalledOnce()
  })
})

describe('account work runs one task at a time', () => {
  it('reserves for one acquire at a time, each releasing the guest before it', async () => {
    const f = fixture()
    const first = await f.messages.acquire(f.owner)
    const closing = holdRelease(f)
    const second = f.messages.acquire(f.owner)
    const third = f.messages.acquire(f.owner)
    await vi.waitFor(() => { expect(f.guests.release).toHaveBeenCalledOnce() })
    expect(f.guests.reserve).toHaveBeenCalledOnce()
    closing()
    const [{ lease: secondLease }, { lease: thirdLease }] = await Promise.all([second, third])
    expect(f.guests.release.mock.calls.map(([, lease]) => lease)).toEqual([first.lease, secondLease])
    expect([...f.leases.keys()]).toEqual([thirdLease])
  })

  it('reserves nothing for an account that changed while the earlier guest closed', async () => {
    const f = fixture()
    await f.messages.acquire(f.owner)
    const closing = holdRelease(f)
    const acquiring = f.messages.acquire(f.owner)
    await vi.waitFor(() => { expect(f.guests.release).toHaveBeenCalledOnce() })
    f.messages.observe({ generation: 5, read: { identity: { kind: 'signed-in', subject: '8452' }, sequence: 1 } })
    closing()
    await expect(acquiring).rejects.toThrow(/account status is not available/u)
    expect(f.guests.reserve).toHaveBeenCalledOnce()
    await vi.waitFor(() => { expect(f.host.accountChanged).toHaveBeenCalledOnce() })
  })

  it('lets a reservation through while the clearing question is open, and then clears it too', async () => {
    const f = fixture(SIGNED_IN)
    await f.messages.acquire(f.owner)
    const confirmation = Promise.withResolvers<number | undefined>()
    f.host.ask.mockReturnValueOnce(confirmation.promise)
    f.guests.release.mockRejectedValueOnce(new Error('guest busy'))
    const clearing = f.messages.clearData(f.owner)
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    const { lease } = await f.messages.acquire(f.owner)
    expect(f.guests.reserve).toHaveBeenCalledTimes(2)
    confirmation.resolve(0)
    await expect(clearing).resolves.toEqual({ cleared: true })
    expect(f.leases.has(lease)).toBe(false)
    expect(f.host.clear).toHaveBeenCalledOnce()
  })

  it('releases and announces an account change while the clearing question is open, and then keeps the data', async () => {
    const f = fixture(SIGNED_IN)
    const { lease } = await f.messages.acquire(f.owner)
    const confirmation = Promise.withResolvers<number | undefined>()
    f.host.ask.mockReturnValueOnce(confirmation.promise)
    const clearing = f.messages.clearData(f.owner)
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    f.setIdentity({ kind: 'signed-out' })
    f.messages.observe({ generation: 3, read: { identity: { kind: 'signed-out' }, sequence: 1 } })
    await vi.waitFor(() => { expect(f.host.accountChanged).toHaveBeenCalledOnce() })
    expect(f.leases.has(lease)).toBe(false)
    confirmation.resolve(0)
    await expect(clearing).resolves.toEqual({ cleared: false })
    expect(f.host.clear).not.toHaveBeenCalled()
  })

  it('counts an account read that does not answer within 5 seconds as unknown', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const f = fixture()
      f.host.readIdentity.mockReturnValueOnce(new Promise(() => {}))
      const acquiring = f.messages.acquire(f.owner)
      const rejected = expect(acquiring).rejects.toThrow(/account status is not available/u)
      await vi.advanceTimersByTimeAsync(5_000)
      await rejected
      expect(warn).toHaveBeenCalledWith('desktop messages: the VibeDev account could not be read; treating it as unknown',
        'desktop messages: no answer within 5000 ms')
      // The queue is free again.
      await expect(f.messages.acquire(f.owner)).resolves.toEqual(expect.objectContaining({ partition: messagesPartition(deployment, '8451') }))
    } finally { warn.mockRestore() }
  })

  it('goes on after 5 seconds when a guest does not report its end', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const f = fixture()
      const first = await f.messages.acquire(f.owner)
      f.guests.release.mockImplementationOnce(async (_owner, lease) => {
        f.leases.delete(lease as DesktopBrowserLeaseId)
        await new Promise(() => {})
      })
      const second = f.messages.acquire(f.owner)
      await vi.advanceTimersByTimeAsync(5_000)
      const { lease } = await second
      expect(lease).not.toBe(first.lease)
      expect(error).toHaveBeenCalledWith('desktop messages: releasing a chat guest failed', expect.any(Error))
    } finally { error.mockRestore() }
  })
})

describe('guest policy', () => {
  async function policy(f: ReturnType<typeof fixture>) {
    const { lease, partition } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    return { lease, partition, guest, decide: f.guests.reserve.mock.calls[0]![2] }
  }

  it('follows the navigation rules and takes the authorization page over', async () => {
    const f = fixture()
    const { guest, decide } = await policy(f)
    const target = guest as Partial<WebContents> as WebContents
    expect(decide.navigate(target, `${CHAT}/#/room/x`, { kind: 'document', url: `${CHAT}/` })).toBe(true)
    expect(decide.navigate(target, 'https://account.example.org/login', { kind: 'document', url: `${CHAT}/` })).toBe(false)
    const consent = `https://account.example.org/chat-consent?request=${'h'.repeat(43)}`
    expect(decide.navigate(target, consent, { kind: 'redirect' })).toBe(false)
    await vi.waitFor(() => { expect(guest.loadURL).toHaveBeenCalledWith(consent) })
    expect(f.host.consentAvailable).toHaveBeenCalledOnce()
  })

  it('opens only the link the person clicked in the Element document at once, and asks first for every other window', async () => {
    const f = fixture(SIGNED_IN, [0, 1])
    const { guest, partition, decide } = await policy(f)
    const { loadURL } = guest
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    const target = asContents(guest)
    // The preload reports a trusted click on the link; that window alone opens at once, and only once.
    f.messages.linkClicked(target, guest.mainFrame, 'https://docs.example.net/clicked')
    decide.open(target, 'https://docs.example.net/clicked')
    await vi.waitFor(() => { expect(f.host.openExternal).toHaveBeenCalledExactlyOnceWith('https://docs.example.net/clicked') })
    expect(f.host.ask).not.toHaveBeenCalled()
    // Another address after the click, or the same one again, shows the address first, one question at a time.
    f.messages.linkClicked(target, guest.mainFrame, 'https://docs.example.net/clicked')
    decide.open(target, 'https://docs.example.net/guide')
    decide.open(target, 'https://docs.example.net/other')
    await vi.waitFor(() => { expect(f.host.openExternal).toHaveBeenCalledTimes(2) })
    expect(f.host.openExternal).toHaveBeenLastCalledWith('https://docs.example.net/guide')
    expect(f.host.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Open this link in your browser?',
      detail: 'https://docs.example.net/guide\n\nThis page wants to open the address above in your browser.', buttons: ['Open in browser', 'Cancel'] }))
    // A suspicious address asks even right after its click.
    f.messages.linkClicked(target, guest.mainFrame, 'https://203.0.113.7/login')
    decide.open(target, 'https://203.0.113.7/login')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledTimes(2) })
    expect(f.host.ask.mock.calls[1]![0].detail).toBe('https://203.0.113.7/login\n\nThis link points to an IP address instead of a site name.')
    expect(f.host.openExternal).toHaveBeenCalledTimes(2)
    decide.open(target, `${CHAT}/#/room/!a:example.org`)
    decide.open(target, 'javascript:alert(1)')
    await vi.waitFor(() => { expect(loadURL).toHaveBeenCalledExactlyOnceWith(`${CHAT}/#/room/!a:example.org`) })
    expect(f.host.ask).toHaveBeenCalledTimes(2)
  })

  it('hears clicks only from the Element document of a current guest', async () => {
    const f = fixture(SIGNED_IN, [1])
    const { guest, partition, decide } = await policy(f)
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    const target = asContents(guest)
    const subframe = { url: `${CHAT}/` } as Partial<Electron.WebFrameMain> as Electron.WebFrameMain
    f.messages.linkClicked(target, subframe, 'https://docs.example.net/a')
    f.messages.linkClicked(target, guest.mainFrame, 42)
    f.messages.linkClicked(asContents(webContents(9)), webContents(9).mainFrame, 'https://docs.example.net/a')
    decide.open(target, 'https://docs.example.net/a')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    expect(f.host.openExternal).not.toHaveBeenCalled()
  })

  it('drops unclicked windows after a cancel until the person clicks in the Element document again', async () => {
    const f = fixture(SIGNED_IN, [1, 1])
    const { guest, partition, decide } = await policy(f)
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    const target = asContents(guest)
    decide.open(target, 'https://spam.example/1')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    decide.open(target, 'https://spam.example/2')
    decide.open(target, 'https://spam.example/3')
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(f.host.ask).toHaveBeenCalledOnce()
    // Typing does not end the quiet period, or every key would bring the question back; nor does a mouse press the guest
    // reports for any of its frames. A click the preload saw in the Element document does.
    guest.input('before-input-event', 'keyDown')
    guest.input('before-mouse-event', 'mouseDown')
    decide.open(target, 'https://spam.example/4')
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(f.host.ask).toHaveBeenCalledOnce()
    f.messages.documentClicked(target, guest.mainFrame)
    decide.open(target, 'https://spam.example/5')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledTimes(2) })
    expect(f.host.openExternal).not.toHaveBeenCalled()
  })

  it('never puts a link question over another shell dialog, and takes a replaced question as a cancel', async () => {
    const f = fixture(SIGNED_IN, ['none', 1])
    const { guest, partition, decide } = await policy(f)
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    const target = asContents(guest)
    // The microphone and camera question is open: a page's window would replace it, so it is dropped.
    f.host.dialogOpen.mockReturnValue(true)
    decide.open(target, 'https://spam.example/while-asking')
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(f.host.ask).not.toHaveBeenCalled()
    f.host.dialogOpen.mockReturnValue(false)
    // A question another dialog replaced (ask answers undefined) starts the quiet period like a cancel.
    decide.open(target, 'https://spam.example/replaced')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    decide.open(target, 'https://spam.example/after')
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(f.host.ask).toHaveBeenCalledOnce()
    expect(f.host.openExternal).not.toHaveBeenCalled()
  })

  it('hands the browser addresses without sign-in tokens', async () => {
    const f = fixture(SIGNED_IN, [0])
    const { guest, partition, decide } = await policy(f)
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    const target = asContents(guest)
    const url = 'https://im.example.net/?scalar_token=s3cr3t&room=1#access_token=t0k3n'
    f.messages.linkClicked(target, guest.mainFrame, url)
    decide.open(target, url)
    await vi.waitFor(() => { expect(f.host.openExternal).toHaveBeenCalledExactlyOnceWith('https://im.example.net/?room=1') })
    decide.open(target, 'https://im.example.net/?access_token=t0k3n')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    expect(f.host.ask.mock.calls[0]![0].detail).not.toContain('t0k3n')
  })
})

describe('attention', () => {
  async function chat(f: ReturnType<typeof fixture>) {
    const { lease, partition } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    return { lease, guest }
  }

  it('reports Element\'s unread count of the current chat and clears it when the chat goes', async () => {
    const f = fixture()
    const { lease, guest } = await chat(f)
    guest.fire('page-title-updated', 'VibeDev 聊天 [3] | 产品讨论', true)
    guest.fire('page-title-updated', 'VibeDev 聊天 [3] | 设计', true)
    guest.fire('page-title-updated', 'VibeDev 聊天 [1] | 设计', true)
    guest.fire('page-title-updated', 'VibeDev 聊天 [4] | 设计', true)
    await f.messages.release(f.owner, lease)
    expect(f.host.unread.mock.calls).toEqual([[3, true], [1, false], [4, true], [0, false]])
  })

  it('ignores the titles of a guest no lease holds', async () => {
    const f = fixture()
    const { partition } = await f.messages.acquire(f.owner)
    const stray = webContents(9)
    f.sessions.set(stray, partition)
    f.messages.adopt(asContents(stray))
    stray.fire('page-title-updated', 'VibeDev 聊天 [7]', true)
    expect(f.host.unread).not.toHaveBeenCalled()
  })

  it('brings the window forward and asks the plugin to show the chat when a notification is clicked', async () => {
    vi.useFakeTimers({ now: 10_000 })
    const f = fixture()
    const { guest } = await chat(f)
    const target = asContents(guest)
    const frame = guest.mainFrame
    // Each click needs a notification the Element document created, as the guest's preload reports; reports from a
    // subframe or another WebContents count for nothing.
    f.messages.notificationShown(target, { url: `${CHAT}/` } as Partial<Electron.WebFrameMain> as Electron.WebFrameMain)
    f.messages.notificationShown(asContents(webContents(9)), webContents(9).mainFrame)
    f.messages.notificationShown(target, frame)
    f.messages.notificationShown(target, frame)
    f.messages.notificationShown(target, frame)
    f.messages.notificationClicked(target, frame)
    expect(f.host.focus).toHaveBeenCalledOnce()
    expect(f.ownerFake.send).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.messagesOpenRequested, { reason: 'notification' })
    // One per second at most.
    f.messages.notificationClicked(target, frame)
    expect(f.host.focus).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1_000)
    f.messages.notificationClicked(target, frame)
    expect(f.host.focus).toHaveBeenCalledTimes(2)
  })

  it('hears clicks only from the Element document of a current guest', async () => {
    const f = fixture()
    const { guest } = await chat(f)
    const subframe = { url: `${CHAT}/` } as Partial<Electron.WebFrameMain> as Electron.WebFrameMain
    f.messages.notificationClicked(asContents(guest), subframe)
    f.messages.notificationClicked(asContents(guest), null)
    const stray = webContents(9)
    f.messages.notificationClicked(asContents(stray), stray.mainFrame)
    // A current guest whose main frame shows another document, an account page here.
    const other = fixture()
    const { lease } = await other.messages.acquire(other.owner)
    const account = other.attach(lease, 'https://account.example.org/login')
    other.messages.notificationClicked(asContents(account), account.mainFrame)
    expect(f.host.focus).not.toHaveBeenCalled()
    expect(other.host.focus).not.toHaveBeenCalled()
    expect(f.ownerFake.send).not.toHaveBeenCalled()
    expect(other.ownerFake.send).not.toHaveBeenCalled()
  })
})

describe('selection menu', () => {
  it('offers the shell\'s menu for text selected in the current chat, which the element never learns of', async () => {
    const f = fixture()
    const { lease, partition } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    const emit = guest.emit
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    expect(guest.emit('context-menu', {}, { selectionText: 'See you tomorrow' })).toBe(false)
    guest.emit('context-menu', {}, { selectionText: '   ' })
    guest.emit('context-menu', {}, { isEditable: true })
    expect(f.host.selectionMenu).toHaveBeenCalledExactlyOnceWith('See you tomorrow')
    expect(emit).not.toHaveBeenCalledWith('context-menu', expect.anything(), expect.anything())
  })

  it('ignores the menus of a guest no lease holds', async () => {
    const f = fixture()
    const { partition } = await f.messages.acquire(f.owner)
    const stray = webContents(9)
    f.sessions.set(stray, partition)
    f.messages.adopt(asContents(stray))
    stray.emit('context-menu', {}, { selectionText: 'secret' })
    expect(f.host.selectionMenu).not.toHaveBeenCalled()
  })
})

describe('support room', () => {
  it('opens the room the support endpoint names', async () => {
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    guest.executeJavaScript.mockResolvedValueOnce({ status: 'ready', roomId: '!support:example.org' })
    await expect(f.messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'ready' })
    expect(guest.executeJavaScript.mock.calls[0]![0]).toContain('"/api/support/room"')
    expect(guest.loadURL).toHaveBeenCalledWith('https://chat.example.org/#/room/!support%3Aexample.org')
  })

  it.each([
    ['a pending room', { status: 'pending' }, 'pending'],
    ['an expired chat session', { status: 'sign-in' }, 'sign-in'],
    ['a refused account', { status: 'unavailable' }, 'unavailable'],
    ['a room on another server', { status: 'ready', roomId: '!support:evil.example' }, 'failed'],
    ['an unknown answer', 'ok', 'failed'],
  ])('reports %s', async (_name, value, status) => {
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    f.attach(lease).executeJavaScript.mockResolvedValueOnce(value)
    await expect(f.messages.contactSupport(f.owner, lease)).resolves.toEqual({ status })
  })

  it('separates released leases, unattached guests, sign-in pages and failures', async () => {
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    await expect(f.messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'failed' })
    const guest = f.attach(lease, 'https://account.example.org/chat-consent')
    await expect(f.messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'sign-in' })
    guest.getURL.mockReturnValue(`${CHAT}/#/home`)
    guest.executeJavaScript.mockRejectedValueOnce(new Error('script failed'))
    await expect(f.messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'failed' })
    await expect(f.messages.contactSupport(webContents(7) as Partial<WebContents> as WebContents, lease)).rejects.toThrow(/another window/u)
    await expect(f.messages.contactSupport(f.owner, 42)).rejects.toThrow(/invalid lease/u)
    await f.messages.release(f.owner, lease)
    await expect(f.messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'failed' })
  })

  it('stops waiting for a support script after its deadline', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const { lease } = await f.messages.acquire(f.owner)
    f.attach(lease).executeJavaScript.mockReturnValueOnce(new Promise(() => {}))
    const outcome = f.messages.contactSupport(f.owner, lease)
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(outcome).resolves.toEqual({ status: 'failed' })
  })

  it('answers unavailable for a deployment without a support endpoint', async () => {
    const { supportPath: _path, ...rest } = deployment
    const f = fixture()
    const messages = new DesktopMessagesController({ ...f.host, deployment: parseMessagesDeployment(rest) })
    const { lease } = await messages.acquire(f.owner)
    await expect(messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'unavailable' })
  })
})

describe('clearing data', () => {
  it('signs the chat out, closes the guest and clears the account partition after confirmation', async () => {
    const f = fixture(SIGNED_IN, [0])
    const { lease } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    await expect(f.messages.clearData(f.owner)).resolves.toEqual({ cleared: true })
    expect(f.host.ask).toHaveBeenCalledWith(expect.objectContaining({ message: 'Sign out of Messages and clear its data on this computer?',
      detail: expect.stringContaining('Ada · ada@example.org') as string, buttons: ['Sign out and clear', 'Cancel'] }))
    expect(guest.executeJavaScript.mock.calls[0]![0]).toContain('client.logout(true)')
    expect(f.leases.size).toBe(0)
    expect(f.host.clear).toHaveBeenCalledExactlyOnceWith(messagesPartition(deployment, '8451'))
  })

  it('treats the plugin releasing a lease that clearing already closed as a quiet no-op', async () => {
    const f = fixture(SIGNED_IN, [0])
    const { lease } = await f.messages.acquire(f.owner)
    f.attach(lease)
    await expect(f.messages.clearData(f.owner)).resolves.toEqual({ cleared: true })
    expect(f.guests.release).toHaveBeenCalledOnce()
    await expect(f.messages.release(f.owner, lease)).resolves.toBeUndefined()
    expect(f.guests.release).toHaveBeenCalledOnce()
    expect(f.host.ask).toHaveBeenCalledOnce()
  })

  it('keeps everything when the person cancels, and asks nothing while the account is unknown', async () => {
    const cancelled = fixture(SIGNED_IN, [1])
    await cancelled.messages.acquire(cancelled.owner)
    await expect(cancelled.messages.clearData(cancelled.owner)).resolves.toEqual({ cleared: false })
    expect(cancelled.leases.size).toBe(1)
    expect(cancelled.host.clear).not.toHaveBeenCalled()
    const unknown = fixture({ kind: 'unknown' })
    await expect(unknown.messages.clearData(unknown.owner)).resolves.toEqual({ cleared: false })
    expect(unknown.host.ask).not.toHaveBeenCalled()
  })

  it('clears every Messages partition this computer stores once the account signed out', async () => {
    const f = fixture(SIGNED_IN, [0])
    const { partition } = await f.messages.acquire(f.owner)
    f.setIdentity({ kind: 'signed-out' })
    f.host.partitions.mockResolvedValueOnce(['persist:vdm-0123456789abcdef0123456789abcdef', partition])
    await expect(f.messages.clearData(f.owner)).resolves.toEqual({ cleared: true })
    expect(f.host.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Clear chat data on this computer?',
      buttons: ['Clear', 'Cancel'], cancelId: 1 }))
    expect(f.leases.size).toBe(0)
    expect(f.host.clear.mock.calls.map(([name]) => name).sort()).toEqual([partition, 'persist:vdm-0123456789abcdef0123456789abcdef'].sort())
  })

  it('keeps the data of an account that signed in while the question was open', async () => {
    const f = fixture({ kind: 'signed-out' })
    const confirmation = Promise.withResolvers<number | undefined>()
    f.host.ask.mockReturnValueOnce(confirmation.promise)
    const clearing = f.messages.clearData(f.owner)
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    f.messages.observe({ generation: 3, read: { identity: SIGNED_IN, sequence: 1 } })
    confirmation.resolve(0)
    await expect(clearing).resolves.toEqual({ cleared: false })
    expect(f.host.clear).not.toHaveBeenCalled()
  })

  it('keeps the data when the account changed while the question was open', async () => {
    const f = fixture(SIGNED_IN)
    await f.messages.acquire(f.owner)
    const confirmation = Promise.withResolvers<number | undefined>()
    f.host.ask.mockReturnValueOnce(confirmation.promise)
    const clearing = f.messages.clearData(f.owner)
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    f.messages.observe({ generation: 3, read: { identity: { kind: 'signed-in', subject: '8452' }, sequence: 1 } })
    confirmation.resolve(0)
    await expect(clearing).resolves.toEqual({ cleared: false })
    expect(f.host.clear).not.toHaveBeenCalled()
  })

  it('clears without the chat sign-out once that has run for 8 seconds', async () => {
    vi.useFakeTimers()
    const f = fixture(SIGNED_IN, [0])
    const { lease } = await f.messages.acquire(f.owner)
    f.attach(lease).executeJavaScript.mockReturnValueOnce(new Promise(() => {}))
    const clearing = f.messages.clearData(f.owner)
    await vi.advanceTimersByTimeAsync(7_999)
    expect(f.host.clear).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(clearing).resolves.toEqual({ cleared: true })
    expect(f.host.clear).toHaveBeenCalledOnce()
  })

  it('reports a partition that could not be cleared, without holding account work meanwhile', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const f = fixture(SIGNED_IN, [0])
      f.host.clear.mockRejectedValueOnce(new AggregateError([new Error('busy')]))
      const notice = Promise.withResolvers<number | undefined>()
      f.host.ask.mockImplementationOnce(async () => 0).mockReturnValueOnce(notice.promise)
      const clearing = f.messages.clearData(f.owner)
      await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledTimes(2) })
      expect(f.host.ask).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Messages data could not be fully cleared. Try again.' }))
      await expect(f.messages.acquire(f.owner)).resolves.toEqual(expect.objectContaining({ chatUrl: `${CHAT}/` }))
      notice.resolve(0)
      await expect(clearing).resolves.toEqual({ cleared: false })
    } finally { error.mockRestore() }
  })

  it('counts a partition removal that does not finish within 30 seconds as failed', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const f = fixture(SIGNED_IN, [0, 0])
      f.host.clear.mockReturnValueOnce(new Promise(() => {}))
      const clearing = f.messages.clearData(f.owner)
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(clearing).resolves.toEqual({ cleared: false })
      expect(f.host.ask).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Messages data could not be fully cleared. Try again.' }))
    } finally { error.mockRestore() }
  })
})

describe('guest guard', () => {
  it('guards a new guest of a configured Messages partition before its element can reach it', async () => {
    const f = fixture()
    const early = webContents(7)
    f.messages.adopt(asContents(early))
    expect(f.messages.shellMethods(early)).toBe(early)
    const { partition } = await f.messages.acquire(f.owner)
    const chat = webContents(8)
    const browser = webContents(9)
    const window = { ...webContents(10), getType: (): ReturnType<WebContents['getType']> => 'window' }
    f.sessions.set(chat, partition)
    f.sessions.set(browser, 'persist:workspace')
    f.sessions.set(window, partition)
    for (const contents of [early, chat, browser, window]) f.messages.adopt(asContents(contents))
    const guarded = [early, chat, browser, window].map(contents => f.messages.shellMethods(contents) !== contents)
    expect(guarded).toEqual([false, true, false, false])
    expect(() => chat.executeJavaScript('document.cookie')).toThrow('desktop messages: executeJavaScript is not available for the chat')
  })

  it('closes a chat guest it could not guard', async () => {
    const f = fixture()
    const { partition } = await f.messages.acquire(f.owner)
    const broken = webContents(8)
    Reflect.deleteProperty(broken, 'getTitle')
    f.sessions.set(broken, partition)
    f.messages.adopt(asContents(broken))
    expect(broken.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false })
  })

  it('keeps its own support and sign-out calls on a guarded guest', async () => {
    const f = fixture(SIGNED_IN, [0])
    const { lease, partition } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    const { executeJavaScript, loadURL } = guest
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    expect(f.messages.shellMethods(guest)).not.toBe(guest)
    executeJavaScript.mockResolvedValueOnce({ status: 'ready', roomId: '!support:example.org' })
    await expect(f.messages.contactSupport(f.owner, lease)).resolves.toEqual({ status: 'ready' })
    expect(loadURL).toHaveBeenCalledWith('https://chat.example.org/#/room/!support%3Aexample.org')
    await expect(f.messages.clearData(f.owner)).resolves.toEqual({ cleared: true })
    expect(executeJavaScript).toHaveBeenCalledTimes(2)
    expect(executeJavaScript.mock.calls[1]![0]).toContain('client.logout(true)')
  })
})

describe('bridge IPC', () => {
  it('authenticates the sender of every operation', async () => {
    const f = fixture()
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
    const sender = vi.fn((event: IpcMainInvokeEvent) => event.sender)
    const listeners = new Map<string, (event: Electron.IpcMainEvent, ...args: unknown[]) => void>()
    const on = ((channel: string, listener: (event: Electron.IpcMainEvent, ...args: unknown[]) => void) => {
      listeners.set(channel, listener)
    }) as unknown as Electron.IpcMain['on']
    installDesktopMessagesIpc({ handle: (channel, handler) => { handlers.set(channel, handler) }, on }, f.messages, sender)
    expect([...listeners.keys()]).toEqual([DESKTOP_IPC.messagesNotificationClicked, DESKTOP_IPC.messagesLinkClicked,
      DESKTOP_IPC.messagesNotificationShown, DESKTOP_IPC.messagesDocumentClicked])
    expect([...handlers.keys()].sort()).toEqual([DESKTOP_IPC.messagesAccountState, DESKTOP_IPC.messagesAcquire,
      DESKTOP_IPC.messagesClearData, DESKTOP_IPC.messagesConfig, DESKTOP_IPC.messagesContactSupport, DESKTOP_IPC.messagesRelease].sort())
    const event = { sender: f.owner } as Partial<IpcMainInvokeEvent> as IpcMainInvokeEvent
    const { lease } = await (handlers.get(DESKTOP_IPC.messagesAcquire)!(event) as Promise<{ lease: string }>)
    await handlers.get(DESKTOP_IPC.messagesRelease)!(event, lease)
    expect(f.guests.release).toHaveBeenCalledWith(f.owner, lease)
    expect(handlers.get(DESKTOP_IPC.messagesConfig)!(event)).toEqual(f.messages.config())
    sender.mockImplementation(() => { throw new Error('rejected IPC') })
    expect(() => handlers.get(DESKTOP_IPC.messagesConfig)!(event)).toThrow('rejected IPC')
    expect(() => handlers.get(DESKTOP_IPC.messagesAcquire)!(event)).toThrow('rejected IPC')
    expect(() => handlers.get(DESKTOP_IPC.messagesAccountState)!(event)).toThrow('rejected IPC')
    expect(() => handlers.get(DESKTOP_IPC.messagesContactSupport)!(event, lease)).toThrow('rejected IPC')
    expect(() => handlers.get(DESKTOP_IPC.messagesClearData)!(event)).toThrow('rejected IPC')
    expect(() => handlers.get(DESKTOP_IPC.messagesRelease)!(event, lease)).toThrow('rejected IPC')
  })

  it('answers the account state, support and data removal through the handlers', async () => {
    const f = fixture(SIGNED_IN, [1])
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
    const on = (() => {}) as unknown as Electron.IpcMain['on']
    installDesktopMessagesIpc({ handle: (channel, handler) => { handlers.set(channel, handler) }, on }, f.messages, event => event.sender)
    const event = { sender: f.owner } as Partial<IpcMainInvokeEvent> as IpcMainInvokeEvent
    await expect(handlers.get(DESKTOP_IPC.messagesAccountState)!(event)).resolves.toEqual({ signedIn: true })
    const { lease } = await (handlers.get(DESKTOP_IPC.messagesAcquire)!(event) as Promise<{ lease: string }>)
    await expect(handlers.get(DESKTOP_IPC.messagesContactSupport)!(event, lease)).resolves.toEqual({ status: 'failed' })
    await expect(handlers.get(DESKTOP_IPC.messagesClearData)!(event)).resolves.toEqual({ cleared: false })
    expect(f.host.ask).toHaveBeenCalledOnce()
  })
})
