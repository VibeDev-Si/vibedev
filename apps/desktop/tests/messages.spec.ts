/** Messages controller: account-bound leases, identity ordering, the bridge operations, and the guest policy. */
import type { DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopGuestPolicy } from '../src/browser-guests.ts'
import { isGuardedGuest } from '../src/guest-guard.ts'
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
  return {
    id, isDestroyed: () => false, getURL: vi.fn(() => url), send: vi.fn(), getType: (): ReturnType<WebContents['getType']> => 'webview',
    executeJavaScript: vi.fn(async (_code: string): Promise<unknown> => ({ status: 'pending' })),
    loadURL: vi.fn(async (_url: string) => {}),
    sendInputEvent: vi.fn(),
    emit: vi.fn((_name: string | symbol, ..._args: unknown[]) => false),
  }
}

const asContents = (fake: ReturnType<typeof webContents>): WebContents => fake as Partial<WebContents> as WebContents

function fixture(initial: VibeDevIdentity = SIGNED_IN, answers: number[] = []) {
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
    ask: vi.fn(async (_options: MessagesDialogOptions) => queued.shift() ?? 1),
    readIdentity: vi.fn(async (): Promise<DesktopMessagesIdentityRead | undefined> =>
      ({ generation: 1, read: { identity, sequence: ++sequence } })),
    consentAvailable: vi.fn(async () => false),
    resolveConsent: vi.fn(async () => ({ status: 'failed' as const })),
    configure: vi.fn((_partition: string, _subject: string, _guests: MessagesSessionGuests) => {}),
    sameSession: vi.fn((contents: WebContents, partition: string) => sessions.get(contents) === partition),
    clear: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
    accountChanged: vi.fn(),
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

  it('reports the deployment chat site', () => {
    expect(fixture().messages.config()).toEqual({ chatUrl: 'https://chat.example.org/', communityRoomAlias: '#community:example.org' })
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
    await vi.waitFor(() => { expect(f.leases.has(lease)).toBe(false) })
    expect(f.host.accountChanged).toHaveBeenCalledOnce()
    f.messages.observe({ generation: 2, read: { identity: { kind: 'signed-in', subject: '8452', name: 'Renamed' }, sequence: 2 } })
    expect(f.host.accountChanged).toHaveBeenCalledOnce()
    f.messages.observe({ generation: 2, read: { identity: { kind: 'signed-out' }, sequence: 3 } })
    expect(f.host.accountChanged).toHaveBeenCalledTimes(2)
  })
})

describe('guest policy', () => {
  async function policy(f: ReturnType<typeof fixture>) {
    const { lease } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    return { lease, guest, decide: f.guests.reserve.mock.calls[0]![2] }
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

  it('opens outside links in the system browser after confirmation, one question at a time', async () => {
    const f = fixture(SIGNED_IN, [0, 1])
    const { guest, decide } = await policy(f)
    const target = guest as Partial<WebContents> as WebContents
    decide.open(target, 'https://docs.example.net/guide')
    decide.open(target, 'https://docs.example.net/other')
    await vi.waitFor(() => { expect(f.host.openExternal).toHaveBeenCalledExactlyOnceWith('https://docs.example.net/guide') })
    expect(f.host.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Open this link in your browser?',
      detail: 'https://docs.example.net/guide', buttons: ['Open in browser', 'Cancel'] }))
    decide.open(target, 'https://docs.example.net/declined')
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledTimes(2) })
    expect(f.host.openExternal).toHaveBeenCalledOnce()
    decide.open(target, `${CHAT}/#/room/!a:example.org`)
    decide.open(target, 'javascript:alert(1)')
    await vi.waitFor(() => { expect(guest.loadURL).toHaveBeenCalledExactlyOnceWith(`${CHAT}/#/room/!a:example.org`) })
    expect(f.host.ask).toHaveBeenCalledTimes(2)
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

  it('keeps everything when the person cancels or no account is signed in', async () => {
    const cancelled = fixture(SIGNED_IN, [1])
    await cancelled.messages.acquire(cancelled.owner)
    await expect(cancelled.messages.clearData(cancelled.owner)).resolves.toEqual({ cleared: false })
    expect(cancelled.leases.size).toBe(1)
    expect(cancelled.host.clear).not.toHaveBeenCalled()
    const signedOut = fixture({ kind: 'signed-out' })
    await expect(signedOut.messages.clearData(signedOut.owner)).resolves.toEqual({ cleared: false })
    expect(signedOut.host.ask).not.toHaveBeenCalled()
  })

  it('reports a partition that could not be cleared', async () => {
    const f = fixture(SIGNED_IN, [0, 0])
    f.host.clear.mockRejectedValueOnce(new AggregateError([new Error('busy')]))
    await expect(f.messages.clearData(f.owner)).resolves.toEqual({ cleared: false })
    expect(f.host.ask).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'Messages data could not be fully cleared. Try again.' }))
  })
})

describe('guest guard', () => {
  it('guards a new guest of a configured Messages partition before its element can reach it', async () => {
    const f = fixture()
    const early = webContents(7)
    f.messages.adopt(asContents(early))
    expect(isGuardedGuest(early)).toBe(false)
    const { partition } = await f.messages.acquire(f.owner)
    const chat = webContents(8)
    const browser = webContents(9)
    const window = { ...webContents(10), getType: (): ReturnType<WebContents['getType']> => 'window' }
    f.sessions.set(chat, partition)
    f.sessions.set(browser, 'persist:workspace')
    f.sessions.set(window, partition)
    for (const contents of [early, chat, browser, window]) f.messages.adopt(asContents(contents))
    expect([early, chat, browser, window].map(contents => isGuardedGuest(contents))).toEqual([false, true, false, false])
    expect(() => chat.executeJavaScript('document.cookie')).toThrow('desktop messages: executeJavaScript is not available for the chat')
  })

  it('keeps its own support and sign-out calls on a guarded guest', async () => {
    const f = fixture(SIGNED_IN, [0])
    const { lease, partition } = await f.messages.acquire(f.owner)
    const guest = f.attach(lease)
    const { executeJavaScript, loadURL } = guest
    f.sessions.set(guest, partition)
    f.messages.adopt(asContents(guest))
    expect(isGuardedGuest(guest)).toBe(true)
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
    installDesktopMessagesIpc({ handle: (channel, handler) => { handlers.set(channel, handler) } }, f.messages, sender)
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
  })
})
