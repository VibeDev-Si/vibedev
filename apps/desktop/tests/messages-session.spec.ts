/** A Messages partition: request filtering, Matrix identity checks, media, clipboard and screen permissions, and downloads. */
import type { Session, WebContents, WebFrameMain } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import type { MessagesDialogOptions } from '../src/messages-consent.ts'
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
})
const CHAT = 'https://chat.example.org'
const MATRIX = 'https://matrix.example.org'
const TOKEN = 'Bearer syt_example_token'

type SendDetails = Electron.OnBeforeSendHeadersListenerDetails
type PermissionRequest = NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>
type DisplayRequest = Parameters<NonNullable<Parameters<Session['setDisplayMediaRequestHandler']>[0]>>[0]

function contents(id: number, url = `${CHAT}/#/home`) {
  const frame = { detached: false, parent: null } as Partial<WebFrameMain> as WebFrameMain
  const crash = vi.fn()
  const guest = { id, isDestroyed: () => false, getURL: () => url, forcefullyCrashRenderer: crash } as Partial<WebContents> as WebContents
  return { id, frame, guest, crash }
}

interface FixtureOptions {
  readonly whoami?: (authorization: string) => Promise<MessagesWhoami>
  readonly answers?: number[]
  readonly platform?: NodeJS.Platform
}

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
  } satisfies MessagesPartitionSession
  const approved = new Set<number>()
  const guests = { approved: vi.fn((target: WebContents) => approved.has(target.id)), mismatch: vi.fn() }
  const answers = [...options.answers ?? []]
  const frames = new Map<WebFrameMain, WebContents>()
  const host = {
    deployment,
    platform: options.platform ?? 'win32',
    whoami: vi.fn(options.whoami ?? (async () => ({ kind: 'user' as const, userId: '@example_8451:example.org' }))),
    ask: vi.fn(async (_options: MessagesDialogOptions) => answers.shift() ?? 1),
    locale: () => resolveDesktopLocale('en'),
    sources: vi.fn(async () => [{ id: 'screen:0:0', name: 'Entire screen' }, { id: 'window:7:0', name: 'Editor\nwindow' }]),
    systemAccess: vi.fn(async () => true),
    contentsOf: (frame: WebFrameMain) => frames.get(frame),
    contentsById: vi.fn((): WebContents | undefined => undefined),
  } satisfies MessagesSessionHost
  configureMessagesSession(partition, '8451', guests, host)
  const beforeRequest = partition.webRequest.onBeforeRequest.mock.calls[0]![0]
  const beforeSend = partition.webRequest.onBeforeSendHeaders.mock.calls[0]![0]
  const request = partition.setPermissionRequestHandler.mock.calls[0]![0]!
  const check = partition.setPermissionCheckHandler.mock.calls[0]![0]!
  const display = partition.setDisplayMediaRequestHandler.mock.calls[0]![0]!
  const download = partition.on.mock.calls[0]![1]
  const add = (id: number, url?: string) => {
    const created = contents(id, url)
    approved.add(id)
    frames.set(created.frame, created.guest)
    return created
  }
  const send = (details: Partial<SendDetails>) => new Promise<Electron.BeforeSendResponse>((resolve) => {
    beforeSend({ method: 'GET', requestHeaders: {}, ...details } as SendDetails, resolve)
  })
  const permission = (target: WebContents, name: Parameters<PermissionRequest>[1], details: Parameters<PermissionRequest>[3]) =>
    new Promise<boolean>((resolve) => { request(target, name, resolve, details) })
  return { partition, guests, host, add, send, permission, beforeRequest, check, display, download, approved }
}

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
    ])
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

  it('refuses other permissions, frames, documents and guests without asking', async () => {
    const f = fixture({ answers: [0] })
    const { guest } = f.add(1)
    await expect(f.permission(guest, 'notifications', { isMainFrame: true, requestingUrl: `${CHAT}/` })).resolves.toBe(false)
    await expect(f.permission(guest, 'media', { ...media(['audio']), isMainFrame: false })).resolves.toBe(false)
    await expect(f.permission(guest, 'media', media(['audio'], 'https://account.example.org/login'))).resolves.toBe(false)
    await expect(f.permission(contents(2).guest, 'media', media(['audio']))).resolves.toBe(false)
    await expect(f.permission(guest, 'media', { isMainFrame: true, requestingUrl: `${CHAT}/` })).resolves.toBe(false)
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
    expect(f.check(guest, 'notifications', CHAT, { isMainFrame: true })).toBe(false)
    expect(f.check(null, 'media', CHAT, { isMainFrame: true })).toBe(false)
  })
})

describe('screen sharing', () => {
  const screen = (frame: WebFrameMain, userGesture = true): DisplayRequest =>
    ({ frame, securityOrigin: CHAT, videoRequested: true, audioRequested: true, userGesture })

  it('grants a display capture that continues into the picker inside the grant', async () => {
    const f = fixture({ answers: [1] })
    const { guest, frame, crash } = f.add(1)
    const picked = Promise.withResolvers<Parameters<Parameters<typeof f.display>[1]>[0]>()
    const respond = vi.fn((granted: boolean) => { if (granted) f.display(screen(frame), picked.resolve) })
    f.partition.setPermissionRequestHandler.mock.calls[0]![0]!(guest, 'media', respond, { isMainFrame: true, requestingUrl: `${CHAT}/`, mediaTypes: [] })
    expect(respond).toHaveBeenCalledExactlyOnceWith(true)
    expect(crash).not.toHaveBeenCalled()
    await expect(picked.promise).resolves.toEqual({ video: { id: 'window:7:0', name: 'Editor\nwindow' } })
    expect(f.host.ask.mock.calls[0]![0]).toEqual(expect.objectContaining({
      message: 'Choose a screen or window to share with chat.example.org', buttons: ['Entire screen', 'Editor window', 'Cancel'], cancelId: 2 }))
  })

  it.each(['media', 'display-capture'] as const)('ends a guest whose %s grant bypassed the picker', (name) => {
    const f = fixture()
    const { guest, crash } = f.add(1)
    const respond = vi.fn()
    f.partition.setPermissionRequestHandler.mock.calls[0]![0]!(guest, name, respond,
      { isMainFrame: true, requestingUrl: `${CHAT}/`, ...name === 'media' ? { mediaTypes: [] } : {} })
    expect(respond).toHaveBeenCalledExactlyOnceWith(true)
    expect(crash).toHaveBeenCalledOnce()
  })

  it('refuses requests without a gesture or video, from other frames, and while a picker is open', async () => {
    const f = fixture()
    const { frame } = f.add(1)
    const denied = (request: DisplayRequest) => new Promise<unknown>((resolve) => { f.display(request, resolve) })
    await expect(denied(screen(frame, false))).resolves.toEqual({})
    await expect(denied({ ...screen(frame), videoRequested: false })).resolves.toEqual({})
    await expect(denied({ ...screen(frame), frame: null })).resolves.toEqual({})
    await expect(denied({ ...screen(frame), securityOrigin: 'https://account.example.org' })).resolves.toEqual({})
    const sources = Promise.withResolvers<Electron.Video[]>()
    f.host.sources.mockReturnValueOnce(sources.promise)
    const first = denied(screen(frame))
    await expect(denied(screen(frame))).resolves.toEqual({})
    sources.resolve([])
    await expect(first).resolves.toEqual({})
  })
})

describe('downloads and partition data', () => {
  it('saves downloads of the Element document through a dialog and cancels others', () => {
    const f = fixture()
    const { guest } = f.add(1)
    const item = (url: string) => ({ getURL: () => url, getFilename: () => '../report.pdf', setSaveDialogOptions: vi.fn() })
    const allowed = item(`${MATRIX}/_matrix/client/v1/media/download/example.org/abc`)
    const preventDefault = vi.fn()
    const event = { preventDefault } as Partial<Electron.Event> as Electron.Event
    const download = (value: ReturnType<typeof item>, target: WebContents) => {
      f.download(event, value as Partial<Electron.DownloadItem> as Electron.DownloadItem, target)
    }
    download(allowed, guest)
    expect(allowed.setSaveDialogOptions).toHaveBeenCalledWith({ defaultPath: 'report.pdf' })
    expect(preventDefault).not.toHaveBeenCalled()
    download(item('https://tracker.example.net/x'), guest)
    download(allowed, contents(2).guest)
    expect(preventDefault).toHaveBeenCalledTimes(2)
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
  })

  it('clears every storage area and reports any that failed', async () => {
    const partition = {
      closeAllConnections: vi.fn(async () => {}), clearStorageData: vi.fn(async () => {}),
      clearCache: vi.fn(async () => {}), clearAuthCache: vi.fn(async () => {}),
    }
    await clearMessagesPartition(partition)
    expect(partition.clearStorageData).toHaveBeenCalledWith()
    partition.clearCache.mockRejectedValueOnce(new Error('cache busy'))
    await expect(clearMessagesPartition(partition)).rejects.toThrow(AggregateError)
  })
})
