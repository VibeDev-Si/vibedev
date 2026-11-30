/** A Messages partition: request filtering, Matrix identity checks, media, clipboard and screen permissions, and downloads. */
import type { Session, WebContents, WebFrameMain } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import type { MessagesDialogOptions } from '../src/messages-consent.ts'
import type { SharePickerRequest } from '../src/messages-share-picker.ts'
import type { MessagesShareSource } from '../src/messages-sources.ts'
import {
  clearMessagesPartition,
  configureMessagesSession,
  messagesWhoami,
  type MessagesPartitionSession,
  type MessagesSessionHost,
  type MessagesWhoami,
} from '../src/messages-session.ts'

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
  supportPath: '/api/support/room',
  integrationsOrigin: 'https://integrations.example.org',
  rtc: { jwtServiceUrl: 'https://matrix.example.org/livekit/jwt', sfuUrl: 'wss://matrix.example.org/livekit/sfu' },
})
const CHAT = 'https://chat.example.org'
const CALL = `${CHAT}/widgets/element-call/#?userId=@example_8451:example.org&roomId=!r:example.org`
const MATRIX = 'https://matrix.example.org'
const TOKEN = 'Bearer syt_example_token'
/** What the shell offers by default: one screen and one window, already filtered (messages-sources.ts). */
const SOURCES: readonly MessagesShareSource[] = [
  { id: 'screen:0:0', name: 'Entire screen', kind: 'screen', thumbnail: 'data:image/png;base64,AA==' },
  { id: 'window:7:0', name: 'Editor window', kind: 'window', thumbnail: 'data:image/png;base64,AQ==' },
]

type SendDetails = Electron.OnBeforeSendHeadersListenerDetails
type PermissionRequest = NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>
type DisplayRequest = Parameters<NonNullable<Parameters<Session['setDisplayMediaRequestHandler']>[0]>>[0]

/** @param frame - a fixture frame. @returns it, reporting `framesInSubtree` as WebFrameMain does: itself and every descendant. */
function withSubtree(frame: WebFrameMain): WebFrameMain {
  Object.defineProperty(frame, 'framesInSubtree', { get: () => [frame, ...frame.frames.flatMap(child => child.framesInSubtree)] })
  return frame
}

function contents(id: number, url = `${CHAT}/#/home`) {
  // The main frame and its direct child frames, as WebFrameMain reports them; frame tree node ids are unique.
  const frame = withSubtree(({ detached: false, parent: null, url, origin: new URL(url).origin, frameTreeNodeId: id * 1000,
    frames: [] as WebFrameMain[] }) as Partial<WebFrameMain> as WebFrameMain)
  // `crashed` stands for what isCrashed() reports; Electron updates it only after the renderer's end is noticed. A
  // destroyed guest throws on getURL(), as Electron's does.
  const state = { crashed: false, destroyed: false }
  const crash = vi.fn()
  const close = vi.fn()
  const guest = { id, isDestroyed: () => state.destroyed,
    getURL: () => { if (state.destroyed) throw new Error('Object has been destroyed'); return url }, forcefullyCrashRenderer: crash,
    isCrashed: () => state.crashed, close, mainFrame: frame } as Partial<WebContents> as WebContents
  return { id, frame, guest, crash, close, state }
}

interface FixtureOptions {
  readonly whoami?: (authorization: string) => Promise<MessagesWhoami>
  readonly embeds?: readonly string[]
  readonly answers?: Array<number | undefined>
  readonly platform?: NodeJS.Platform
  /** The shell's dialog, in place of one that answers from `answers` at once. */
  readonly ask?: (options: MessagesDialogOptions) => Promise<number | undefined>
  readonly dialogOpen?: () => boolean
}

/** The shell's dialog as main.ts shows it: a new question replaces the open one, which then answers undefined. */
function shellDialog() {
  let open: { readonly resolve: (value: number | undefined) => void } | undefined
  const asked: string[] = []
  const ask = async (options: MessagesDialogOptions): Promise<number | undefined> => await new Promise<number | undefined>((resolve) => {
    open?.resolve(undefined)
    asked.push(options.message)
    open = { resolve }
  })
  const answer = (value: number | undefined): void => { const current = open; open = undefined; current?.resolve(value) }
  return { ask, answer, asked, isOpen: () => open !== undefined }
}
const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) })
/** A request as Electron reports it to the request filter: a GET with the fields a test names. */
const requestDetails = (fields: Pick<Electron.OnBeforeRequestListenerDetails, 'url' | 'resourceType'>
  & Partial<Pick<Electron.OnBeforeRequestListenerDetails, 'frame' | 'webContents'>>): Electron.OnBeforeRequestListenerDetails =>
  ({ id: 1, method: 'GET', referrer: '', timestamp: 0, uploadData: [], ...fields })

function fixture(options: FixtureOptions = {}) {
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
    getUserAgent: vi.fn(() => 'Mozilla/5.0 app-desktop/0.2.3 Electron/44.11.5'),
    setUserAgent: vi.fn<Session['setUserAgent']>(),
    registerPreloadScript: vi.fn<Session['registerPreloadScript']>(() => 'preload-1'),
    cookies: { get: vi.fn(async (_filter: Electron.CookiesGetFilter): Promise<Electron.Cookie[]> => []) },
  } satisfies MessagesPartitionSession
  const approved = new Set<number>()
  const guests = { approved: vi.fn((target: WebContents) => approved.has(target.id)), mismatch: vi.fn(),
    download: vi.fn((_target: WebContents, _opaque: boolean) => true), downloadDismissed: vi.fn() }
  const answers = [...options.answers ?? []]
  const frames = new Map<WebFrameMain, WebContents>()
  const host = {
    deployment,
    platform: options.platform ?? 'win32',
    whoami: vi.fn(options.whoami ?? (async () => ({ kind: 'user' as const, userId: '@example_8451:example.org' }))),
    // An undefined answer is a question nobody answered (replaced, closed by an update, no window); it stays undefined.
    ask: vi.fn(options.ask ?? (async (_options: MessagesDialogOptions) => answers.length > 0 ? answers.shift() : 1)),
    dialogOpen: vi.fn(options.dialogOpen ?? (() => false)),
    locale: () => resolveDesktopLocale('en'),
    sources: vi.fn(async (): Promise<readonly MessagesShareSource[]> => SOURCES),
    // The picker window: picks the first offered source unless a test says otherwise.
    pickShareSource: vi.fn(async (request: SharePickerRequest): Promise<string | undefined> => request.sources[0]?.id),
    systemAccess: vi.fn(async () => true),
    contentsOf: (frame: WebFrameMain) => frames.get(frame),
    contentsById: vi.fn((): WebContents | undefined => undefined),
    embeds: vi.fn(() => new Set(options.embeds ?? [])),
    guestPreload: 'C:/app/lib/preload-messages-guest.cjs',
  } satisfies MessagesSessionHost
  configureMessagesSession(partition, '8451', guests, host)
  const beforeRequest = partition.webRequest.onBeforeRequest.mock.calls[0]![0]
  const beforeSend = partition.webRequest.onBeforeSendHeaders.mock.calls[0]![0]
  const request = partition.setPermissionRequestHandler.mock.calls[0]![0]!
  const check = partition.setPermissionCheckHandler.mock.calls[0]![0]!
  const display = partition.setDisplayMediaRequestHandler.mock.calls[0]![0]!
  const download = partition.on.mock.calls[0]![1]
  const explanation = partition.protocol.handle.mock.calls[0]!
  const add = (id: number, url?: string) => {
    const created = contents(id, url)
    approved.add(id)
    frames.set(created.frame, created.guest)
    return created
  }
  const send = (details: Partial<SendDetails>) => new Promise<Electron.BeforeSendResponse>((resolve) => {
    beforeSend({ method: 'GET', requestHeaders: {}, ...details } as SendDetails, resolve)
  })
  const answer = (url: string, resourceType: string) => new Promise<Electron.CallbackResponse>((resolve) => {
    beforeRequest({ url, resourceType } as Electron.OnBeforeRequestListenerDetails, resolve)
  })
  const permission = (target: WebContents, name: Parameters<PermissionRequest>[1], details: Parameters<PermissionRequest>[3]) =>
    new Promise<boolean>((resolve) => { request(target, name, resolve, details) })
  /** @param url - a request. @param resourceType - its kind. @param frame - the frame that sends it. */
  const answerFrom = (url: string, resourceType: string, frame: WebFrameMain) => new Promise<Electron.CallbackResponse>((resolve) => {
    beforeRequest({ url, resourceType, frame } as unknown as Electron.OnBeforeRequestListenerDetails, resolve)
  })
  let nextNode = 1
  /**
   * A frame navigating to a URL, as Electron reports it to the request filter: the frame itself, under its parent.
   * @param guest - a guest added with add().
   * @param url - where the frame navigates.
   * @param parent - the frame it is in; the guest's main frame by default.
   * @returns the frame and what the request filter answered for its navigation.
   */
  const navigate = async (guest: WebContents, url: string, parent = guest.mainFrame) => {
    const frame = withSubtree(({ detached: false, parent, url, origin: new URL(url).origin, frameTreeNodeId: nextNode++,
      frames: [] as WebFrameMain[] }) as Partial<WebFrameMain> as WebFrameMain)
    parent.frames.push(frame)
    frames.set(frame, guest)
    const answer = await new Promise<Electron.CallbackResponse>((resolve) => {
      beforeRequest({ url, resourceType: 'subFrame', frame } as unknown as Electron.OnBeforeRequestListenerDetails, resolve)
    })
    return { frame, answer }
  }
  /** @param frame - a frame the frame tree does not list. @param guest - the guest it belongs to. */
  const adopt = (frame: WebFrameMain, guest: WebContents) => { frames.set(frame, guest) }
  /** @param guest - a guest added with add(). @param url - URL of a subframe of its main frame. @returns the subframe, loaded. */
  const subframe = async (guest: WebContents, url: string) => (await navigate(guest, url)).frame
  return { partition, guests, host, add, send, answer, answerFrom, navigate, subframe, adopt, permission, beforeRequest, check, display,
    download, approved, explanation }
}

describe('partition setup', () => {
  it('marks the user agent and registers the guest preload for the chat site\'s main frames only', () => {
    const f = fixture()
    expect(f.partition.setUserAgent).toHaveBeenCalledExactlyOnceWith('Mozilla/5.0 app-desktop/0.2.3 Electron/44.11.5 VibeDevMessages/1')
    // Not the blank lease page, the homeserver's sign-in pages or an account page (matchOriginAsFallback stays off).
    expect(f.partition.registerPreloadScript).toHaveBeenCalledExactlyOnceWith({ type: 'frame', filePath: 'C:/app/lib/preload-messages-guest.cjs',
      matches: ['https://chat.example.org/*'] })
  })
})

describe('requests', () => {
  it('cancels requests outside the deployment', () => {
    const f = fixture()
    const cancel = (url: string, resourceType: string) => new Promise<boolean | undefined>((resolve) => {
      f.beforeRequest({ url, resourceType } as Electron.OnBeforeRequestListenerDetails, (response) => { resolve(response.cancel) })
    })
    return Promise.all([
      expect(cancel(`${MATRIX}/_matrix/client/v3/sync`, 'xhr')).resolves.toBe(false),
      expect(cancel('https://tracker.example.net/x.js', 'script')).resolves.toBe(true),
      expect(cancel('https://account.example.org/login', 'mainFrame')).resolves.toBe(false),
      expect(cancel('https://tracker.example.net/', 'mainFrame')).resolves.toBe(true),
      expect(cancel(`${CHAT}/usercontent/`, 'subFrame')).resolves.toBe(false),
    ])
  })

  it('cancels a worker\'s frameless requests for the explanation scheme, files and other origins, and admits same-origin blobs', async () => {
    const f = fixture()
    // A worker's requests reach the request filter without a frame; they get no exemption for it.
    const worker = (url: string) => new Promise<Electron.CallbackResponse>((resolve) => {
      f.beforeRequest(requestDetails({ url, resourceType: 'other', frame: null }), resolve)
    })
    for (const url of ['vibedev-embed://blocked/1', 'file:///C:/Windows/win.ini', 'blob:https://evil.example/5d0c3b9e-1f9a-4e9b-8a7c-0e6f1b2c3d4e',
      'https://matrix.example.org/livekit/jwt/sfu/get', 'wss://matrix.example.org/livekit/sfu/rtc/v1', 'http://127.0.0.1:3080/api/session']) {
      expect(await worker(url), url).toEqual({ cancel: true })
    }
    expect(await worker(`blob:${CHAT}/5d0c3b9e-1f9a-4e9b-8a7c-0e6f1b2c3d4e`)).toEqual({ cancel: false })
  })

  it('never adds the desktop Host\'s session cookie, which belongs to the application window, and cancels the Host itself', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    const call = await f.subframe(guest, CALL)
    // Host authentication v5: the shell sends dsh-desktop-session only from the default session's own handlers.
    const answers = await Promise.all([
      f.send({ url: `${CHAT}/config.json`, webContents: guest }),
      f.send({ url: `${MATRIX}/_matrix/client/versions`, webContents: guest }),
      f.send({ url: 'https://integrations.example.org/api', webContents: guest, requestHeaders: { Cookie: 'im=1' } }),
      f.send({ url: 'https://account.example.org/chat-consent', webContents: guest }),
      f.send({ url: 'https://matrix.example.org/livekit/sfu/rtc/validate?access_token=lk', webContents: guest, frame: call }),
      f.send({ url: 'http://127.0.0.1:3080/api/session', webContents: guest }),
    ])
    for (const answer of answers) expect(JSON.stringify(answer)).not.toContain('dsh-desktop-session')
    for (const [url, type] of [['http://127.0.0.1:3080/', 'mainFrame'], ['http://127.0.0.1:3080/', 'subFrame'],
      ['ws://127.0.0.1:3080/api/remote.mux', 'webSocket'], ['http://127.0.0.1:3080/api/session', 'xhr']] as const) {
      const answer = await f.answer(url, type)
      expect(answer, `${type} ${url}`).not.toEqual({ cancel: false })
      expect(answer, `${type} ${url}`).not.toHaveProperty('requestHeaders')
    }
    // The partition only reads its cookie jar, for the integrations site; it has no way to write one.
    expect(Object.keys(f.partition.cookies)).toEqual(['get'])
  })

  it('shows the explanation page in a frame that asks for another site, an account page included', async () => {
    const f = fixture()
    // A frame inside the chat never shows an account page, the authorization page included.
    const issued = /^vibedev-embed:\/\/blocked\/[0-9a-f-]{36}$/u
    const account = await f.answer('https://account.example.org/chat-consent?request=x', 'subFrame')
    expect(account.redirectURL).toMatch(issued)
    const widget = await f.answer('https://widget.example.net/app?id=1', 'subFrame')
    expect(widget.redirectURL).toMatch(issued)
    expect(await f.answer('vibedev-embed://blocked/x', 'subFrame')).toEqual({ cancel: false })
    // Only frames get the explanation; anything else from another site is refused.
    expect(await f.answer('https://widget.example.net/app.js', 'script')).toEqual({ cancel: true })
    expect(await f.answer('ftp://files.example.net/', 'subFrame')).toEqual({ cancel: true })
    expect(f.explanation[0]).toBe('vibedev-embed')
    const page = await f.explanation[1](new Request(widget.redirectURL!))
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(await page.text()).toContain('href="https://widget.example.net/app?id=1" target="_blank" rel="noopener noreferrer"')
    // The account page gets no link; a page the shell did not issue does not exist.
    expect(await (await f.explanation[1](new Request(account.redirectURL!))).text()).not.toContain('<a ')
    expect((await f.explanation[1](new Request('vibedev-embed://blocked/00000000-0000-4000-8000-000000000000'))).status).toBe(404)
  })

  it('admits the integrations site and the trusted embed origins as frames and resources, never as the chat document', async () => {
    const f = fixture({ embeds: ['https://player.example.com'] })
    for (const origin of ['https://integrations.example.org', 'https://player.example.com']) {
      expect(await f.answer(`${origin}/`, 'subFrame')).toEqual({ cancel: false })
      expect(await f.answer(`${origin}/api/session`, 'xhr')).toEqual({ cancel: false })
      expect(await f.answer(`${origin}/`, 'mainFrame')).toEqual({ cancel: true })
    }
    expect(await f.answer('https://other.example.com/', 'subFrame')).toHaveProperty('redirectURL')
  })

  it('refuses a request whose verification failed instead of leaving it waiting', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const f = fixture()
      const { guest } = f.add(1)
      f.host.whoami.mockRejectedValueOnce(new Error('verification crashed'))
      await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: guest, requestHeaders: { Authorization: TOKEN } }))
        .resolves.toEqual({ cancel: true })
      expect(error).toHaveBeenCalledWith('desktop messages: verifying a chat token failed', expect.any(Error))
      // The failed answer is forgotten, so the next request verifies the token again.
      await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: guest, requestHeaders: { Authorization: TOKEN } }))
        .resolves.toEqual({ cancel: false })
      expect(f.host.whoami).toHaveBeenCalledTimes(2)
    } finally { error.mockRestore() }
  })

  it('verifies a guest token once, passes a match and reports a mismatch without sending it', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    const headers = { Authorization: TOKEN }
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: guest, requestHeaders: headers })).resolves.toEqual({ cancel: false })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/rooms`, webContents: guest, requestHeaders: headers })).resolves.toEqual({ cancel: false })
    expect(f.host.whoami).toHaveBeenCalledExactlyOnceWith(TOKEN)
    f.host.whoami.mockResolvedValueOnce({ kind: 'user', userId: '@someone_else:example.org' })
    await expect(f.send({ url: `${CHAT}/api/support/room`, webContents: guest, requestHeaders: { authorization: 'Bearer other' } })).resolves.toEqual({ cancel: true })
    expect(f.guests.mismatch).toHaveBeenCalledExactlyOnceWith(guest)
  })

  it('lets a rejected token reach the homeserver and asks again for the next request', async () => {
    const f = fixture({ whoami: async () => ({ kind: 'unauthorized' }) })
    const { guest } = f.add(1)
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: guest, requestHeaders: { Authorization: TOKEN } })).resolves.toEqual({ cancel: false })
    }
    expect(f.host.whoami).toHaveBeenCalledTimes(2)
    expect(f.guests.mismatch).not.toHaveBeenCalled()
  })

  it('refuses a token it could not verify and verifies it again later', async () => {
    const f = fixture({ whoami: async () => ({ kind: 'unavailable' }) })
    const { guest } = f.add(1)
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: guest, requestHeaders: { Authorization: TOKEN } })).resolves.toEqual({ cancel: true })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: guest, requestHeaders: { Authorization: TOKEN } })).resolves.toEqual({ cancel: true })
    expect(f.host.whoami).toHaveBeenCalledTimes(2)
  })

  it('admits the service worker media reads with a verified token and nothing else without a document', async () => {
    const f = fixture()
    const headers = { Authorization: TOKEN }
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v1/media/download/example.org/abc`, requestHeaders: headers })).resolves.toEqual({ cancel: false })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/versions`, requestHeaders: headers })).resolves.toEqual({ cancel: false })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, requestHeaders: headers })).resolves.toEqual({ cancel: true })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v1/media/download/example.org/abc`, method: 'POST', requestHeaders: headers })).resolves.toEqual({ cancel: true })
    expect(f.guests.mismatch).not.toHaveBeenCalled()
  })

  it('passes logout and token-free requests, and refuses query tokens, other guests and malformed headers', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    const stranger = contents(2).guest
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/logout`, webContents: stranger, requestHeaders: { Authorization: TOKEN } })).resolves.toEqual({})
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/login`, webContents: guest })).resolves.toEqual({})
    await expect(f.send({ url: `${CHAT}/config.json`, webContents: stranger, requestHeaders: { Authorization: TOKEN } })).resolves.toEqual({})
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync?access_token=x`, webContents: guest })).resolves.toEqual({ cancel: true })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: stranger, requestHeaders: { Authorization: TOKEN } })).resolves.toEqual({ cancel: true })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync`, webContents: guest, requestHeaders: { Authorization: 'Basic abc' } })).resolves.toEqual({ cancel: true })
    expect(f.host.whoami).not.toHaveBeenCalled()
  })
})

describe('media permissions', () => {
  const media = (mediaTypes: Array<'audio' | 'video'>, url = `${CHAT}/#/room/x`) => ({ isMainFrame: true, requestingUrl: url, mediaTypes })

  it('asks once per guest for a device combination and asks again after a refusal', async () => {
    const f = fixture({ answers: [0, 1, 0] })
    const { guest } = f.add(1)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(true)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledTimes(1)
    expect(f.host.ask.mock.calls[0]![0]).toEqual(expect.objectContaining({ message: 'Allow Messages to use your microphone?',
      detail: 'Requested by chat.example.org.', buttons: ['Allow', 'Cancel'], cancelId: 1 }))
    await expect(f.permission(guest, 'media', media(['audio', 'video']))).resolves.toBe(false)
    await expect(f.permission(guest, 'media', media(['audio', 'video']))).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledTimes(3)
  })

  it('answers no to a guest destroyed while its question was open, and refuses at once what a destroyed guest asks', async () => {
    const f = fixture()
    const chat = f.add(1)
    const question = Promise.withResolvers<number>()
    f.host.ask.mockImplementationOnce(async () => await question.promise)
    const asked = f.permission(chat.guest, 'media', { isMainFrame: true, requestingUrl: `${CHAT}/#/room/x`, mediaTypes: ['audio'] })
    await vi.waitFor(() => { expect(f.host.ask).toHaveBeenCalledOnce() })
    chat.state.destroyed = true
    question.resolve(0)
    await expect(asked).resolves.toBe(false)
    // The call page alike.
    const g = fixture()
    const other = g.add(2)
    await g.subframe(other.guest, CALL)
    const callQuestion = Promise.withResolvers<number>()
    g.host.ask.mockImplementationOnce(async () => await callQuestion.promise)
    const callAsked = g.permission(other.guest, 'media', { isMainFrame: false, requestingUrl: CALL, mediaTypes: ['video'] })
    await vi.waitFor(() => { expect(g.host.ask).toHaveBeenCalledOnce() })
    other.state.destroyed = true
    callQuestion.resolve(0)
    await expect(callAsked).resolves.toBe(false)
    // A pointer lock or any other request of a destroyed guest is refused without a question.
    for (const name of ['pointerLock', 'media', 'notifications', 'speaker-selection'] as const) {
      await expect(g.permission(other.guest, name, { isMainFrame: name !== 'speaker-selection', requestingUrl: `${CHAT}/`, mediaTypes: ['audio'] }), name)
        .resolves.toBe(false)
    }
    expect(g.host.ask).toHaveBeenCalledOnce()
  })

  it('refuses other permissions, frames, documents and guests without asking', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    await expect(f.permission(guest, 'geolocation', { isMainFrame: true, requestingUrl: `${CHAT}/` })).resolves.toBe(false)
    await expect(f.permission(guest, 'media', { ...media(['audio']), isMainFrame: false })).resolves.toBe(false)
    await expect(f.permission(guest, 'media', media(['audio'], 'https://account.example.org/login'))).resolves.toBe(false)
    await expect(f.permission(contents(2).guest, 'media', media(['audio']))).resolves.toBe(false)
    await expect(f.permission(guest, 'media', { isMainFrame: true, requestingUrl: `${CHAT}/` })).resolves.toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('gives the integrations site and trusted embeds no device, clipboard or other permission', async () => {
    const f = fixture({ answers: [0, 0, 0], embeds: ['https://player.example.com'] })
    const { guest } = f.add(1)
    for (const origin of ['https://integrations.example.org', 'https://player.example.com']) {
      await expect(f.permission(guest, 'media', { ...media(['audio', 'video'], `${origin}/`), isMainFrame: false })).resolves.toBe(false)
      await expect(f.permission(guest, 'clipboard-sanitized-write', { isMainFrame: false, requestingUrl: `${origin}/` })).resolves.toBe(false)
      expect(f.check(guest, 'media', origin, { isMainFrame: false, requestingUrl: `${origin}/` })).toBe(false)
    }
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('lets only the Element document of a current guest show notifications', async () => {
    const f = fixture({ embeds: ['https://player.example.com'] })
    const { guest } = f.add(1)
    await expect(f.permission(guest, 'notifications', { isMainFrame: true, requestingUrl: `${CHAT}/#/room/x` })).resolves.toBe(true)
    expect(f.check(guest, 'notifications', CHAT, { isMainFrame: true, requestingUrl: `${CHAT}/` })).toBe(true)
    // Frames inside the chat, other documents and other guests never do.
    for (const url of ['https://integrations.example.org/', 'https://player.example.com/', `${CHAT}/usercontent/`]) {
      await expect(f.permission(guest, 'notifications', { isMainFrame: false, requestingUrl: url })).resolves.toBe(false)
      expect(f.check(guest, 'notifications', new URL(url).origin, { isMainFrame: false, requestingUrl: url })).toBe(false)
    }
    await expect(f.permission(guest, 'notifications', { isMainFrame: true, requestingUrl: 'https://account.example.org/login' })).resolves.toBe(false)
    await expect(f.permission(contents(2).guest, 'notifications', { isMainFrame: true, requestingUrl: `${CHAT}/` })).resolves.toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('requires macOS authorization for each device after the person allows it', async () => {
    const f = fixture({ answers: [0], platform: 'darwin' })
    const { guest } = f.add(1)
    f.host.systemAccess.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(f.permission(guest, 'media', media(['audio', 'video']))).resolves.toBe(false)
    expect(f.host.systemAccess.mock.calls).toEqual([['microphone'], ['camera']])
  })

  it('lets only the Element document of a current guest write the clipboard and never read it', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    const chat = { isMainFrame: true, requestingUrl: `${CHAT}/#/room/x` }
    // Electron 44 asks for this permission on navigator.clipboard.writeText, which Element's copy buttons use.
    await expect(f.permission(guest, 'clipboard-sanitized-write', chat)).resolves.toBe(true)
    await expect(f.permission(guest, 'clipboard-read', chat)).resolves.toBe(false)
    await expect(f.permission(guest, 'clipboard-sanitized-write', { ...chat, isMainFrame: false })).resolves.toBe(false)
    await expect(f.permission(guest, 'clipboard-sanitized-write', { isMainFrame: true, requestingUrl: 'https://account.example.org/chat-consent' }))
      .resolves.toBe(false)
    await expect(f.permission(guest, 'clipboard-sanitized-write', { isMainFrame: true, requestingUrl: `${MATRIX}/_matrix/client/v3/login` }))
      .resolves.toBe(false)
    // The guest's committed document decides too: an account page in a current guest writes nothing.
    await expect(f.permission(f.add(2, 'https://account.example.org/chat-consent').guest, 'clipboard-sanitized-write', chat)).resolves.toBe(false)
    await expect(f.permission(contents(3).guest, 'clipboard-sanitized-write', chat)).resolves.toBe(false)
    expect(f.check(guest, 'clipboard-sanitized-write', CHAT, { isMainFrame: true })).toBe(true)
    expect(f.check(guest, 'clipboard-read', CHAT, { isMainFrame: true })).toBe(false)
    expect(f.check(guest, 'clipboard-sanitized-write', CHAT, { isMainFrame: false })).toBe(false)
    expect(f.check(guest, 'clipboard-sanitized-write', 'https://account.example.org', { isMainFrame: true })).toBe(false)
    // A released lease takes the permission with it.
    f.approved.delete(guest.id)
    await expect(f.permission(guest, 'clipboard-sanitized-write', chat)).resolves.toBe(false)
    expect(f.check(guest, 'clipboard-sanitized-write', CHAT, { isMainFrame: true })).toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('answers media checks only for the Element document of a current guest', () => {
    const f = fixture()
    const { guest } = f.add(1)
    expect(f.check(guest, 'media', CHAT, { isMainFrame: true })).toBe(true)
    expect(f.check(guest, 'media', 'https://account.example.org', { isMainFrame: true })).toBe(false)
    expect(f.check(guest, 'geolocation', CHAT, { isMainFrame: true })).toBe(false)
    expect(f.check(null, 'media', CHAT, { isMainFrame: true })).toBe(false)
  })
})

describe('Element Call', () => {
  const media = (mediaTypes: Array<'audio' | 'video'>, requestingUrl = CALL) => ({ isMainFrame: false, requestingUrl, mediaTypes })

  it('asks once for the call page\'s microphone and camera, as for the Element document', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'media', { ...media(['audio', 'video']), securityOrigin: `${CHAT}/` })).resolves.toBe(true)
    await expect(f.permission(guest, 'media', media(['audio', 'video']))).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Allow Messages to use your microphone and camera?',
      detail: 'Requested by chat.example.org.' }))
    expect(f.check(guest, 'media', CHAT, { isMainFrame: false, requestingUrl: CALL, securityOrigin: CHAT })).toBe(true)
  })

  it('gives no other frame a device, not the chat\'s other frames, the integrations site, trusted embeds or widgets', async () => {
    const f = fixture({ answers: [0, 0, 0, 0], embeds: ['https://player.example.com'] })
    const { guest } = f.add(1)
    for (const url of [`${CHAT}/usercontent/`, `${CHAT}/widgets/element-call-other/`, 'https://integrations.example.org/',
      'https://player.example.com/', 'https://matrix.example.org/hookshot/widgetapi/', 'https://other.example.org/widgets/element-call/']) {
      await f.subframe(guest, url)
      await expect(f.permission(guest, 'media', media(['audio'], url)), url).resolves.toBe(false)
      await expect(f.permission(guest, 'media', { isMainFrame: false, requestingUrl: url, mediaTypes: [] }), url).resolves.toBe(false)
      expect(f.check(guest, 'media', new URL(url).origin, { isMainFrame: false, requestingUrl: url }), url).toBe(false)
    }
    // Speaker selection, the screen wake lock and clipboard writes are the call page's alone; no notifications.
    for (const name of ['speaker-selection', 'screen-wake-lock', 'clipboard-sanitized-write'] as const) {
      await expect(f.permission(guest, name, { isMainFrame: false, requestingUrl: `${CHAT}/usercontent/` }), name).resolves.toBe(false)
      await expect(f.permission(guest, name, { isMainFrame: false, requestingUrl: 'https://player.example.com/' }), name).resolves.toBe(false)
    }
    await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'speaker-selection', { isMainFrame: true, requestingUrl: `${CHAT}/` })).resolves.toBe(false)
    await expect(f.permission(guest, 'notifications', { isMainFrame: false, requestingUrl: CALL })).resolves.toBe(false)
    await expect(f.permission(guest, 'media', { ...media(['audio']), isMainFrame: true })).resolves.toBe(false)
    // A request whose origin is not the chat's is no call page's.
    await expect(f.permission(guest, 'media', { ...media(['audio']), securityOrigin: 'https://player.example.com' })).resolves.toBe(false)
    // Another guest, or a guest whose main frame left the Element document, gets nothing either.
    await expect(f.permission(contents(2).guest, 'media', media(['audio']))).resolves.toBe(false)
    const moved = f.add(3, 'https://account.example.org/login')
    await expect(f.permission(moved.guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('takes no frame for the call page that only claims its URL: nested in an embed, or rewritten by the history API', async () => {
    const f = fixture({ answers: [0, 0] })
    const { guest } = f.add(1)
    // Inside an embed: the call page's navigation is cancelled, and nothing it asks for is granted.
    const embed = await f.subframe(guest, 'https://integrations.example.org/')
    const nested = await f.navigate(guest, CALL, embed)
    expect(nested.answer).toEqual({ cancel: true })
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc/v1', 'webSocket', nested.frame)).toEqual({ cancel: true })
    expect(await f.answerFrom('https://matrix.example.org/livekit/jwt/sfu/get', 'xhr', nested.frame)).toEqual({ cancel: true })
    // A frame of the chat that rewrote its URL to the call page's is not one that loaded it; with the real call page
    // present too, the request is ambiguous and refused.
    const spoof = await f.subframe(guest, `${CHAT}/usercontent/`)
    Object.assign(spoof, { url: CALL })
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc/v1', 'webSocket', spoof)).toEqual({ cancel: true })
    await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('forgets a frame that navigates away from the call page', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    const call = await f.subframe(guest, CALL)
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc/v1', 'webSocket', call)).toEqual({ cancel: false })
    await new Promise<Electron.CallbackResponse>((resolve) => {
      f.beforeRequest({ url: `${CHAT}/usercontent/`, resourceType: 'subFrame', frame: call } as unknown as Electron.OnBeforeRequestListenerDetails, resolve)
    })
    Object.assign(call, { url: CALL })
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc/v1', 'webSocket', call)).toEqual({ cancel: true })
  })

  it('changes nothing while no call page is loaded, as with Element Call switched off', async () => {
    const f = fixture({ answers: [0] })
    const { guest, frame: main } = f.add(1)
    const other = await f.subframe(guest, `${CHAT}/usercontent/`)
    for (const name of ['media', 'speaker-selection', 'screen-wake-lock'] as const) {
      await expect(f.permission(guest, name, { isMainFrame: false, requestingUrl: CALL, mediaTypes: ['audio'] }), name).resolves.toBe(false)
    }
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc/v1', 'webSocket', main)).toEqual({ cancel: true })
    expect(await f.answerFrom('https://matrix.example.org/livekit/jwt/sfu/get', 'xhr', other)).toEqual({ cancel: true })
    // The Element document keeps its own rules, and other homeserver requests pass as before.
    await expect(f.permission(guest, 'media', { isMainFrame: true, requestingUrl: `${CHAT}/#/room/x`, mediaTypes: ['audio'] })).resolves.toBe(true)
    expect(await f.answerFrom('https://matrix.example.org/_matrix/client/versions', 'xhr', main)).toEqual({ cancel: false })
  })

  it('gives the call page speaker selection, a screen wake lock and clipboard writes', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    for (const name of ['speaker-selection', 'screen-wake-lock', 'clipboard-sanitized-write'] as const) {
      await expect(f.permission(guest, name, { isMainFrame: false, requestingUrl: CALL }), name).resolves.toBe(true)
      expect(f.check(guest, name, CHAT, { isMainFrame: false, requestingUrl: CALL }), name).toBe(true)
    }
    // Without the page's URL nothing is known to be the call page.
    expect(f.check(guest, 'media', CHAT, { isMainFrame: false })).toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('lets only the call page reach the LiveKit services, at their exact paths, and refuses every other WebSocket', async () => {
    const f = fixture()
    const { guest, frame: main } = f.add(1)
    const call = await f.subframe(guest, CALL)
    const player = await f.subframe(guest, 'https://player.example.com/')
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc?access_token=x', 'webSocket', call)).toEqual({ cancel: false })
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc/v1?access_token=x', 'webSocket', call)).toEqual({ cancel: false })
    expect(await f.answerFrom('https://matrix.example.org/livekit/jwt/sfu/get', 'xhr', call)).toEqual({ cancel: false })
    expect(await f.answerFrom('https://matrix.example.org/livekit/sfu/rtc/validate', 'xhr', call)).toEqual({ cancel: false })
    expect(await f.answerFrom('https://matrix.example.org/livekit/sfu/rtc/v1/validate', 'xhr', call)).toEqual({ cancel: false })
    // The same services from any other frame, the Element document included, are refused.
    for (const from of [main, player]) {
      expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc', 'webSocket', from)).toEqual({ cancel: true })
      expect(await f.answerFrom('https://matrix.example.org/livekit/jwt/sfu/get', 'xhr', from)).toEqual({ cancel: true })
    }
    // Other paths, encoded ones included, and other WebSockets: refused.
    for (const url of ['wss://matrix.example.org/other', 'wss://other.example.org/socket', 'wss://matrix.example.org/livekit/sfu/rtc/x',
      'wss://matrix.example.org/livekit/sfu/..%2F..%2F_synapse/admin/x', 'wss://matrix.example.org/livekit/sfu/rtc%2Fv1']) {
      expect(await f.answerFrom(url, 'webSocket', call), url).toEqual({ cancel: true })
    }
    expect(await f.answer('wss://matrix.example.org/livekit/sfu/rtc', 'webSocket')).toEqual({ cancel: true })
    // LiveKit's /rtc/validate carries LiveKit's token in its query; only the call page may send it there, and a Matrix
    // token in a query stays refused everywhere, also below the SFU's path with an encoded traversal.
    const validate = 'https://matrix.example.org/livekit/sfu/rtc/validate?access_token=lk'
    await expect(f.send({ url: validate, webContents: guest, frame: call })).resolves.toEqual({})
    await expect(f.send({ url: validate, webContents: guest, frame: main })).resolves.toEqual({ cancel: true })
    await expect(f.send({ url: `${MATRIX}/_matrix/client/v3/sync?access_token=x`, webContents: guest, frame: call })).resolves.toEqual({ cancel: true })
    await expect(f.send({ url: 'https://matrix.example.org/livekit/sfu/..%2F..%2F_matrix/client/v3/sync?access_token=syt_x', webContents: guest,
      frame: call })).resolves.toEqual({ cancel: true })
    await expect(f.send({ url: validate, webContents: guest, frame: call, requestHeaders: { Authorization: TOKEN } }))
      .resolves.toEqual({ cancel: true })
  })

  it('asks the call page only for devices not allowed yet, once each, sharing an ask under way', async () => {
    const f = fixture({ answers: [0, 0] })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(true)
    await expect(f.permission(guest, 'media', media(['audio', 'video']))).resolves.toBe(true)
    await expect(f.permission(guest, 'media', media(['video']))).resolves.toBe(true)
    await expect(f.permission(guest, 'media', media(['audio', 'video']))).resolves.toBe(true)
    expect(f.host.ask.mock.calls.map(([options]) => options.message))
      .toEqual(['Allow Messages to use your microphone?', 'Allow Messages to use your camera?'])
    // Two requests at once, as Element Call's microphone and its microphone and camera: one question for both devices.
    const g = fixture({ answers: [0] })
    const other = g.add(2).guest
    await g.subframe(other, CALL)
    await expect(Promise.all([g.permission(other, 'media', media(['audio'])), g.permission(other, 'media', media(['audio', 'video']))]))
      .resolves.toEqual([true, true])
    expect(g.host.ask.mock.calls.map(([options]) => options.message)).toEqual(['Allow Messages to use your microphone and camera?'])
  })

  it('lets no device question replace another: a request made while one is open waits for its answer', async () => {
    const dialog = shellDialog()
    const f = fixture({ ask: dialog.ask, dialogOpen: dialog.isOpen })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    const microphone = f.permission(guest, 'media', media(['audio']))
    await vi.waitFor(() => { expect(dialog.asked).toEqual(['Allow Messages to use your microphone?']) })
    // Element Call asks for both while the microphone's question is open; that question stays up.
    const both = f.permission(guest, 'media', media(['audio', 'video']))
    await sleep(400)
    expect(dialog.asked).toEqual(['Allow Messages to use your microphone?'])
    dialog.answer(0)
    await expect(microphone).resolves.toBe(true)
    // Then the camera, which the microphone's answer did not cover.
    await vi.waitFor(() => { expect(dialog.asked).toEqual(['Allow Messages to use your microphone?', 'Allow Messages to use your camera?']) })
    dialog.answer(0)
    await expect(both).resolves.toBe(true)
  })

  it('shows a device question only once no other shell dialog is open', async () => {
    let open = true
    const f = fixture({ answers: [0], dialogOpen: () => open })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    const camera = f.permission(guest, 'media', media(['video']))
    await sleep(600)
    expect(f.host.ask).not.toHaveBeenCalled()
    open = false
    await expect(camera).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledOnce()
  })

  it('drops a question that waited behind another dialog while the chat page reloaded, instead of showing it stale', async () => {
    let open = true
    const asked: string[] = []
    const f = fixture({ ask: async (options: MessagesDialogOptions) => { asked.push(options.message); return 0 }, dialogOpen: () => open })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    const camera = f.permission(guest, 'media', media(['video']))
    await sleep(300)
    expect(asked).toEqual([])
    // The chat page reloads while the question waits for the other dialog: the guest's call approvals are dropped.
    await new Promise((resolve) => {
      f.beforeRequest(requestDetails({ url: `${CHAT}/#/home`, resourceType: 'mainFrame', webContents: guest }), resolve)
    })
    open = false
    // The old call page's request ends without a question; the new call page asks for itself.
    await expect(camera).resolves.toBe(false)
    await sleep(400)
    expect(asked).toEqual([])
    await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'media', media(['video']))).resolves.toBe(true)
    expect(asked).toEqual(['Allow Messages to use your camera?'])
  })

  it('stops asking a call page whose questions nobody answered three times in a row, until it loads anew', async () => {
    const f = fixture({ answers: [undefined, undefined, undefined, 0] })
    const { guest } = f.add(1)
    const call = await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'media', media(['video']))).resolves.toBe(false)
    expect(f.host.ask).toHaveBeenCalledTimes(3)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(f.host.ask).toHaveBeenCalledTimes(3)
    await new Promise<Electron.CallbackResponse>((resolve) => {
      f.beforeRequest({ url: CALL, resourceType: 'subFrame', frame: call } as unknown as Electron.OnBeforeRequestListenerDetails, resolve)
    })
    await expect(f.permission(guest, 'media', media(['video']))).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledTimes(4)
  })

  it('keeps the Element document\'s device question from replacing the call page\'s', async () => {
    const dialog = shellDialog()
    const f = fixture({ ask: dialog.ask, dialogOpen: dialog.isOpen })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    const call = f.permission(guest, 'media', media(['video']))
    await vi.waitFor(() => { expect(dialog.asked).toEqual(['Allow Messages to use your camera?']) })
    const recording = f.permission(guest, 'media', { isMainFrame: true, requestingUrl: `${CHAT}/#/room/x`, mediaTypes: ['audio'] })
    await sleep(400)
    expect(dialog.asked).toEqual(['Allow Messages to use your camera?'])
    dialog.answer(0)
    await expect(call).resolves.toBe(true)
    await vi.waitFor(() => { expect(dialog.asked).toHaveLength(2) })
    dialog.answer(0)
    await expect(recording).resolves.toBe(true)
  })

  it('does not ask again in the same call page for a refused device, until a call page loads anew', async () => {
    const f = fixture({ answers: [0, 1, 0, 0] })
    const { guest } = f.add(1)
    const call = await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(true)
    await expect(f.permission(guest, 'media', media(['audio', 'video']))).resolves.toBe(false)
    await expect(f.permission(guest, 'media', media(['video']))).resolves.toBe(false)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledTimes(2)
    // The same frame loading the call page again asks for the camera again.
    await new Promise<Electron.CallbackResponse>((resolve) => {
      f.beforeRequest(requestDetails({ url: CALL, resourceType: 'subFrame', frame: call }), resolve)
    })
    await expect(f.permission(guest, 'media', media(['video']))).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledTimes(3)
    // Joining again replaces the call page; the microphone stays allowed for the guest, a refusal stays with its frame.
    const g = fixture({ answers: [1, 0] })
    const other = g.add(2).guest
    const first = await g.subframe(other, CALL)
    await expect(g.permission(other, 'media', media(['audio']))).resolves.toBe(false)
    other.mainFrame.frames.splice(other.mainFrame.frames.indexOf(first), 1)
    await g.subframe(other, CALL)
    await expect(g.permission(other, 'media', media(['audio']))).resolves.toBe(true)
    expect(g.host.ask).toHaveBeenCalledTimes(2)
  })

  it('asks again for a device whose question nobody answered; only the person\'s Cancel is a refusal', async () => {
    const f = fixture({ answers: [undefined, 0, 1] })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    // Replaced by another shell dialog: asked again for the same request, whose answer then counts.
    await expect(f.permission(guest, 'media', media(['video']))).resolves.toBe(true)
    // The person's Cancel holds for the call page.
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(f.host.ask).toHaveBeenCalledTimes(3)
  })

  it('keeps the call page\'s approvals apart from the Element document\'s, and forgets them when the chat page reloads', async () => {
    const f = fixture({ answers: [0, 0, 0] })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(true)
    await expect(f.permission(guest, 'media', { isMainFrame: true, requestingUrl: `${CHAT}/#/room/x`, mediaTypes: ['audio'] })).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledTimes(2)
    await new Promise<Electron.CallbackResponse>((resolve) => {
      f.beforeRequest({ url: `${CHAT}/`, resourceType: 'mainFrame', webContents: guest } as unknown as Electron.OnBeforeRequestListenerDetails, resolve)
    })
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(true)
    expect(f.host.ask).toHaveBeenCalledTimes(3)
  })

  it('takes a remembered call frame whose origin is not the chat\'s for no call page', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    const call = await f.subframe(guest, CALL)
    Object.assign(call, { origin: 'null' })
    expect(await f.answerFrom('wss://matrix.example.org/livekit/sfu/rtc/v1', 'webSocket', call)).toEqual({ cancel: true })
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('finds a nested frame that rewrote its URL to the call page\'s', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    const outer = await f.subframe(guest, `${CHAT}/usercontent/`)
    const nested = (await f.navigate(guest, `${CHAT}/usercontent/inner`, outer)).frame
    Object.assign(nested, { url: CALL })
    await expect(f.permission(guest, 'media', media(['audio']))).resolves.toBe(false)
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('exempts from the query-token rule only the remembered call frame', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    const spoof = await f.subframe(guest, `${CHAT}/usercontent/`)
    Object.assign(spoof, { url: CALL })
    await expect(f.send({ url: 'https://matrix.example.org/livekit/sfu/rtc/validate?access_token=lk', webContents: guest, frame: spoof }))
      .resolves.toEqual({ cancel: true })
  })

  it('gives the screen picker only to the remembered call frame that asks, not to another frame with its URL', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    await f.subframe(guest, CALL)
    // A frame the tree does not list, with the call page's URL and origin, beside the real call page.
    const stray = withSubtree(({ detached: false, parent: guest.mainFrame, url: CALL, origin: CHAT, frameTreeNodeId: 999_999,
      frames: [] as WebFrameMain[] }) as Partial<WebFrameMain> as WebFrameMain)
    f.adopt(stray, guest)
    await expect(new Promise((resolve) => {
      f.display({ frame: stray, securityOrigin: CHAT, videoRequested: true, audioRequested: false, userGesture: true }, resolve)
    })).resolves.toEqual({})
  })

  it('shares a screen chosen in the picker with the call page, without system audio', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    const frame = await f.subframe(guest, CALL)
    const picked = Promise.withResolvers<unknown>()
    const respond = vi.fn((granted: boolean) => {
      if (granted) f.display({ frame, securityOrigin: CHAT, videoRequested: true, audioRequested: true, userGesture: true }, picked.resolve)
    })
    f.partition.setPermissionRequestHandler.mock.calls[0]![0]!(guest, 'media', respond, { isMainFrame: false, requestingUrl: CALL, mediaTypes: [] })
    expect(respond).toHaveBeenCalledExactlyOnceWith(true)
    await expect(picked.promise).resolves.toEqual({ video: { id: 'screen:0:0', name: 'Entire screen' } })
    // Another frame of the chat, or one nested in an embed, gets no picker.
    const other = await f.subframe(guest, `${CHAT}/usercontent/`)
    const embed = await f.subframe(guest, 'https://integrations.example.org/')
    const nested = (await f.navigate(guest, CALL, embed)).frame
    for (const candidate of [other, nested]) {
      await expect(new Promise((resolve) => {
        f.display({ frame: candidate, securityOrigin: CHAT, videoRequested: true, audioRequested: false, userGesture: true }, resolve)
      })).resolves.toEqual({})
    }
  })
})

describe('screen sharing', () => {
  const screen = (frame: WebFrameMain, userGesture = true): DisplayRequest =>
    ({ frame, securityOrigin: CHAT, videoRequested: true, audioRequested: true, userGesture })

  const pick = (f: ReturnType<typeof fixture>, request: DisplayRequest) =>
    new Promise<unknown>((resolve) => { f.display(request, resolve) })
  it('grants a display capture that continues into the picker inside the grant', async () => {
    const f = fixture()
    f.host.pickShareSource.mockResolvedValueOnce('window:7:0')
    const { guest, frame, crash } = f.add(1)
    const picked = Promise.withResolvers<Parameters<Parameters<typeof f.display>[1]>[0]>()
    const respond = vi.fn((granted: boolean) => { if (granted) f.display(screen(frame), picked.resolve) })
    f.partition.setPermissionRequestHandler.mock.calls[0]![0]!(guest, 'media', respond, { isMainFrame: true, requestingUrl: `${CHAT}/`, mediaTypes: [] })
    expect(respond).toHaveBeenCalledExactlyOnceWith(true)
    expect(crash).not.toHaveBeenCalled()
    await expect(picked.promise).resolves.toEqual({ video: { id: 'window:7:0', name: 'Editor window' } })
    // One picker with every offered source and the chat site; no shell dialog.
    expect(f.host.pickShareSource).toHaveBeenCalledOnce()
    expect(f.host.pickShareSource.mock.calls[0]![0]).toMatchObject({ site: 'chat.example.org', sources: SOURCES })
    expect(f.host.ask).not.toHaveBeenCalled()
  })

  it('shares the screen chosen in the picker', async () => {
    const f = fixture()
    const { frame } = f.add(1)
    await expect(pick(f, screen(frame))).resolves.toEqual({ video: { id: 'screen:0:0', name: 'Entire screen' } })
    expect(f.host.sources).toHaveBeenCalledOnce()
  })

  it('shares nothing when the picker is cancelled, closed or timed out, or answers with an id it was not offered', async () => {
    for (const answer of [undefined, 'window:99:0', 'screen:9:0']) {
      const f = fixture()
      f.host.pickShareSource.mockResolvedValueOnce(answer)
      await expect(pick(f, screen(f.add(1).frame))).resolves.toEqual({})
    }
  })

  it('asks the guest again after the source list and after the picker, and hands the picker that check', async () => {
    const gone = fixture()
    const sources = Promise.withResolvers<readonly MessagesShareSource[]>()
    gone.host.sources.mockReturnValueOnce(sources.promise)
    const leaving = pick(gone, screen(gone.add(1).frame))
    gone.approved.delete(1)
    sources.resolve(SOURCES)
    await expect(leaving).resolves.toEqual({})
    expect(gone.host.pickShareSource).not.toHaveBeenCalled()
    const released = fixture()
    const { frame } = released.add(1)
    released.host.pickShareSource.mockImplementationOnce(async (request) => {
      expect(request.current()).toBe(true)
      released.approved.delete(1)
      // The picker sees the guest leave (it closes itself, messages-share-picker.ts); an answer counts for nothing.
      expect(request.current()).toBe(false)
      return 'screen:0:0'
    })
    await expect(pick(released, screen(frame))).resolves.toEqual({})
  })

  it('offers no picker without sources', async () => {
    const f = fixture()
    f.host.sources.mockResolvedValueOnce([])
    await expect(pick(f, screen(f.add(1).frame))).resolves.toEqual({})
    expect(f.host.pickShareSource).not.toHaveBeenCalled()
  })

  it('shares nothing and reports it when listing the sources or the picker fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const listing = fixture()
      listing.host.sources.mockRejectedValueOnce(new Error('capturer failed'))
      await expect(pick(listing, screen(listing.add(1).frame))).resolves.toEqual({})
      const picker = fixture()
      picker.host.pickShareSource.mockRejectedValueOnce(new Error('window failed'))
      await expect(pick(picker, screen(picker.add(1).frame))).resolves.toEqual({})
      expect(error).toHaveBeenCalledTimes(2)
      expect(error.mock.calls.every(([message]) => message === 'desktop messages: screen picker failed')).toBe(true)
      // The guard is released: the next request gets a picker again.
      await expect(pick(picker, screen(picker.add(2).frame))).resolves.toEqual({ video: { id: 'screen:0:0', name: 'Entire screen' } })
    } finally { error.mockRestore() }
  })

  it.each(['media', 'display-capture'] as const)('ends and closes, within the handler, a guest whose %s grant bypassed the picker', (name) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const f = fixture()
      const { guest, crash, close } = f.add(1)
      const respond = vi.fn()
      // Electron reports the crash later on every platform, so isCrashed() is still false when the handler checks it.
      f.partition.setPermissionRequestHandler.mock.calls[0]![0]!(guest, name, respond,
        { isMainFrame: true, requestingUrl: `${CHAT}/`, ...name === 'media' ? { mediaTypes: [] } : {} })
      expect(respond).toHaveBeenCalledExactlyOnceWith(true)
      expect(crash).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false })
      expect(crash.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]!)
    } finally { error.mockRestore() }
  })

  it('leaves a guest whose crash Electron already reported', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const f = fixture({ platform: 'linux' })
      const { guest, crash, close, state } = f.add(1)
      crash.mockImplementationOnce(() => { state.crashed = true })
      f.partition.setPermissionRequestHandler.mock.calls[0]![0]!(guest, 'media', vi.fn(), { isMainFrame: true, requestingUrl: `${CHAT}/`, mediaTypes: [] })
      expect(crash).toHaveBeenCalledOnce()
      expect(close).not.toHaveBeenCalled()
    } finally { error.mockRestore() }
  })

  it('refuses requests without a gesture or video, from other frames, and while a picker is open', async () => {
    const f = fixture()
    const { frame } = f.add(1)
    const denied = (request: DisplayRequest) => new Promise<unknown>((resolve) => { f.display(request, resolve) })
    await expect(denied(screen(frame, false))).resolves.toEqual({})
    await expect(denied({ ...screen(frame), videoRequested: false })).resolves.toEqual({})
    await expect(denied({ ...screen(frame), frame: null })).resolves.toEqual({})
    await expect(denied({ ...screen(frame), securityOrigin: 'https://account.example.org' })).resolves.toEqual({})
    expect(f.host.sources).not.toHaveBeenCalled()
    const sources = Promise.withResolvers<readonly MessagesShareSource[]>()
    f.host.sources.mockReturnValueOnce(sources.promise)
    const first = denied(screen(frame))
    await expect(denied(screen(frame))).resolves.toEqual({})
    sources.resolve([])
    await expect(first).resolves.toEqual({})
    // Also while the picker window is open, which answers later: a second request is refused, the picker shown once.
    const answer = Promise.withResolvers<string | undefined>()
    f.host.pickShareSource.mockReturnValueOnce(answer.promise)
    const open = denied(screen(frame))
    await vi.waitFor(() => { expect(f.host.pickShareSource).toHaveBeenCalledOnce() })
    await expect(denied(screen(frame))).resolves.toEqual({})
    // And the screen-capture permission is refused while it is open.
    await expect(f.permission(f.add(2).guest, 'display-capture', { isMainFrame: true, requestingUrl: `${CHAT}/` })).resolves.toBe(false)
    answer.resolve(undefined)
    await expect(open).resolves.toEqual({})
    expect(f.host.pickShareSource).toHaveBeenCalledOnce()
  })
})

describe('downloads and partition data', () => {
  it('sends no cookie to the integrations site when the cookie store does not answer within 1.5 seconds', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      const { guest } = f.add(1)
      f.partition.cookies.get.mockReturnValueOnce(new Promise<Electron.Cookie[]>(() => {}))
      const answer = f.send({ url: 'https://integrations.example.org/api', webContents: guest, requestHeaders: { Cookie: 'im=1', Accept: '*/*' } })
      await vi.advanceTimersByTimeAsync(1_499)
      const pending = vi.fn()
      void answer.then(pending)
      await vi.advanceTimersByTimeAsync(0)
      expect(pending).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(answer).resolves.toEqual({ requestHeaders: { Accept: '*/*' } })
    } finally { vi.useRealTimers() }
  })

  /** A download item whose 'done' and 'updated' listeners the test can call. */
  function item(url: string, savePath = '') {
    const listeners = new Map<string, (...args: unknown[]) => void>()
    return {
      getURL: () => url, getFilename: () => '../report.pdf', setSaveDialogOptions: vi.fn(), getSavePath: vi.fn(() => savePath),
      on: vi.fn((name: string, listener: (...args: unknown[]) => void) => { listeners.set(name, listener) }),
      once: vi.fn((name: string, listener: (...args: unknown[]) => void) => { listeners.set(name, listener) }),
      off: vi.fn((name: string) => { listeners.delete(name) }),
      done: (state: string) => { listeners.get('done')?.({}, state) },
      updated: () => { listeners.get('updated')?.({}, 'progressing') },
    }
  }
  function downloads(f: ReturnType<typeof fixture>) {
    type Prevented = Electron.Event & { preventDefault: ReturnType<typeof vi.fn> }
    const event = () => ({ preventDefault: vi.fn() }) as Partial<Electron.Event> as Prevented
    return (value: ReturnType<typeof item>, target: WebContents): boolean => {
      const e = event()
      f.download(e, value as unknown as Electron.DownloadItem, target)
      return e.preventDefault.mock.calls.length === 0
    }
  }

  it('saves downloads of the Element document through a dialog and cancels others', () => {
    const f = fixture()
    const { guest } = f.add(1)
    const download = downloads(f)
    const allowed = item(`${MATRIX}/_matrix/client/v1/media/download/example.org/abc`)
    expect(download(allowed, guest)).toBe(true)
    expect(allowed.setSaveDialogOptions).toHaveBeenCalledWith({ defaultPath: 'report.pdf' })
    allowed.done('completed')
    expect(download(item('https://tracker.example.net/x'), guest)).toBe(false)
    expect(download(item(`${MATRIX}/_matrix/client/v1/media/download/example.org/abc`), contents(2).guest)).toBe(false)
    // Element makes no data: download.
    expect(download(item('data:text/plain,hello'), guest)).toBe(false)
  })

  it('lets a download start only when the controller allows it, and reports every dismissed save dialog', () => {
    const f = fixture()
    const { guest } = f.add(1)
    const download = downloads(f)
    // Element's attachment frame: allowed after the person's click in the Element document (the controller decides).
    const attachment = item('blob:null/0b6c1f0e-1d7e-4f1f-9d1c-2f0f7a0b2c3d')
    expect(download(attachment, guest)).toBe(true)
    expect(f.guests.download).toHaveBeenCalledExactlyOnceWith(guest, true)
    expect(attachment.setSaveDialogOptions).toHaveBeenCalledWith({ defaultPath: 'report.pdf' })
    // The person cancels its save dialog: no place to save, cancelled.
    attachment.done('cancelled')
    expect(f.guests.downloadDismissed).toHaveBeenCalledExactlyOnceWith(guest)
    // Without the controller's yes, none starts; it decides for downloads of the chat's own origins too, as not opaque.
    f.guests.download.mockImplementation((_target, opaque) => !opaque)
    expect(download(item('blob:null/1b6c1f0e-1d7e-4f1f-9d1c-2f0f7a0b2c3d'), guest)).toBe(false)
    const own = item(`blob:${CHAT}/2b6c1f0e-1d7e-4f1f-9d1c-2f0f7a0b2c3d`)
    expect(download(own, guest)).toBe(true)
    expect(f.guests.download).toHaveBeenLastCalledWith(guest, false)
    // Every dismissed save dialog is reported, whatever the download.
    own.done('cancelled')
    expect(f.guests.downloadDismissed).toHaveBeenCalledTimes(2)
  })

  it('shows one save dialog per guest at a time and drops the downloads that come meanwhile', () => {
    const f = fixture()
    const { guest } = f.add(1)
    const download = downloads(f)
    const first = item(`${CHAT}/export.zip`)
    expect(download(first, guest)).toBe(true)
    for (let attempt = 0; attempt < 5; attempt++) expect(download(item(`${CHAT}/spam-${String(attempt)}.zip`), guest)).toBe(false)
    // The dialog closes with a place to save: the next download may ask.
    first.getSavePath.mockReturnValue('C:/Users/me/Downloads/export.zip')
    first.updated()
    const second = item(`${CHAT}/second.zip`)
    expect(download(second, guest)).toBe(true)
    // The first one finishing later does not free the second one's turn.
    first.done('completed')
    expect(download(item(`${CHAT}/third.zip`), guest)).toBe(false)
    second.done('cancelled')
    expect(download(item(`${CHAT}/third.zip`), guest)).toBe(true)
  })

  it('removes only cookies of a parent domain from requests to the integrations site', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    f.partition.cookies.get.mockResolvedValue([
      { name: 'account', value: 'a1', domain: '.example.org', hostOnly: false },
      { name: 'im_session', value: 's1', domain: 'integrations.example.org', hostOnly: true },
      { name: 'im_csrf', value: 'c1', domain: '.integrations.example.org', hostOnly: false },
    ] as Electron.Cookie[])
    await expect(f.send({ url: 'https://integrations.example.org/api/session', webContents: guest,
      requestHeaders: { Cookie: 'account=a1; im_session=s1; im_csrf=c1', Accept: 'application/json' } }))
      .resolves.toEqual({ requestHeaders: { Cookie: 'im_session=s1; im_csrf=c1', Accept: 'application/json' } })
    expect(f.partition.cookies.get).toHaveBeenCalledWith({ url: 'https://integrations.example.org/api/session' })
    // Nothing else left: the header goes. A cookie store that cannot be read sends no cookie at all.
    await expect(f.send({ url: 'https://integrations.example.org/api', webContents: guest, requestHeaders: { Cookie: 'account=a1' } }))
      .resolves.toEqual({ requestHeaders: {} })
    f.partition.cookies.get.mockRejectedValueOnce(new Error('store busy'))
    await expect(f.send({ url: 'https://integrations.example.org/api', webContents: guest, requestHeaders: { Cookie: 'im_session=s1' } }))
      .resolves.toEqual({ requestHeaders: {} })
    // By name: a parent-domain cookie goes even when the site has one of the same name, or its value changed meanwhile.
    f.partition.cookies.get.mockResolvedValueOnce([{ name: 'sid', value: 'NEW', domain: '.example.org', hostOnly: false },
      { name: 'sid', value: 'mine', domain: 'integrations.example.org', hostOnly: true }] as Electron.Cookie[])
    await expect(f.send({ url: 'https://integrations.example.org/api', webContents: guest, requestHeaders: { Cookie: 'sid=OLD; sid=mine; im=1' } }))
      .resolves.toEqual({ requestHeaders: { Cookie: 'im=1' } })
    // Other sites keep their cookies untouched.
    await expect(f.send({ url: `${CHAT}/config.json`, webContents: guest, requestHeaders: { Cookie: 'account=a1' } })).resolves.toEqual({})
  })

  it('removes parent-domain cookies on every leg of a redirect within the integrations site', async () => {
    const f = fixture()
    const { guest } = f.add(1)
    f.partition.cookies.get.mockResolvedValue([{ name: 'account', value: 'a1', domain: '.example.org', hostOnly: false },
      { name: 'im', value: '1', domain: 'integrations.example.org', hostOnly: true }] as Electron.Cookie[])
    // The network stack computes the Cookie header again for every leg and the listener answers each one on its own,
    // so no leg keeps a parent-domain cookie, whatever Electron does with a header removed on an earlier leg.
    for (const leg of ['https://integrations.example.org/start', 'https://integrations.example.org/next', 'https://integrations.example.org/landing']) {
      await expect(f.send({ url: leg, webContents: guest, requestHeaders: { Cookie: 'account=a1; im=1' } }), leg)
        .resolves.toEqual({ requestHeaders: { Cookie: 'im=1' } })
    }
  })

  it('reads whoami answers without trusting anything but a user id', async () => {
    const fetcher = vi.fn<Session['fetch']>()
    fetcher.mockResolvedValueOnce(Response.json({ user_id: '@example_8451:example.org' }))
    await expect(messagesWhoami(fetcher, MATRIX, TOKEN)).resolves.toEqual({ kind: 'user', userId: '@example_8451:example.org' })
    expect(fetcher).toHaveBeenCalledWith(`${MATRIX}/_matrix/client/v3/account/whoami`, expect.objectContaining({
      headers: { authorization: TOKEN }, redirect: 'error', credentials: 'omit' }))
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(messagesWhoami(fetcher, MATRIX, TOKEN)).resolves.toEqual({ kind: 'unauthorized' })
    fetcher.mockResolvedValueOnce(new Response(null, { status: 502 }))
    await expect(messagesWhoami(fetcher, MATRIX, TOKEN)).resolves.toEqual({ kind: 'unavailable' })
    fetcher.mockResolvedValueOnce(new Response('not json'))
    await expect(messagesWhoami(fetcher, MATRIX, TOKEN)).resolves.toEqual({ kind: 'unavailable' })
    fetcher.mockResolvedValueOnce(Response.json({ user: 'x' }))
    await expect(messagesWhoami(fetcher, MATRIX, TOKEN)).resolves.toEqual({ kind: 'unavailable' })
    fetcher.mockRejectedValueOnce(new TypeError('network'))
    await expect(messagesWhoami(fetcher, MATRIX, TOKEN)).resolves.toEqual({ kind: 'unavailable' })
    // A body that cannot be discarded does not change an answer the status already gave.
    const broken = new Response(new ReadableStream({ cancel() { throw new Error('stream gone') } }), { status: 401 })
    fetcher.mockResolvedValueOnce(broken)
    await expect(messagesWhoami(fetcher, MATRIX, TOKEN)).resolves.toEqual({ kind: 'unauthorized' })
  })

  it('clears every storage area, compiled code included, and reports any that failed', async () => {
    const partition = {
      closeAllConnections: vi.fn(async () => {}), clearStorageData: vi.fn(async () => {}),
      clearCache: vi.fn(async () => {}), clearAuthCache: vi.fn(async () => {}),
      clearCodeCaches: vi.fn(async (_options: Electron.ClearCodeCachesOptions) => {}),
    }
    await clearMessagesPartition(partition)
    expect(partition.clearStorageData).toHaveBeenCalledWith()
    expect(partition.clearCodeCaches).toHaveBeenCalledExactlyOnceWith({ urls: [] })
    partition.clearCache.mockRejectedValueOnce(new Error('cache busy'))
    await expect(clearMessagesPartition(partition)).rejects.toThrow(AggregateError)
  })
})
