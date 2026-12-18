import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { WebContentsView } from 'electron'
import {
  createLocalRemoteAccess, DesktopMachines, DeviceLoginError, DEVICE_LOGIN_BACKOFF_MS,
  type DesktopMachinesOptions, type LocalRemoteAccess, type LocalRemoteStatus, type MachineSession, type MachinesOwner,
} from '../src/machines.ts'
import { MACHINE_ID, type MachinesSnapshot } from '../src/machines-protocol.ts'

const PORTAL = 'https://remote.vibedev.studio'
const FINISH = `${PORTAL}/device-login/finish?code=CODE1`

const ONLINE_STATUS: LocalRemoteStatus = {
  signedIn: true, enabled: true, hostId: 'home', portal: PORTAL, address: 'https://home.h.vibedev.studio/', tunnel: { connected: true },
}
/** Signed in to remote access, with the switch off: no tunnel. */
const OFF_STATUS: LocalRemoteStatus = { ...ONLINE_STATUS, enabled: false, tunnel: { connected: false } }

const wait = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })
const response = (status: number, body: unknown = {}) => ({ status, json: async () => body })

interface FakeContents extends EventEmitter {
  loadURL: Mock<(url: string) => Promise<void>>
  focus: Mock<() => void>
  close: Mock<() => void>
  openHandler?: (details: { url: string }) => { action: string }
  isDestroyed(): boolean
}

function fixture(initial: { status?: LocalRemoteStatus | undefined; list?: unknown[] } = {},
  extra: Pick<DesktopMachinesOptions, 'background' | 'onView' | 'now' | 'pollMs' | 'shouldPoll' | 'confirmConnect' | 'connectFailed'> = {}) {
  // Tests replace the Edge's answer with other bodies, malformed ones included.
  const deviceLoginBody: unknown = { code: 'CODE1', finish: FINISH, expiresIn: 60 }
  const state = {
    status: 'status' in initial ? initial.status : ONLINE_STATUS,
    session: false,
    list: initial.list ?? [
      { id: 'cloud1', name: 'Cloud', kind: 'cloud', online: true },
      { id: 'home', name: 'Home PC', kind: 'computer', online: true },
      { id: 'study', name: 'Study', kind: 'computer', online: true },
      { id: 'attic', name: 'Attic', kind: 'computer', online: false, lastSeen: 1_700_000_000_000 },
    ] as unknown[],
    listStatus: 200,
    listError: undefined as Error | undefined,
    deviceLoginPost: { status: 200, body: deviceLoginBody },
    ticketError: undefined as string | undefined,
    /** What switching remote access on does: connect the tunnel (default), fail with a code, or leave it offline. */
    enableResult: 'connect' as 'connect' | 'offline' | { code: string },
    now: 1_000_000,
  }
  type Fn = ReturnType<typeof vi.fn>
  const local: LocalRemoteAccess & { deviceLogin: Fn; status: Fn; enable: Fn } = {
    status: vi.fn(async () => state.status),
    deviceLogin: vi.fn(async () => {
      if (state.ticketError !== undefined) throw new DeviceLoginError(state.ticketError)
      return { request: 'REQ', secret: 'SEC', hostId: 'home', portal: PORTAL, hostSuffix: 'h.vibedev.studio' }
    }),
    enable: vi.fn(async () => {
      const result = state.enableResult
      if (typeof result === 'object') throw new DeviceLoginError(result.code)
      if (state.status !== undefined) state.status = { ...state.status, enabled: true, tunnel: { connected: result === 'connect' } }
    }),
  }
  const cookies = {
    set: vi.fn(async (_cookie: Record<string, unknown>) => {}),
    get: vi.fn(async (_filter: { url: string; name: string }) => [] as { value: string }[]),
  }
  const handlers: { request?: (...args: unknown[]) => void; check?: (...args: unknown[]) => boolean } = {}
  type FetchInit = { method?: string; body?: string; credentials?: string; headers?: Record<string, string> }
  const fetch = vi.fn(async (url: string, init?: FetchInit) => {
    if (url === `${PORTAL}/__vibedev_edge/machines`) {
      if (state.listError !== undefined) throw state.listError
      if (!state.session) return response(401)
      return response(state.listStatus, { portal: PORTAL, machines: state.list })
    }
    if (url === `${PORTAL}/device-login` && init?.method === 'POST') return response(state.deviceLoginPost.status, state.deviceLoginPost.body)
    return response(404)
  })
  const browserSession = {
    fetch, cookies,
    setPermissionRequestHandler: vi.fn((handler: (...args: unknown[]) => void) => { handlers.request = handler }),
    setPermissionCheckHandler: vi.fn((handler: (...args: unknown[]) => boolean) => { handlers.check = handler }),
  }
  const views: {
    webContents: FakeContents
    setBounds: ReturnType<typeof vi.fn>
    setVisible: ReturnType<typeof vi.fn>
    setBackgroundColor: ReturnType<typeof vi.fn>
  }[] = []
  const createView = (): WebContentsView => {
    let closed = false
    const webContents = Object.assign(new EventEmitter(), {
      loadURL: vi.fn(async (url: string) => { if (url.includes('/device-login/finish')) state.session = true }),
      focus: vi.fn(), isDestroyed: () => closed,
      setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: string }) => { webContents.openHandler = handler }),
      close: vi.fn(() => { if (!closed) { closed = true; webContents.emit('destroyed') } }),
    }) as FakeContents & { setWindowOpenHandler: ReturnType<typeof vi.fn> }
    const view = { webContents, setBounds: vi.fn(), setVisible: vi.fn(), setBackgroundColor: vi.fn() }
    views.push(view)
    return view as unknown as WebContentsView
  }
  const opened: string[] = []
  const owner = Object.assign(new EventEmitter(), {
    getContentBounds: () => ({ x: 10, y: 10, width: 1000, height: 700 }),
    isDestroyed: () => false,
    webContents: { focus: vi.fn() },
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  })
  const sent: MachinesSnapshot[] = []
  const machines = new DesktopMachines({
    native: { session: () => browserSession as unknown as MachineSession, createView, openExternal: (url) => { opened.push(url) } },
    local, send: (snapshot) => { sent.push(snapshot) }, captionHeight: () => 40, now: () => state.now, ...extra,
  })
  machines.bind(owner satisfies MachinesOwner)
  return { state, local, cookies, fetch, handlers, views, owner, opened, sent, machines }
}

beforeEach(() => { vi.useRealTimers() })
afterEach(() => { vi.restoreAllMocks() })

it('is unavailable without the plugin or without a sign-in, and drops every view', async () => {
  const f = fixture({ status: undefined })
  await f.machines.refresh()
  expect(f.machines.snapshot()).toEqual({ available: false, machines: [], active: null, session: 'ready' })
  f.state.status = { ...ONLINE_STATUS, signedIn: false }
  await f.machines.refresh()
  expect(f.machines.snapshot().available).toBe(false)
  expect(f.fetch).not.toHaveBeenCalled()

  f.state.status = ONLINE_STATUS; f.state.session = true
  await f.machines.refresh(); f.machines.open('study')
  expect(f.views).toHaveLength(1)
  f.state.status = { ...ONLINE_STATUS, signedIn: false }
  await f.machines.refresh()
  expect(f.views[0]!.webContents.close).toHaveBeenCalledOnce()
  expect(f.owner.contentView.removeChildView).toHaveBeenCalledOnce()
  expect(f.machines.snapshot()).toEqual({ available: false, machines: [], active: null, session: 'ready' })
  expect(f.owner.webContents.focus).toHaveBeenCalled()
})

it('lists cloud first, never this computer, validates ids and clips names', async () => {
  const long = 'x'.repeat(100)
  const f = fixture({ list: [
    { id: 'z-comp', name: 'Z', kind: 'computer', online: true },
    { id: 'home', name: 'This one', kind: 'computer', online: true },
    { id: 'Bad_Id', name: 'bad', kind: 'computer', online: true },
    { id: 'c2', name: `a\u0007b\nc${long}`, kind: 'cloud', online: false, lastSeen: 5 },
    { id: 'a-comp', name: '   ', kind: 'computer', online: true },
    { id: 'c2', name: 'duplicate', kind: 'cloud', online: true },
    { id: 'odd', name: 'odd', kind: 'tablet', online: true },
  ] })
  f.state.session = true
  await f.machines.refresh()
  const snapshot = f.machines.snapshot()
  expect(snapshot.session).toBe('ready')
  expect(snapshot.machines.map(m => m.id)).toEqual(['c2', 'z-comp', 'a-comp'])
  expect(snapshot.machines[0]!.name).toBe(`a b c${'x'.repeat(61)}`.slice(0, 64))
  expect(snapshot.machines[0]!.name.length).toBeLessThanOrEqual(64)
  expect(snapshot.machines[0]).toMatchObject({ kind: 'cloud', online: false, lastSeen: 5 })
  expect(snapshot.machines[2]!.name).toBe('a-comp')
  for (const machine of snapshot.machines) expect(MACHINE_ID.test(machine.id)).toBe(true)
  expect(f.fetch).toHaveBeenCalledWith(`${PORTAL}/__vibedev_edge/machines`, expect.objectContaining({
    credentials: 'include', cache: 'no-store', redirect: 'error',
  }))
})

it('runs the device login on 401: bind cookie, bind hash, finish loaded in a hidden view of the partition', async () => {
  const f = fixture()
  const phases: string[] = []
  const original = f.sent.push.bind(f.sent)
  f.sent.push = (snapshot: MachinesSnapshot) => { phases.push(snapshot.session); return original(snapshot) }
  await f.machines.refresh()

  expect(f.cookies.set).toHaveBeenCalledOnce()
  const cookie = f.cookies.set.mock.calls[0]![0] as {
    url: string
    name: string
    value: string
    secure: boolean
    httpOnly: boolean
    path: string
    sameSite: string
    domain?: string
  }
  expect(cookie).toMatchObject({ url: PORTAL, name: '__Host-vd_dl_bind', secure: true, httpOnly: true, path: '/', sameSite: 'lax' })
  expect(cookie.domain).toBeUndefined()
  expect(Buffer.from(cookie.value, 'base64url')).toHaveLength(32)
  const post = f.fetch.mock.calls.find(call => call[0] === `${PORTAL}/device-login`)!
  const init = post[1]
  expect(init?.credentials).toBe('omit')
  expect(JSON.parse(init?.body ?? '')).toEqual({
    host: 'home', request: 'REQ', secret: 'SEC', bind_hash: createHash('sha256').update(cookie.value).digest('base64url'),
  })
  // The cookie is set before the post; the finish load comes last.
  expect(f.cookies.set.mock.invocationCallOrder[0]).toBeLessThan(f.fetch.mock.invocationCallOrder[f.fetch.mock.calls.indexOf(post)]!)
  expect(f.views).toHaveLength(1)
  expect(f.views[0]!.webContents.loadURL).toHaveBeenCalledWith(`${FINISH}&return=${encodeURIComponent('/account')}`)
  expect(f.views[0]!.webContents.close).toHaveBeenCalledOnce()
  expect(f.owner.contentView.addChildView).not.toHaveBeenCalled()
  expect(phases).toEqual(['connecting', 'ready'])
  expect(f.machines.snapshot().machines.map(m => m.id)).toEqual(['cloud1', 'study', 'attic'])
})

it("sends the partition's device id with the device login, so it stays the same across logins (a malformed one is not sent)", async () => {
  for (const [stored, sent] of [['dev_AbCdEfGhIjKlMnOpQr', 'dev_AbCdEfGhIjKlMnOpQr'], ['not-a-device', undefined]] as const) {
    const f = fixture()
    f.cookies.get.mockImplementation(async filter => filter.url === PORTAL && filter.name === '__Host-vd_device' ? [{ value: stored }] : [])
    f.fetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === `${PORTAL}/__vibedev_edge/machines`) return response(f.state.session ? 200 : 401, { portal: PORTAL, machines: f.state.list })
      if (url === `${PORTAL}/device-login` && init?.method === 'POST') { f.state.session = true; return response(200, f.state.deviceLoginPost.body) }
      return response(404)
    })
    await f.machines.refresh()
    const post = f.fetch.mock.calls.find(call => call[0] === `${PORTAL}/device-login`)!
    expect((JSON.parse(post[1]?.body ?? '') as { device?: string }).device).toBe(sent)
  }
})

it('refuses a finish URL that is not on the portal', async () => {
  const f = fixture()
  f.state.deviceLoginPost = { status: 200, body: { code: 'C', finish: 'https://evil.example/device-login/finish?code=C' } }
  await f.machines.refresh()
  expect(f.views).toHaveLength(0)
  expect(f.machines.snapshot().session).toBe('error')
})

it('shows an error, never a sign-in page, when this computer has a remote-access plugin without device login (older than 0.3.0)', async () => {
  const f = fixture()
  f.state.ticketError = 'REMOTE_DEVICE_LOGIN_UNSUPPORTED'
  await f.machines.refresh()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  expect(f.machines.snapshot()).toMatchObject({ available: true, session: 'error' })
  // Nothing opened at all: no view, no page.
  expect(f.views).toHaveLength(0)
})

it('is off while remote access is switched off, connecting while its tunnel reconnects, and backs off 60 s after a failed login', async () => {
  const f = fixture({ status: OFF_STATUS })
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('off')
  expect(f.local.deviceLogin).not.toHaveBeenCalled()

  // Switched on, tunnel not (yet) connected: it reconnects by itself, nothing is tried.
  f.state.status = { ...ONLINE_STATUS, tunnel: { connected: false } }
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('connecting')
  expect(f.local.deviceLogin).not.toHaveBeenCalled()

  // The tunnel dropped between the status and the login: connecting again, no back-off.
  f.state.status = ONLINE_STATUS; f.state.ticketError = 'REMOTE_TUNNEL_OFFLINE'
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('connecting')
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()

  // Another failure backs off for 60 s.
  f.state.ticketError = 'REMOTE_HOST_UNAVAILABLE'
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('error')
  expect(f.local.deviceLogin).toHaveBeenCalledTimes(2)
  f.state.now += DEVICE_LOGIN_BACKOFF_MS - 1
  await f.machines.refresh()
  expect(f.local.deviceLogin).toHaveBeenCalledTimes(2)
  expect(f.machines.snapshot().session).toBe('error')

  f.state.now += 1; f.state.ticketError = undefined
  await f.machines.refresh()
  expect(f.local.deviceLogin).toHaveBeenCalledTimes(3)
  expect(f.machines.snapshot().session).toBe('ready')
})

describe('connect: the caption entry while remote access is off', () => {
  it('asks first; a no changes nothing', async () => {
    const confirmConnect = vi.fn(async () => false)
    const f = fixture({ status: OFF_STATUS }, { confirmConnect })
    await f.machines.refresh()
    await f.machines.connect()
    expect(confirmConnect).toHaveBeenCalledOnce()
    expect(f.local.enable).not.toHaveBeenCalled()
    expect(f.machines.snapshot().session).toBe('off')
  })

  it('never switches anything on without a confirm function', async () => {
    const f = fixture({ status: OFF_STATUS })
    await f.machines.refresh()
    await f.machines.connect()
    expect(f.local.enable).not.toHaveBeenCalled()
  })

  it('after a yes: switches remote access on, waits for the tunnel, logs in, and shows the machines', async () => {
    const sessions: string[] = []
    const f = fixture({ status: OFF_STATUS }, { confirmConnect: async () => true })
    await f.machines.refresh()
    f.sent.length = 0
    await f.machines.connect()
    for (const snapshot of f.sent) sessions.push(snapshot.session)
    expect(f.local.enable).toHaveBeenCalledOnce()
    expect(f.local.deviceLogin).toHaveBeenCalledOnce()
    expect(f.machines.snapshot()).toMatchObject({ available: true, session: 'ready' })
    expect(sessions[0]).toBe('connecting')
    expect(sessions.at(-1)).toBe('ready')
    // No password page: the only document loaded was the device login's finish, in the hidden view.
    expect(f.views.flatMap(view => view.webContents.loadURL.mock.calls.map(([url]) => url))).toEqual([`${FINISH}&return=${encodeURIComponent('/account')}`])
  })

  it('runs only while off, and once at a time', async () => {
    let answer!: (yes: boolean) => void
    const confirmConnect = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve }))
    const f = fixture({ status: OFF_STATUS }, { confirmConnect })
    await f.machines.refresh()
    const first = f.machines.connect()
    void f.machines.connect()
    await wait()
    expect(confirmConnect).toHaveBeenCalledOnce()
    answer(true)
    await first
    expect(f.machines.snapshot().session).toBe('ready')
    await f.machines.connect()
    expect(confirmConnect).toHaveBeenCalledOnce()
  })

  it('tells the owner when switching on fails, and stays off', async () => {
    const connectFailed = vi.fn()
    const f = fixture({ status: OFF_STATUS }, { confirmConnect: async () => true, connectFailed })
    f.state.enableResult = { code: 'REMOTE_UNAVAILABLE' }
    await f.machines.refresh()
    await f.machines.connect()
    expect(connectFailed).toHaveBeenCalledWith('REMOTE_UNAVAILABLE')
    expect(f.machines.snapshot().session).toBe('off')
    expect(f.local.deviceLogin).not.toHaveBeenCalled()
  })

  it('tells the owner when the login fails after switching on', async () => {
    const connectFailed = vi.fn()
    const f = fixture({ status: OFF_STATUS }, { confirmConnect: async () => true, connectFailed })
    f.state.deviceLoginPost = { status: 403, body: { error: { code: 'REMOTE_DEVICE_LOGIN_REFUSED' } } }
    await f.machines.refresh()
    await f.machines.connect()
    expect(connectFailed).toHaveBeenCalledWith('REMOTE_DEVICE_LOGIN_REFUSED')
    expect(f.machines.snapshot().session).toBe('error')
  })

  it('a tunnel that does not come up within 20 s leaves the caption connecting (it keeps reconnecting by itself)', async () => {
    vi.useFakeTimers()
    try {
      const connectFailed = vi.fn()
      const f = fixture({ status: OFF_STATUS }, { confirmConnect: async () => true, connectFailed })
      f.state.enableResult = 'offline'
      await f.machines.refresh()
      const done = f.machines.connect()
      await vi.advanceTimersByTimeAsync(21_000)
      await done
      expect(f.machines.snapshot().session).toBe('connecting')
      expect(f.local.deviceLogin).not.toHaveBeenCalled()
      expect(connectFailed).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
})

it('maps other device login failures to error, with the same back-off', async () => {
  const f = fixture()
  f.state.deviceLoginPost = { status: 403, body: { error: { code: 'REMOTE_DEVICE_LOGIN_REFUSED' } } }
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('error')
  await f.machines.refresh()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  expect(f.machines.snapshot().session).toBe('error')
})

it('keeps the last list on a network error and recovers', async () => {
  const f = fixture(); f.state.session = true
  await f.machines.refresh()
  const before = f.machines.snapshot().machines
  f.state.listError = new Error('offline')
  await f.machines.refresh()
  expect(f.machines.snapshot()).toMatchObject({ session: 'error', available: true })
  expect(f.machines.snapshot().machines).toEqual(before)
  f.state.listError = undefined
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('ready')
  f.local.status.mockRejectedValueOnce(new Error('host down'))
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('error')
})

it('drops a remote on workspace exit and fences a delayed list after re-entry', async () => {
  const f = await ready()
  f.machines.open('study')
  const delayed = Promise.withResolvers<ReturnType<typeof response>>()
  f.fetch.mockReturnValueOnce(delayed.promise)
  const previous = f.machines.refresh()
  await wait()
  f.machines.leaveWorkspace()
  expect(f.views[0]!.webContents.close).toHaveBeenCalledOnce()
  expect(f.machines.snapshot()).toEqual({ available: false, active: null, machines: [], session: 'ready' })
  const calls = f.local.status.mock.calls.length
  f.owner.emit('focus')
  await f.machines.refresh()
  expect(f.local.status).toHaveBeenCalledTimes(calls)
  f.state.list = [{ id: 'new', name: 'New', kind: 'computer', online: true }]
  f.machines.enterWorkspace()
  await f.machines.refresh()
  delayed.resolve(response(200, { machines: [{ id: 'old', name: 'Old', kind: 'computer', online: true }] }))
  await previous
  expect(f.machines.snapshot()).toMatchObject({ active: null, machines: [{ id: 'new' }] })
})

it('ignores an earlier workspace confirmation even if the new workspace also has remote access off', async () => {
  const question = Promise.withResolvers<boolean>()
  const f = fixture({ status: OFF_STATUS }, { confirmConnect: () => question.promise })
  await f.machines.refresh()
  const pending = f.machines.connect()
  f.machines.leaveWorkspace()
  f.machines.enterWorkspace()
  await f.machines.refresh()
  question.resolve(true)
  await pending
  expect(f.local.enable).not.toHaveBeenCalled()
  expect(f.machines.snapshot().session).toBe('off')
})

it('is single-flight', async () => {
  const f = fixture(); f.state.session = true
  await Promise.all([f.machines.refresh(), f.machines.refresh(), f.machines.refresh()])
  expect(f.local.status).toHaveBeenCalledOnce()
})

async function ready() {
  const f = fixture(); f.state.session = true
  await f.machines.refresh()
  f.sent.length = 0
  return f
}

it('opens a machine in a view below the overlays, laid out under the caption, and switches without reloading', async () => {
  const f = await ready()
  f.machines.open('study')
  expect(f.views).toHaveLength(1)
  const first = f.views[0]!
  expect(f.owner.contentView.addChildView).toHaveBeenCalledWith(first, 0)
  expect(first.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 1000, height: 660 })
  expect(first.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(`${PORTAL}/hosts/study/open`)
  expect(first.setVisible).toHaveBeenLastCalledWith(true)
  expect(first.webContents.focus).toHaveBeenCalled()
  expect(f.machines.snapshot().active).toBe('study')
  expect(f.machines.activeContents()).toBe(first.webContents)
  expect(f.sent.at(-1)).toMatchObject({ active: 'study' })

  f.machines.open('cloud1')
  const second = f.views[1]!
  expect(second.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(`${PORTAL}/hosts/cloud1/open`)
  expect(first.setVisible).toHaveBeenLastCalledWith(false)
  expect(second.setVisible).toHaveBeenLastCalledWith(true)

  f.machines.open('study')
  expect(first.webContents.loadURL).toHaveBeenCalledOnce()
  expect(first.setVisible).toHaveBeenLastCalledWith(true)
  expect(second.setVisible).toHaveBeenLastCalledWith(false)
  expect(f.views).toHaveLength(2)

  f.owner.webContents.focus.mockClear()
  f.machines.open(null)
  expect(first.setVisible).toHaveBeenLastCalledWith(false)
  expect(f.owner.webContents.focus).toHaveBeenCalledOnce()
  expect(f.machines.snapshot().active).toBeNull()
  expect(f.machines.activeContents()).toBeUndefined()
  expect(first.webContents.loadURL).toHaveBeenCalledOnce()
})

describe('reconnecting a single machine', () => {
  it('re-enters only the active view, with no replay of the original workspace or duplicate requests', async () => {
    const f = await ready()
    f.machines.open('cloud1')
    f.machines.open('study', 'initial workspace')
    const study = f.views[1]!.webContents
    const loading = Promise.withResolvers<undefined>()
    study.loadURL.mockReturnValueOnce(loading.promise)
    const pending = f.machines.reconnect('study')
    expect(f.machines.snapshot().reconnect).toBe('loading')
    await f.machines.reconnect('study')
    await f.machines.reconnect('cloud1')
    await wait()
    expect(study.loadURL).toHaveBeenCalledTimes(2)
    expect(study.loadURL).toHaveBeenLastCalledWith(`${PORTAL}/hosts/study/open`)
    expect(f.views[0]!.webContents.loadURL).toHaveBeenCalledOnce()
    expect(f.views).toHaveLength(2)
    loading.resolve(undefined)
    await pending
    expect(f.machines.snapshot().reconnect).toBeUndefined()
    expect(f.machines.activeContents()).toBe(study)
    expect(f.local.enable).not.toHaveBeenCalled()
  })

  it('leaves the existing page alone when offline and allows an explicit retry once online', async () => {
    const f = await ready()
    f.machines.open('study')
    const view = f.views[0]!.webContents
    const original = f.state.list
    f.state.list = [{ id: 'study', name: 'Study', kind: 'computer', online: false }]
    await f.machines.reconnect('study')
    expect(f.machines.snapshot()).toMatchObject({ reconnect: 'offline', active: 'study' })
    expect(view.loadURL).toHaveBeenCalledOnce()
    expect(view.close).not.toHaveBeenCalled()
    f.state.list = original
    await f.machines.refresh()
    expect(f.machines.snapshot().reconnect).toBeUndefined()
    expect(view.loadURL).toHaveBeenCalledOnce()
    f.state.listStatus = 503
    await f.machines.reconnect('study')
    expect(f.machines.snapshot().reconnect).toBe('failed')
    expect(view.loadURL).toHaveBeenCalledOnce()
    f.state.listStatus = 200
    view.loadURL.mockRejectedValueOnce(new Error('connection lost'))
    await f.machines.reconnect('study')
    expect(f.machines.snapshot().reconnect).toBe('failed')
    await f.machines.reconnect('study')
    expect(f.machines.snapshot().reconnect).toBeUndefined()
    expect(view.loadURL).toHaveBeenCalledTimes(3)
  })

  it('discards a slow refresh after switching away and back or removing the machine', async () => {
    const f = await ready()
    f.machines.open('study')
    const status = Promise.withResolvers<LocalRemoteStatus>()
    f.local.status.mockReturnValueOnce(status.promise)
    const pending = f.machines.reconnect('study')
    f.machines.open(null)
    f.machines.open('study')
    status.resolve(ONLINE_STATUS)
    await pending
    expect(f.machines.snapshot().reconnect).toBeUndefined()
    expect(f.views[0]!.webContents.loadURL).toHaveBeenCalledOnce()
    f.state.list = []
    await f.machines.reconnect('study')
    expect(f.machines.snapshot().active).toBeNull()
    expect(f.views[0]!.webContents.close).toHaveBeenCalledOnce()
    expect(f.views[0]!.webContents.loadURL).toHaveBeenCalledOnce()
  })

  it('cannot silently enable remote access, even if the previous portal login expired', async () => {
    const f = await ready()
    f.machines.open('study')
    f.state.status = OFF_STATUS
    f.state.session = false
    await f.machines.reconnect('study')
    expect(f.machines.snapshot().session).toBe('off')
    expect(f.local.enable).not.toHaveBeenCalled()
    expect(f.local.deviceLogin).not.toHaveBeenCalled()
    expect(f.views[0]!.webContents.loadURL).toHaveBeenCalledOnce()
    f.machines.leaveWorkspace()
    await f.machines.reconnect('study')
    expect(f.machines.snapshot().available).toBe(false)
  })

  it('releases the button after the loading deadline and ignores the obsolete completion', async () => {
    const f = await ready()
    f.machines.open('study')
    vi.useFakeTimers()
    try {
      const load = Promise.withResolvers<undefined>()
      f.views[0]!.webContents.loadURL.mockReturnValueOnce(load.promise)
      const pending = f.machines.reconnect('study')
      await vi.advanceTimersByTimeAsync(30_001)
      await pending
      expect(f.machines.snapshot().reconnect).toBe('failed')
      await f.machines.reconnect('study')
      load.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(f.machines.snapshot().reconnect).toBeUndefined()
    } finally { f.machines.dispose(); vi.useRealTimers() }
  })
})

it('ignores unknown, offline, invalid and this computer', async () => {
  const f = await ready()
  for (const id of ['nope', 'attic', 'home', 'Bad Id', '']) f.machines.open(id)
  expect(f.views).toHaveLength(0)
  expect(f.machines.snapshot().active).toBeNull()
})

it('loads again with a workspace on an existing view, and encodes it', async () => {
  const f = await ready()
  f.machines.open('study')
  f.machines.open(null)
  f.machines.open('study')
  expect(f.views[0]!.webContents.loadURL).toHaveBeenCalledOnce()
  f.machines.open('study', 'ws 1/a')
  expect(f.views[0]!.webContents.loadURL).toHaveBeenLastCalledWith(`${PORTAL}/hosts/study/open?workspace=ws%201%2Fa`)
  expect(f.views[0]!.webContents.loadURL).toHaveBeenCalledTimes(2)
  expect(f.views).toHaveLength(1)
})

it('follows the window on resize and releases its listeners on dispose', async () => {
  const f = await ready()
  f.machines.open('study')
  f.owner.getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 500 })
  f.owner.emit('resize')
  expect(f.views[0]!.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 800, height: 460 })
  f.owner.webContents.focus.mockClear(); f.views[0]!.webContents.focus.mockClear()
  f.owner.emit('focus')
  expect(f.views[0]!.webContents.focus).toHaveBeenCalledOnce()
  f.machines.dispose()
  expect(f.views[0]!.webContents.close).toHaveBeenCalledOnce()
  expect(f.owner.contentView.removeChildView).toHaveBeenCalledWith(f.views[0])
  for (const event of ['resize', 'focus', 'closed']) expect(f.owner.listenerCount(event)).toBe(0)
  await f.machines.refresh(); f.machines.open('cloud1')
  expect(f.views).toHaveLength(1)
})

it('closes the views with the window', async () => {
  const f = await ready()
  f.machines.open('study')
  f.owner.emit('closed')
  expect(f.views[0]!.webContents.close).toHaveBeenCalledOnce()
  expect(f.machines.snapshot().active).toBeNull()
  expect(f.machines.activeContents()).toBeUndefined()
})

it('drops the view of a machine that left the list and shows this computer again', async () => {
  const f = await ready()
  f.machines.open('study')
  f.state.list = [{ id: 'cloud1', name: 'Cloud', kind: 'cloud', online: true }]
  await f.machines.refresh()
  expect(f.views[0]!.webContents.close).toHaveBeenCalledOnce()
  expect(f.machines.snapshot()).toMatchObject({ active: null, machines: [{ id: 'cloud1' }] })
})

function navigate(contents: FakeContents, event: 'will-navigate' | 'will-redirect', url: string, extra: object = {}) {
  const details = { url, isMainFrame: true, preventDefault: vi.fn(), ...extra }
  contents.emit(event, details, url)
  return details
}

it.each(['will-navigate', 'will-redirect'] as const)('%s: own pages and own machine host are allowed', async (event) => {
  const f = await ready(); f.machines.open('study')
  const contents = f.views[0]!.webContents
  for (const url of [
    `${PORTAL}/hosts/study/open?workspace=w`, `${PORTAL}/device-login/finish?code=1&return=%2Fhosts%2Fstudy%2Fopen`,
    `${PORTAL}/account`, 'https://study.h.vibedev.studio/some/page?x=1',
  ]) {
    expect(navigate(contents, event, url).preventDefault, url).not.toHaveBeenCalled()
  }
  expect(f.opened).toEqual([])
  // The web sign-in's return (OIDC callback) is not a page of these views: they never start a web sign-in.
  expect(navigate(contents, event, `${PORTAL}/oidc/callback?code=1`).preventDefault).toHaveBeenCalledOnce()
})

it.each(['will-navigate', 'will-redirect'] as const)('%s: the remote "My machines" switch becomes a tab switch', async (event) => {
  const f = await ready(); f.machines.open('study')
  const details = navigate(f.views[0]!.webContents, event, `${PORTAL}/hosts/cloud1/open?workspace=w1`)
  expect(details.preventDefault).toHaveBeenCalledOnce()
  await wait()
  expect(f.machines.snapshot().active).toBe('cloud1')
  expect(f.views[1]!.webContents.loadURL).toHaveBeenCalledWith(`${PORTAL}/hosts/cloud1/open?workspace=w1`)
  expect(f.opened).toEqual([])
  // Switching to this computer shows 本机.
  navigate(f.views[1]!.webContents, event, `${PORTAL}/hosts/home/open`)
  await wait()
  expect(f.machines.snapshot().active).toBeNull()
})

it.each(['/', '/app/open'])("the portal landing %s (the Edge's 回到云端) switches to the cloud tab, else to this computer", async (path) => {
  const f = await ready(); f.machines.open('study')
  const details = navigate(f.views[0]!.webContents, 'will-navigate', `${PORTAL}${path}`)
  expect(details.preventDefault).toHaveBeenCalledOnce()
  expect(f.machines.snapshot().active).toBe('cloud1')
  expect(f.opened).toEqual([])
  // Without an online cloud host it is this computer.
  const g = fixture({ list: [{ id: 'study', name: 'Study', kind: 'computer', online: true }, { id: 'c9', name: 'C', kind: 'cloud', online: false }] })
  g.state.session = true; await g.machines.refresh(); g.machines.open('study')
  navigate(g.views[0]!.webContents, 'will-navigate', `${PORTAL}${path}`)
  expect(g.machines.snapshot().active).toBeNull()
})

it('fills a loading view with the theme colour and reports each view the user sees once (not the hidden login document)', async () => {
  const seen: unknown[] = []
  const f = fixture({}, { background: () => '#141518', onView: (contents) => { seen.push(contents) } })
  await f.machines.refresh()
  expect(f.views).toHaveLength(1)
  expect(f.views[0]!.setBackgroundColor).toHaveBeenCalledWith('#141518')
  expect(seen).toEqual([])
  f.machines.open('study'); f.machines.open(null); f.machines.open('study')
  expect(seen).toEqual([f.views[1]!.webContents])
})

describe('caption refreshes', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  const polling = () => ({ pollMs: 30_000, now: Date.now })

  it('rechecks a tunnel that connected while a manual refresh was waiting for a portal 401', async () => {
    const f = fixture({ status: OFF_STATUS }, { ...polling(), confirmConnect: async () => true })
    try {
      await f.machines.refresh()
      f.state.enableResult = 'offline'
      const connecting = f.machines.connect()
      await vi.advanceTimersByTimeAsync(0)
      const delayed = Promise.withResolvers<ReturnType<typeof response>>()
      f.fetch.mockReturnValueOnce(delayed.promise)
      const manual = f.machines.refresh()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.fetch).toHaveBeenCalledTimes(2)
      f.state.status = ONLINE_STATUS
      await vi.advanceTimersByTimeAsync(500)
      delayed.resolve(response(401))
      await vi.advanceTimersByTimeAsync(0)
      await Promise.all([manual, connecting])
      expect(f.local.deviceLogin).toHaveBeenCalledOnce()
      expect(f.machines.snapshot().session).toBe('ready')
    } finally { f.machines.dispose() }
  })

  it('checks an idle, unavailable plugin locally every five minutes and follows sign-in in progress', async () => {
    const f = fixture({ status: undefined }, polling())
    await f.machines.refresh()
    f.state.status = { ...OFF_STATUS, signedIn: false }
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.local.status).toHaveBeenCalledTimes(2)
    f.state.status = { ...OFF_STATUS, signedIn: false, signingIn: true }
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.local.status).toHaveBeenCalledTimes(3)
    expect(f.fetch).not.toHaveBeenCalled()
    f.state.status = ONLINE_STATUS
    f.state.session = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.fetch).toHaveBeenCalledOnce()
    expect(f.machines.snapshot().available).toBe(true)
    f.machines.dispose()
  })

  it('bounds idle checks after a 401 with inbound access off and rediscovers a portal session', async () => {
    const f = fixture({ status: OFF_STATUS }, polling())
    await f.machines.refresh()
    expect(f.machines.snapshot().session).toBe('off')
    f.local.status.mockClear(); f.fetch.mockClear()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect({ local: f.local.status.mock.calls.length, portal: f.fetch.mock.calls.length }).toEqual({ local: 12, portal: 4 })
    f.state.session = true
    await vi.advanceTimersByTimeAsync(900_000)
    expect(f.machines.snapshot().session).toBe('ready')
    expect(f.local.deviceLogin).not.toHaveBeenCalled()
    expect(f.local.enable).not.toHaveBeenCalled()
    f.machines.dispose()
  })

  it('does not assume an old plugin with no switch explicitly disabled inbound access', async () => {
    const f = fixture({ status: { signedIn: true, hostId: 'home', portal: PORTAL } }, polling())
    await f.machines.refresh()
    f.state.session = true
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.machines.snapshot().session).toBe('ready')
    expect(f.local.deviceLogin).not.toHaveBeenCalled()
    f.machines.dispose()
  })

  it('keeps a valid portal session usable with inbound access off and follows the tab in front', async () => {
    const f = fixture({ status: OFF_STATUS }, polling())
    f.state.session = true
    await f.machines.refresh()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.fetch).toHaveBeenCalledTimes(2)
    f.machines.open('study')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.machines.snapshot().active).toBe('study')
    expect(f.fetch).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.fetch).toHaveBeenCalledTimes(5)
    f.machines.open(null)
    await vi.advanceTimersByTimeAsync(299_999)
    expect(f.fetch).toHaveBeenCalledTimes(6)
    expect(f.local.enable).not.toHaveBeenCalled()
    expect(f.local.deviceLogin).not.toHaveBeenCalled()
    f.machines.dispose()
  })

  it('rechecks on focus or explicit refresh and coalesces them with a slow periodic status read', async () => {
    const f = fixture({ status: OFF_STATUS }, polling())
    await f.machines.refresh()
    const status = Promise.withResolvers<LocalRemoteStatus>()
    f.local.status.mockReturnValueOnce(status.promise)
    await vi.advanceTimersByTimeAsync(300_000)
    f.owner.emit('focus')
    const manual = f.machines.refresh()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.local.status).toHaveBeenCalledTimes(2)
    status.resolve(OFF_STATUS)
    await manual
    expect(f.fetch).toHaveBeenCalledTimes(2)
    f.state.session = true
    f.owner.emit('focus')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.machines.snapshot().session).toBe('ready')
    expect(f.fetch).toHaveBeenCalledTimes(3)
    f.machines.dispose()
  })

  it('keeps checking the tunnel after enablement and authenticates as soon as it connects', async () => {
    const f = fixture({ status: OFF_STATUS }, polling())
    await f.machines.refresh()
    f.state.status = { ...ONLINE_STATUS, tunnel: { connected: false } }
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.machines.snapshot().session).toBe('connecting')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.local.status).toHaveBeenCalledTimes(3)
    expect(f.fetch).toHaveBeenCalledTimes(2)
    expect(f.local.deviceLogin).not.toHaveBeenCalled()
    f.state.status = ONLINE_STATUS
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.local.deviceLogin).toHaveBeenCalledOnce()
    expect(f.machines.snapshot().session).toBe('ready')
    f.machines.dispose()
  })

  it('does not reuse a failed portal probe for another host', async () => {
    const f = fixture({ status: OFF_STATUS }, polling())
    await f.machines.refresh()
    f.state.status = { ...OFF_STATUS, hostId: 'study', address: 'https://study.h.vibedev.studio/' }
    f.state.session = true
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.machines.snapshot().session).toBe('ready')
    expect(f.machines.snapshot().machines.map(machine => machine.id)).toEqual(['cloud1', 'home', 'attic'])
    f.machines.dispose()
  })

  it('does not switch on after confirmation if a pending refresh finds a working session', async () => {
    const f = fixture({ status: OFF_STATUS }, { ...polling(), confirmConnect: async () => true })
    await f.machines.refresh()
    const list = Promise.withResolvers<ReturnType<typeof response>>()
    f.fetch.mockReturnValueOnce(list.promise)
    f.owner.emit('focus')
    const connect = f.machines.connect()
    await vi.advanceTimersByTimeAsync(0)
    list.resolve(response(200, { machines: f.state.list }))
    await connect
    expect(f.machines.snapshot().session).toBe('ready')
    expect(f.local.enable).not.toHaveBeenCalled()
    f.machines.dispose()
  })

  it('pauses the normal timer during confirmation and the short tunnel checks while hidden', async () => {
    let visible = true
    const answer = Promise.withResolvers<boolean>()
    const f = fixture({ status: OFF_STATUS }, { ...polling(), shouldPoll: () => visible, confirmConnect: () => answer.promise })
    f.state.enableResult = 'offline'
    await f.machines.refresh()
    const connect = f.machines.connect()
    f.owner.emit('focus')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(f.local.status).toHaveBeenCalledOnce()
    answer.resolve(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.local.status).toHaveBeenCalledTimes(2)
    visible = false
    f.owner.emit('hide')
    await vi.advanceTimersByTimeAsync(60_000)
    await connect
    expect(f.local.status).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    f.state.status = ONLINE_STATUS
    visible = true
    f.owner.emit('show')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.machines.snapshot().session).toBe('ready')
    expect(f.local.enable).toHaveBeenCalledOnce()
    f.machines.dispose()
  })

  it('retries old plugin and transient local or portal failures without a focus event', async () => {
    const f = fixture({}, polling())
    f.state.ticketError = 'REMOTE_DEVICE_LOGIN_UNSUPPORTED'
    await f.machines.refresh()
    f.state.ticketError = undefined
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.local.deviceLogin).toHaveBeenCalledTimes(2)
    expect(f.machines.snapshot().session).toBe('ready')
    f.local.status.mockRejectedValueOnce(new Error('host down'))
    await f.machines.refresh()
    f.state.listStatus = 503
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.machines.snapshot().session).toBe('error')
    f.state.listStatus = 200
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.machines.snapshot().session).toBe('ready')
    f.machines.dispose()
  })

  it('stops on hide, minimize, workspace exit or disposal and resumes on show or restore', async () => {
    let visible = true
    const f = fixture({}, { ...polling(), shouldPoll: () => visible })
    f.state.session = true
    await f.machines.refresh()
    for (const [hide, show] of [['hide', 'show'], ['minimize', 'restore']] as const) {
      const calls = f.local.status.mock.calls.length
      visible = false
      f.owner.emit(hide)
      f.owner.emit('focus')
      await vi.advanceTimersByTimeAsync(600_000)
      expect(f.local.status).toHaveBeenCalledTimes(calls)
      expect(vi.getTimerCount()).toBe(0)
      visible = true
      f.owner.emit(show); f.owner.emit('focus')
      await vi.advanceTimersByTimeAsync(0)
      expect(f.local.status).toHaveBeenCalledTimes(calls + 1)
    }
    f.machines.leaveWorkspace()
    expect(vi.getTimerCount()).toBe(0)
    f.machines.enterWorkspace()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    f.machines.dispose(); f.machines.dispose()
    expect(vi.getTimerCount()).toBe(0)
    for (const event of ['hide', 'show', 'minimize', 'restore', 'focus']) expect(f.owner.listenerCount(event)).toBe(0)
  })
})

it('prevents and opens externally everything else, but never non-http schemes', async () => {
  const f = await ready(); f.machines.open('study')
  const contents = f.views[0]!.webContents
  for (const url of [
    'https://example.com/', 'http://study.h.vibedev.studio/', `${PORTAL}/hosts`, `${PORTAL}/hosts/Bad_Id/open`,
    'https://other.h.vibedev.studio/', 'https://study.h.vibedev.studio.evil.com/', 'https://vibedev.studio/login',
  ]) {
    expect(navigate(contents, 'will-navigate', url).preventDefault, url).toHaveBeenCalledOnce()
  }
  expect(f.opened).toHaveLength(7)
  expect(f.opened[0]).toBe('https://example.com/')
  f.opened.length = 0
  expect(navigate(contents, 'will-navigate', 'file:///c:/x').preventDefault).toHaveBeenCalledOnce()
  expect(navigate(contents, 'will-navigate', 'javascript:alert(1)').preventDefault).toHaveBeenCalledOnce()
  expect(navigate(contents, 'will-navigate', 'not a url').preventDefault).toHaveBeenCalledOnce()
  expect(f.opened).toEqual([])
  // Sub-frame redirects are not the policy's business.
  expect(navigate(contents, 'will-redirect', 'https://example.com/', { isMainFrame: false }).preventDefault).not.toHaveBeenCalled()
})

it('denies window.open and opens http(s) externally', async () => {
  const f = await ready(); f.machines.open('study')
  const handler = f.views[0]!.webContents.openHandler!
  expect(handler({ url: 'https://example.com/a' })).toEqual({ action: 'deny' })
  expect(handler({ url: 'https://study.h.vibedev.studio/x' })).toEqual({ action: 'deny' })
  expect(handler({ url: 'mailto:a@b.c' })).toEqual({ action: 'deny' })
  expect(f.opened).toEqual(['https://example.com/a', 'https://study.h.vibedev.studio/x'])
})

it('logs in again through the device login when a view is sent to the portal login', async () => {
  const f = await ready(); f.machines.open('study')
  f.state.now += 100_000
  f.cookies.set.mockClear()
  const contents = f.views[0]!.webContents
  const details = navigate(contents, 'will-redirect', `${PORTAL}/login?return=%2Fhosts%2Fstudy%2Fopen`)
  expect(details.preventDefault).toHaveBeenCalledOnce()
  expect(f.machines.snapshot().reconnect).toBe('loading')
  await wait(); await wait()
  expect(f.machines.snapshot().reconnect).toBeUndefined()
  expect(f.cookies.set).toHaveBeenCalledOnce()
  expect(contents.loadURL).toHaveBeenLastCalledWith(`${FINISH}&return=${encodeURIComponent('/hosts/study/open')}`)
  expect(f.views).toHaveLength(1)
  expect(f.opened).toEqual([])
})

it('closes a view whose login cannot be renewed and brings this computer back; no password page opens', async () => {
  const f = await ready(); f.machines.open('study'); f.machines.open('cloud1')
  const [study, cloud] = [f.views[0]!, f.views[1]!]
  // Remote access was switched off meanwhile: the device login is refused.
  f.state.ticketError = 'REMOTE_TUNNEL_OFFLINE'
  f.state.status = OFF_STATUS; f.state.session = false
  f.owner.webContents.focus.mockClear()
  const loginUrl = `${PORTAL}/login?return=%2Fhosts%2Fcloud1%2Fopen`
  expect(navigate(cloud.webContents, 'will-redirect', loginUrl).preventDefault).toHaveBeenCalledOnce()
  await wait(); await wait()
  expect(cloud.webContents.close).toHaveBeenCalledOnce()
  expect(f.machines.snapshot()).toMatchObject({ active: null, session: 'off' })
  expect(f.owner.webContents.focus).toHaveBeenCalled()
  // Never loaded: the login page, or any VibeDev sign-in host.
  expect(cloud.webContents.loadURL).not.toHaveBeenCalledWith(loginUrl)
  for (const url of ['https://vibedev.studio/oauth/authorize', 'https://accounts.vibedev.studio/x', `${PORTAL}/login`]) {
    expect(navigate(study.webContents, 'will-navigate', url).preventDefault, url).toHaveBeenCalledOnce()
  }
})

it('does not loop when the login does not take: the view closes', async () => {
  const f = await ready(); f.machines.open('study')
  f.state.now += 100_000
  const contents = f.views[0]!.webContents
  const loginUrl = `${PORTAL}/login`
  navigate(contents, 'will-redirect', loginUrl); await wait(); await wait()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  expect(contents.close).not.toHaveBeenCalled()
  f.state.now += 1000
  navigate(contents, 'will-redirect', loginUrl); await wait(); await wait()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  expect(contents.close).toHaveBeenCalledOnce()
  expect(contents.loadURL).not.toHaveBeenCalledWith(loginUrl)
  expect(f.machines.snapshot().active).toBeNull()
})

it('allows only the listed permissions, only for machine origins', async () => {
  const f = await ready()
  const check = f.handlers.check!
  for (const permission of ['clipboard-sanitized-write', 'clipboard-read', 'media', 'fullscreen', 'notifications']) {
    expect(check(null, permission, 'https://study.h.vibedev.studio')).toBe(true)
    expect(check(null, permission, PORTAL)).toBe(true)
  }
  for (const permission of ['geolocation', 'midi', 'openExternal', 'display-capture', 'usb']) {
    expect(check(null, permission, 'https://study.h.vibedev.studio')).toBe(false)
  }
  for (const origin of ['https://example.com', 'http://study.h.vibedev.studio', 'https://a.b.h.vibedev.studio',
    'https://vibedev.studio', 'https://h.vibedev.studio', 'not a url', '']) {
    expect(check(null, 'media', origin), origin).toBe(false)
  }
  const answers: boolean[] = []
  f.handlers.request!(null, 'media', (allowed: boolean) => answers.push(allowed), { requestingUrl: 'https://study.h.vibedev.studio/page' })
  f.handlers.request!(null, 'media', (allowed: boolean) => answers.push(allowed), { requestingUrl: 'https://example.com/' })
  f.handlers.request!(null, 'geolocation', (allowed: boolean) => answers.push(allowed), { requestingUrl: 'https://study.h.vibedev.studio/' })
  expect(answers).toEqual([true, false, false])
})

it('denies every permission while no portal is known', () => {
  const f = fixture()
  expect(f.handlers.check!(null, 'media', 'https://study.h.vibedev.studio')).toBe(false)
})

it('removes a view that closed itself and falls back to this computer', async () => {
  const f = await ready(); f.machines.open('study')
  f.owner.webContents.focus.mockClear()
  f.views[0]!.webContents.close()
  expect(f.machines.snapshot().active).toBeNull()
  expect(f.owner.webContents.focus).toHaveBeenCalled()
  f.machines.open('study')
  expect(f.views).toHaveLength(2)
})

it('switches remote access on through the local plugin settings, with the plugin\'s code on failure', async () => {
  const requests: { path: string; method: string | undefined; body: unknown }[] = []
  const answers = [{ status: 200, body: { enabled: true } }, { status: 401, body: { code: 'REMOTE_AUTH_REQUIRED' } }, undefined]
  const access = createLocalRemoteAccess(async (path, init) => {
    const body: unknown = init?.body === undefined ? undefined : JSON.parse(init.body)
    requests.push({ path, method: init?.method, body })
    const answer = answers.shift()
    return answer === undefined ? undefined : { status: answer.status, json: async () => answer.body }
  })
  await access.enable()
  await expect(access.enable()).rejects.toMatchObject({ code: 'REMOTE_AUTH_REQUIRED' })
  await expect(access.enable()).rejects.toMatchObject({ code: 'REMOTE_HOST_UNAVAILABLE' })
  expect(requests[0]).toEqual({ path: '/api/vibedev-remote-access/settings', method: 'POST', body: { enabled: true } })
})

it('reads the local plugin: 404 means not installed, errors carry the code', async () => {
  const requests: string[] = []
  const answers: ({ status: number; body: unknown } | undefined)[] = [
    { status: 404, body: {} },
    { status: 200, body: { signedIn: false, signingIn: true, enabled: false } },
    { status: 200, body: { signedIn: true, hostId: 'home', portal: PORTAL, address: 'https://home.h.vibedev.studio/', tunnel: { connected: true }, extra: 1 } },
    undefined,
    { status: 401, body: { code: 'REMOTE_AUTH_REQUIRED' } },
    { status: 400, body: { code: 'REMOTE_TUNNEL_OFFLINE' } },
    { status: 503, body: 'x' },
    { status: 404, body: { error: { code: 'NOT_FOUND' } } },
    { status: 200, body: { request: 'R', secret: 'S', hostId: 'home', portal: PORTAL, hostSuffix: 'h.vibedev.studio', expiresIn: 60 } },
  ]
  const access = createLocalRemoteAccess(async (path, init) => {
    requests.push(`${init?.method ?? 'GET'} ${path}`)
    const answer = answers.shift()
    return answer === undefined ? undefined : { status: answer.status, json: async () => answer.body }
  })
  expect(await access.status()).toBeUndefined()
  expect(await access.status()).toEqual({ signedIn: false, signingIn: true, enabled: false, hostId: '', portal: '' })
  expect(await access.status()).toEqual({ signedIn: true, hostId: 'home', portal: PORTAL, address: 'https://home.h.vibedev.studio/', tunnel: { connected: true } })
  expect(await access.status()).toBeUndefined()
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'REMOTE_AUTH_REQUIRED' })
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'REMOTE_TUNNEL_OFFLINE' })
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'HTTP_503' })
  // A plugin older than 0.3.0 has no such route.
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'REMOTE_DEVICE_LOGIN_UNSUPPORTED' })
  expect(await access.deviceLogin()).toEqual({ request: 'R', secret: 'S', hostId: 'home', portal: PORTAL, hostSuffix: 'h.vibedev.studio' })
  expect(requests).toEqual(['GET /api/vibedev-remote-access/status', 'GET /api/vibedev-remote-access/status',
    'GET /api/vibedev-remote-access/status', 'GET /api/vibedev-remote-access/status',
    'POST /api/vibedev-remote-access/device-login', 'POST /api/vibedev-remote-access/device-login',
    'POST /api/vibedev-remote-access/device-login', 'POST /api/vibedev-remote-access/device-login', 'POST /api/vibedev-remote-access/device-login'])
})
