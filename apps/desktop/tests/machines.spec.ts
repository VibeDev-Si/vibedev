import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import type { WebContentsView } from 'electron'
import {
  createLocalRemoteAccess, DesktopMachines, DeviceLoginError, DEVICE_LOGIN_BACKOFF_MS,
  type DesktopMachinesOptions, type LocalRemoteAccess, type LocalRemoteStatus, type MachineSession, type MachinesOwner,
} from '../src/machines.ts'
import { MACHINE_ID, type MachinesSnapshot } from '../src/machines-protocol.ts'

const PORTAL = 'https://remote.vibedev.studio'
const FINISH = `${PORTAL}/device-login/finish?code=CODE1`

const ONLINE_STATUS: LocalRemoteStatus = {
  signedIn: true, hostId: 'home', portal: PORTAL, address: 'https://home.h.vibedev.studio/', tunnel: { connected: true },
}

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
  extra: Pick<DesktopMachinesOptions, 'background' | 'onView' | 'pollMs' | 'shouldPoll'> = {}) {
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
    deviceLoginPost: { status: 200, body: { code: 'CODE1', finish: FINISH, expiresIn: 60 } as unknown },
    ticketError: undefined as string | undefined,
    now: 1_000_000,
  }
  const local: LocalRemoteAccess & { deviceLogin: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn> } = {
    status: vi.fn(async () => state.status),
    deviceLogin: vi.fn(async () => {
      if (state.ticketError !== undefined) throw new DeviceLoginError(state.ticketError)
      return { request: 'REQ', secret: 'SEC', hostId: 'home', portal: PORTAL, hostSuffix: 'h.vibedev.studio' }
    }),
  }
  const cookies = {
    set: vi.fn(async (_cookie: Record<string, unknown>) => {}),
    get: vi.fn(async (_filter: { url: string; name: string }) => [] as { value: string }[]),
  }
  const handlers: { request?: (...args: unknown[]) => void; check?: (...args: unknown[]) => boolean } = {}
  const fetch = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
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
  const init = post[1] as unknown as { body: string; credentials: string; headers: Record<string, string> }
  expect(init.credentials).toBe('omit')
  expect(JSON.parse(init.body)).toEqual({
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
    expect((JSON.parse((post[1] as unknown as { body: string }).body) as { device?: string }).device).toBe(sent)
  }
})

it('refuses a finish URL that is not on the portal', async () => {
  const f = fixture()
  f.state.deviceLoginPost = { status: 200, body: { code: 'C', finish: 'https://evil.example/device-login/finish?code=C' } }
  await f.machines.refresh()
  expect(f.views).toHaveLength(0)
  expect(f.machines.snapshot().session).toBe('error')
})

it('offers the web sign-in when this computer has a remote-access plugin without device login (older than 0.3.0)', async () => {
  const f = fixture()
  f.state.ticketError = 'REMOTE_DEVICE_LOGIN_UNSUPPORTED'
  await f.machines.refresh()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  expect(f.machines.snapshot()).toMatchObject({ available: true, session: 'sign-in' })
})

it('goes to sign-in when the tunnel is off or the login says so, and backs off for 60 s after a failed login', async () => {
  const f = fixture({ status: { ...ONLINE_STATUS, tunnel: { connected: false } } })
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('sign-in')
  expect(f.local.deviceLogin).not.toHaveBeenCalled()

  f.state.status = ONLINE_STATUS; f.state.ticketError = 'REMOTE_TUNNEL_OFFLINE'
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('sign-in')
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()

  f.state.now += DEVICE_LOGIN_BACKOFF_MS - 1
  await f.machines.refresh()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  expect(f.machines.snapshot().session).toBe('sign-in')

  f.state.now += 1; f.state.ticketError = undefined
  await f.machines.refresh()
  expect(f.local.deviceLogin).toHaveBeenCalledTimes(2)
  expect(f.machines.snapshot().session).toBe('ready')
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
    `${PORTAL}/account`, `${PORTAL}/oidc/callback?code=1`, 'https://study.h.vibedev.studio/some/page?x=1',
  ]) {
    expect(navigate(contents, event, url).preventDefault, url).not.toHaveBeenCalled()
  }
  expect(f.opened).toEqual([])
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

it('polls the list while shouldPoll holds and stops on dispose', async () => {
  vi.useFakeTimers()
  try {
    let visible = true
    const f = fixture({}, { pollMs: 1000, shouldPoll: () => visible })
    f.state.session = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.local.status).toHaveBeenCalledTimes(1)
    visible = false
    await vi.advanceTimersByTimeAsync(3000)
    expect(f.local.status).toHaveBeenCalledTimes(1)
    visible = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.local.status).toHaveBeenCalledTimes(2)
    f.machines.dispose(); f.machines.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.local.status).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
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
  await wait(); await wait()
  expect(f.cookies.set).toHaveBeenCalledOnce()
  expect(contents.loadURL).toHaveBeenLastCalledWith(`${FINISH}&return=${encodeURIComponent('/hosts/study/open')}`)
  expect(f.views).toHaveLength(1)
  expect(f.opened).toEqual([])
})

it('falls back to the web sign-in for that view only, and ends it when the machine is back', async () => {
  const f = await ready(); f.machines.open('study'); f.machines.open('cloud1')
  const [study, cloud] = [f.views[0]!.webContents, f.views[1]!.webContents]
  f.state.ticketError = 'REMOTE_TUNNEL_OFFLINE'
  const loginUrl = `${PORTAL}/login?return=%2Fhosts%2Fcloud1%2Fopen`
  navigate(cloud, 'will-redirect', loginUrl)
  await wait(); await wait()
  expect(cloud.loadURL).toHaveBeenLastCalledWith(loginUrl)
  expect(f.machines.snapshot().session).toBe('sign-in')
  // Now the VibeDev sign-in hosts and the portal login are allowed in that view…
  expect(navigate(cloud, 'will-navigate', 'https://vibedev.studio/oauth/authorize').preventDefault).not.toHaveBeenCalled()
  expect(navigate(cloud, 'will-navigate', 'https://accounts.vibedev.studio/x').preventDefault).not.toHaveBeenCalled()
  expect(navigate(cloud, 'will-navigate', `${PORTAL}/login`).preventDefault).not.toHaveBeenCalled()
  // …and still not in the other one, nor anything else.
  expect(navigate(study, 'will-navigate', 'https://vibedev.studio/oauth/authorize').preventDefault).toHaveBeenCalledOnce()
  expect(navigate(cloud, 'will-navigate', 'https://example.com/').preventDefault).toHaveBeenCalledOnce()
  // Back on its machine: the allowance ends and the list is read again.
  const calls = f.local.status.mock.calls.length
  cloud.emit('did-navigate', {}, 'https://cloud1.h.vibedev.studio/')
  expect(navigate(cloud, 'will-navigate', 'https://vibedev.studio/oauth/authorize').preventDefault).toHaveBeenCalledOnce()
  await wait()
  expect(f.local.status.mock.calls.length).toBe(calls + 1)
})

it('does not loop when the login does not take', async () => {
  const f = await ready(); f.machines.open('study')
  f.state.now += 100_000
  const contents = f.views[0]!.webContents
  const loginUrl = `${PORTAL}/login`
  navigate(contents, 'will-redirect', loginUrl); await wait(); await wait()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  f.state.now += 1000
  navigate(contents, 'will-redirect', loginUrl); await wait(); await wait()
  expect(f.local.deviceLogin).toHaveBeenCalledOnce()
  expect(contents.loadURL).toHaveBeenLastCalledWith(loginUrl)
})

it('signs in on the web only while the session is sign-in, in a view that is not a tab', async () => {
  const f = fixture({ status: { ...ONLINE_STATUS, tunnel: { connected: false } } })
  f.machines.signIn()
  expect(f.views).toHaveLength(0)
  await f.machines.refresh()
  expect(f.machines.snapshot().session).toBe('sign-in')
  f.machines.signIn()
  expect(f.views).toHaveLength(1)
  const view = f.views[0]!
  expect(f.owner.contentView.addChildView).toHaveBeenCalledWith(view, 0)
  expect(view.webContents.loadURL).toHaveBeenCalledWith(`${PORTAL}/login?return=/account`)
  expect(view.setVisible).toHaveBeenLastCalledWith(true)
  expect(f.machines.snapshot().active).toBeNull()
  f.machines.signIn()
  expect(f.views).toHaveLength(1)
  // The sign-in pages are allowed, others are not.
  expect(navigate(view.webContents, 'will-navigate', 'https://sso.vibedev.studio/x').preventDefault).not.toHaveBeenCalled()
  expect(navigate(view.webContents, 'will-navigate', 'https://example.com/').preventDefault).toHaveBeenCalledOnce()
  // It closes on the account page and the list is read again.
  f.state.session = true; f.state.status = ONLINE_STATUS
  view.webContents.emit('did-navigate', {}, `${PORTAL}/account`)
  await wait(); await wait()
  expect(view.webContents.close).toHaveBeenCalledOnce()
  expect(f.owner.contentView.removeChildView).toHaveBeenCalledWith(view)
  expect(f.machines.snapshot().session).toBe('ready')
})

it('shows the web sign-in over the machine views and back again', async () => {
  const f = await ready(); f.machines.open('study')
  ;(f.machines as unknown as { session: string }).session = 'sign-in'
  f.machines.signIn()
  expect(f.views[0]!.setVisible).toHaveBeenLastCalledWith(false)
  f.machines.open('study')
  expect(f.views[1]!.webContents.close).toHaveBeenCalledOnce()
  expect(f.views[0]!.setVisible).toHaveBeenLastCalledWith(true)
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

it('reads the local plugin: 404 means not installed, errors carry the code', async () => {
  const requests: string[] = []
  const answers: ({ status: number; body: unknown } | undefined)[] = [
    { status: 404, body: {} },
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
  expect(await access.status()).toEqual({ signedIn: true, hostId: 'home', portal: PORTAL, address: 'https://home.h.vibedev.studio/', tunnel: { connected: true } })
  expect(await access.status()).toBeUndefined()
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'REMOTE_AUTH_REQUIRED' })
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'REMOTE_TUNNEL_OFFLINE' })
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'HTTP_503' })
  // A plugin older than 0.3.0 has no such route.
  await expect(access.deviceLogin()).rejects.toMatchObject({ code: 'REMOTE_DEVICE_LOGIN_UNSUPPORTED' })
  expect(await access.deviceLogin()).toEqual({ request: 'R', secret: 'S', hostId: 'home', portal: PORTAL, hostSuffix: 'h.vibedev.studio' })
  expect(requests).toEqual(['GET /api/vibedev-remote-access/status', 'GET /api/vibedev-remote-access/status', 'GET /api/vibedev-remote-access/status',
    'POST /api/vibedev-remote-access/device-login', 'POST /api/vibedev-remote-access/device-login',
    'POST /api/vibedev-remote-access/device-login', 'POST /api/vibedev-remote-access/device-login', 'POST /api/vibedev-remote-access/device-login'])
})
