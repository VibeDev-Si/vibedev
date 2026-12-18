/**
 * VibeDev: the owner's other machines as tabs in the Windows and macOS captions.
 *
 * Every machine other than this computer is the remote VibeDev web page of that machine, reached through the VibeDev
 * Edge (`https://<id>.h.vibedev.studio`) and shown in its own WebContentsView laid over the window below the caption
 * (the geometry of update-overlay.ts). Switching only toggles visibility; nothing reloads. All views share one
 * persistent partition (portal session cookie, device cookie) that nothing else uses.
 *
 * The main process alone decides: the machine list and the portal session (the preload only shows a snapshot,
 * machines-protocol.ts), the device login that turns this computer's own remote-access plugin into a portal session,
 * the navigation policy of every view and the permissions of the partition. Everything native (session, view,
 * system browser) is injected, so the tests run without Electron.
 *
 * An existing portal session works even with inbound access switched off. If the portal requires a new login,
 * the caption offers to connect, which turns access on only after the owner confirms. No password page opens here.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { BrowserWindow, Session, View, WebContents, WebContentsView } from 'electron'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { MACHINE_ID, type MachineTab, type MachinesSnapshot } from './machines-protocol.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'

/** The persistent partition of every machine view: portal session cookie, device cookie. Nothing else uses it. */
export const MACHINES_PARTITION = 'persist:vibedev-machines'

/** Cookie that binds a device login to the browser that started it (the portal compares its hash). */
export const DEVICE_LOGIN_BIND_COOKIE = '__Host-vd_dl_bind'
/** The Edge's browser device cookie: the machine views' device id. */
const DEVICE_COOKIE = '__Host-vd_device'
const DEVICE_ID = /^dev_[A-Za-z0-9_-]{16,64}$/

/** How long after a failed device login the next one is not tried. */
export const DEVICE_LOGIN_BACKOFF_MS = 60_000

/** A visible caption showing this computer still needs to discover sign-ins and other machines. */
const IDLE_POLL_MS = 5 * 60_000
/** Retry a known 401 even without a window event or a change to the local switch or tunnel. */
const PORTAL_RECHECK_MS = 15 * 60_000

/** A second login interception this soon after a device login means the login did not take: no loop. */
const RELOGIN_LOOP_MS = 15_000
/** The hidden device-login document must finish within this time. */
const LOAD_TIMEOUT_MS = 30_000
/** Edge and local plugin requests give up after this time. */
const REQUEST_TIMEOUT_MS = 15_000
const MAX_MACHINES = 64
const NAME_LENGTH = 64
const WORKSPACE_LENGTH = 256
/** The Edge host suffix when the plugin does not state its address. */
const DEFAULT_HOST_SUFFIX = 'h.vibedev.studio'
/** Opaque white: a machine page is not transparent while it loads. */
const VIEW_BACKGROUND = '#ffffff'

/** The only permissions a machine origin may use. */
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-sanitized-write', 'clipboard-read', 'media', 'fullscreen', 'notifications',
])
/** After switching remote access on, how long to wait for this computer's tunnel, and how often to look. */
const CONNECT_TIMEOUT_MS = 20_000
const CONNECT_POLL_MS = 500

/** A device login that did not succeed, with the error code the plugin or the Edge gave. */
export class DeviceLoginError extends HarnessError {
  /** @param code - Stable code such as REMOTE_TUNNEL_OFFLINE, REMOTE_DEVICE_LOGIN_REFUSED or HTTP_503. */
  constructor(code: string) {
    super(`vibedev machines: device login failed (${code})`, code)
    this.name = 'DeviceLoginError'
  }
}

/** What this computer's remote-access plugin reports (GET /api/vibedev-remote-access/status). */
export interface LocalRemoteStatus {
  readonly signedIn: boolean
  /** True during a local sign-in attempt; otherwise absent, including on older plugins. */
  readonly signingIn?: boolean
  /** Whether this computer accepts inbound access. A missing switch does not confirm that access is off. */
  readonly enabled?: boolean
  /** This computer's host id; empty while not signed in. */
  readonly hostId: string
  /** Portal origin such as https://remote.vibedev.studio; empty while not signed in. */
  readonly portal: string
  /** `https://<hostId>.<hostSuffix>/`. */
  readonly address?: string
  readonly tunnel?: { readonly connected: boolean }
}

/** A one-time device login ticket from this computer's plugin (POST /api/vibedev-remote-access/device-login). */
export interface LocalDeviceLoginTicket {
  readonly request: string
  readonly secret: string
  readonly hostId: string
  readonly portal: string
  readonly hostSuffix: string
}

/** This computer's own remote-access plugin, reached with the owner's Host cookie. */
export interface LocalRemoteAccess {
  /** @returns The plugin status, or undefined when the plugin is not installed (or the Host is not up yet). */
  status(): Promise<LocalRemoteStatus | undefined>
  /** @returns A ticket for one device login. @throws DeviceLoginError with the plugin's code. */
  deviceLogin(): Promise<LocalDeviceLoginTicket>
  /** Switch remote access to this computer on, as its owner does on the Remote access page. @throws DeviceLoginError. */
  enable(): Promise<void>
}

/** The request function behind {@link createLocalRemoteAccess}: undefined while the local Host is not ready. */
export type LocalRequest = (path: string, init?: LocalRequestInit) => Promise<LocalResponse | undefined>
/** The request of {@link LocalRequest}. */
export interface LocalRequestInit { method?: string; headers?: Record<string, string>; body?: string }
/** The part of a response the local plugin client reads. */
export interface LocalResponse { readonly status: number; json(): Promise<unknown> }

const STATUS_PATH = '/api/vibedev-remote-access/status'
const DEVICE_LOGIN_PATH = '/api/vibedev-remote-access/device-login'
const SETTINGS_PATH = '/api/vibedev-remote-access/settings'

/**
 * @param request - Sends a request to this computer's Host with the owner's cookie.
 * @returns The local remote-access plugin interface.
 */
export function createLocalRemoteAccess(request: LocalRequest): LocalRemoteAccess {
  return {
    async status() {
      const response = await request(STATUS_PATH)
      if (response === undefined || response.status === 404) return undefined
      if (response.status !== 200) throw /* plain-error: Callers drop a failed status read: a refresh shows the error state, the tunnel wait asks again. */ new Error(`vibedev machines: plugin status ${String(response.status)}`)
      const body = record(await response.json())
      if (body === undefined) throw /* plain-error: Callers drop a failed status read: a refresh shows the error state, the tunnel wait asks again. */ new Error('vibedev machines: invalid plugin status')
      const tunnel = record(body.tunnel)
      return {
        signedIn: body.signedIn === true,
        ...(body.signingIn === true ? { signingIn: true } : {}),
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        hostId: typeof body.hostId === 'string' ? body.hostId : '',
        portal: typeof body.portal === 'string' ? body.portal : '',
        ...(typeof body.address === 'string' ? { address: body.address } : {}),
        ...(tunnel === undefined ? {} : { tunnel: { connected: tunnel.connected === true } }),
      }
    },
    async deviceLogin() {
      const response = await request(DEVICE_LOGIN_PATH, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })
      if (response === undefined) throw new DeviceLoginError('REMOTE_HOST_UNAVAILABLE')
      // A remote-access plugin older than 0.3.0 has no device login (the desktop ships a newer one).
      if (response.status === 404 || response.status === 405) throw new DeviceLoginError('REMOTE_DEVICE_LOGIN_UNSUPPORTED')
      const body = record(await response.json().catch(() => undefined))
      if (response.status !== 200) throw new DeviceLoginError(errorCode(body, response.status))
      if (body === undefined || typeof body.request !== 'string' || typeof body.secret !== 'string'
        || typeof body.hostId !== 'string' || typeof body.portal !== 'string') {
        throw new DeviceLoginError('REMOTE_DEVICE_LOGIN_INVALID')
      }
      return {
        request: body.request, secret: body.secret, hostId: body.hostId, portal: body.portal,
        hostSuffix: typeof body.hostSuffix === 'string' ? body.hostSuffix : DEFAULT_HOST_SUFFIX,
      }
    },
    async enable() {
      const response = await request(SETTINGS_PATH, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
      })
      if (response === undefined) throw new DeviceLoginError('REMOTE_HOST_UNAVAILABLE')
      if (response.status === 200) return
      const body = record(await response.json().catch(() => undefined))
      throw new DeviceLoginError(errorCode(body, response.status))
    },
  }
}

/** The part of the machines partition the manager uses (the real Electron Session fits). */
export type MachineSession = Pick<Session, 'fetch' | 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>
  & { readonly cookies: Pick<Session['cookies'], 'set' | 'get'> }

/** Everything native, injected. */
export interface MachinesNative {
  /** @returns The persistent machines partition. */
  session(): MachineSession
  /** @returns A new view of that partition: sandboxed, isolated, no preload. */
  createView(): WebContentsView
  /** @param url - An http(s) URL for the system browser. */
  openExternal(url: string): void | Promise<void>
}

/** The product window the views are laid over. */
export type MachinesOwner = Pick<BrowserWindow, 'getContentBounds' | 'isDestroyed'>
  & Pick<EventEmitter, 'on' | 'off' | 'once'> & {
    readonly webContents: Pick<WebContents, 'focus'>
    readonly contentView: Pick<View, 'addChildView' | 'removeChildView'>
  }

/** Construction options of {@link DesktopMachines}. */
export interface DesktopMachinesOptions {
  readonly native: MachinesNative
  readonly local: LocalRemoteAccess
  /** Receives a snapshot after every change. */
  readonly send: (snapshot: MachinesSnapshot) => void
  /** The caption height the views start below. Default: the Windows titlebar. */
  readonly captionHeight?: () => number
  /** Epoch milliseconds. Default: Date.now. */
  readonly now?: () => number
  /** Fill of a view while its page loads (the window's theme fill, so a dark window does not flash white). */
  readonly background?: () => string
  /** Called once for every machine view: keys such as F12 attach here. */
  readonly onView?: (contents: WebContents) => void
  /**
   * Asks the owner whether to switch remote access to this computer on (the caption's connect entry). Resolves true
   * only for an explicit yes. Default: always no, so nothing is ever switched on without asking.
   */
  readonly confirmConnect?: () => Promise<boolean>
  /** Tells the owner that connecting failed, with the plugin's or the Edge's code. Default: nothing. */
  readonly connectFailed?: (code: string) => void
  /** Active tab and sign-in refresh interval in milliseconds. Omit to disable automatic caption refreshes. */
  readonly pollMs?: number
  /** Whether the window can refresh automatically. Show, restore and focus resume polling. Default: always. */
  readonly shouldPoll?: () => boolean
}

interface Edge {
  /** Portal origin, no trailing slash. */
  readonly portal: string
  readonly portalHost: string
  readonly hostId: string
  readonly hostSuffix: string
}

/** One of the views: a machine tab, or the short-lived hidden device-login document. */
interface Entry {
  readonly kind: 'machine' | 'hidden'
  readonly id: string | null
  readonly view: WebContentsView
  readonly contents: WebContents
  readonly attached: boolean
  relogging: boolean
  reloginAt: number
  retry?: { state: NonNullable<MachinesSnapshot['reconnect']> }
  dropped: boolean
}

type Verdict = { readonly kind: 'allow' | 'login' | 'external' | 'block' }
  | { readonly kind: 'switch'; readonly id: string; readonly workspace: string | undefined }
const ALLOW: Verdict = { kind: 'allow' }
const LOGIN: Verdict = { kind: 'login' }
const EXTERNAL: Verdict = { kind: 'external' }
const BLOCK: Verdict = { kind: 'block' }

interface NavigationEvent { preventDefault(): void; readonly url?: string; readonly isMainFrame?: boolean }

type EdgeList = { readonly kind: 'ok'; readonly machines: readonly MachineTab[] } | { readonly kind: 'unauthorized' }
  | { readonly kind: 'error' }

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** @returns The plugin's or the Edge's error code (`{ code }` or `{ error: { code } }`), else HTTP_<status>. */
function errorCode(body: Record<string, unknown> | undefined, status: number): string {
  const code = body?.code ?? record(body?.error)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : `HTTP_${String(status)}`
}

/** @returns A display name: no control characters, at most 64 characters, the id when nothing is left. */
function cleanName(value: unknown, fallback: string): string {
  const text = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
    : ''
  const clipped = Array.from(text).slice(0, NAME_LENGTH).join('').trim()
  return clipped === '' ? fallback : clipped
}

/** @returns The Edge's machine list, validated; invalid entries are dropped. */
function parseMachines(body: unknown): readonly MachineTab[] | undefined {
  const list = record(body)?.machines
  if (!Array.isArray(list)) return undefined
  const seen = new Set<string>()
  const machines: MachineTab[] = []
  for (const item of list) {
    const entry = record(item)
    const id = entry?.id
    if (entry === undefined || typeof id !== 'string' || !MACHINE_ID.test(id) || seen.has(id)) continue
    if (entry.kind !== 'cloud' && entry.kind !== 'computer') continue
    seen.add(id)
    const lastSeen = entry.lastSeen
    machines.push({
      id, name: cleanName(entry.name, id), kind: entry.kind, online: entry.online === true,
      ...(typeof lastSeen === 'number' && Number.isFinite(lastSeen) && lastSeen > 0 ? { lastSeen } : {}),
    })
    if (machines.length >= MAX_MACHINES) break
  }
  return machines
}

/** @returns The portal and host naming of a plugin status, or undefined when it is not usable. */
function parseEdge(status: LocalRemoteStatus): Edge | undefined {
  if (!MACHINE_ID.test(status.hostId)) return undefined
  let portal: URL
  try { portal = new URL(status.portal) } catch { return undefined }
  if (portal.protocol !== 'https:' || portal.username !== '' || portal.password !== '') return undefined
  let hostSuffix = DEFAULT_HOST_SUFFIX
  if (status.address !== undefined) {
    let host = ''
    try {
      host = new URL(status.address).hostname
    } catch (_addressNotUrl) {
      // An address that is not a URL names no host suffix; the default suffix stays, as for a plugin that states none.
    }
    if (host.startsWith(`${status.hostId}.`) && host.length > status.hostId.length + 1) hostSuffix = host.slice(status.hostId.length + 1)
  }
  return { portal: portal.origin, portalHost: portal.host, hostId: status.hostId, hostSuffix }
}

function isLoginPath(path: string): boolean { return path === '/login' || path.startsWith('/login/') }

/** Manages the machine views, portal session and machine list of the desktop caption. */
export class DesktopMachines {
  private readonly native: MachinesNative
  private readonly local: LocalRemoteAccess
  private readonly sendSnapshot: (snapshot: MachinesSnapshot) => void
  private readonly captionHeight: () => number
  private readonly now: () => number
  private readonly background: () => string
  private readonly onView: ((contents: WebContents) => void) | undefined
  private readonly pollMs: number | undefined
  private readonly shouldPoll: () => boolean
  private poll: ReturnType<typeof setTimeout> | undefined
  private portalRetryAt = 0
  private signingIn = false
  private readonly browser: MachineSession
  private owner: MachinesOwner | undefined
  private edge: Edge | undefined
  /** The Edge's list, as given: this computer is only left out of the snapshot. */
  private listed: readonly MachineTab[] = []
  private session: MachinesSnapshot['session'] = 'ready'
  private available = false
  private active: string | null = null
  private readonly views = new Map<string, Entry>()
  private inflight: Promise<void> | undefined
  private loginChain: Promise<unknown> = Promise.resolve()
  private loginBlockedUntil = 0
  /** The code of the last failed device login, for the connect failure message. */
  private lastFailure: string | undefined
  /** A connect (confirm, switch on, wait for the tunnel) is running. */
  private connecting = false
  private readonly confirmConnect: () => Promise<boolean>
  private readonly connectFailed: (code: string) => void
  private lastSent: string | undefined
  private disposed = false
  private workspace = 0
  private suspended = false
  private loginView: Entry | undefined
  /** True after dispose (a method, so that a flow resuming after an await does not trust a narrowed flag). */
  private isStopped(): boolean { return this.disposed }
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private readonly layoutAll = (): void => { for (const entry of this.attachedEntries()) this.layout(entry) }
  private readonly focusFront = (): void => { this.focusFrontView() }
  private readonly ownerClosed = (): void => { this.releaseOwner() }

  /** @param options - Injected native adapter, local plugin, snapshot sink, caption height and clock. */
  constructor(options: DesktopMachinesOptions) {
    this.native = options.native
    this.local = options.local
    this.sendSnapshot = options.send
    this.captionHeight = options.captionHeight ?? (() => WINDOWS_TITLEBAR_HEIGHT)
    this.now = options.now ?? Date.now
    this.background = options.background ?? (() => VIEW_BACKGROUND)
    this.onView = options.onView
    this.confirmConnect = options.confirmConnect ?? (() => Promise.resolve(false))
    this.connectFailed = options.connectFailed ?? (() => undefined)
    this.pollMs = options.pollMs
    this.shouldPoll = options.shouldPoll ?? (() => true)
    this.browser = options.native.session()
    this.browser.setPermissionRequestHandler((_contents, permission, callback, details) => {
      callback(this.permitted(permission, details.requestingUrl))
    })
    this.browser.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
      this.permitted(permission, requestingOrigin))
  }

  /**
   * Lay the views over this window (a previous window's views are released).
   * @param owner - The product window; its 'resize' moves the views, 'focus' returns the keyboard to the one in front.
   */
  bind(owner: MachinesOwner): void {
    if (this.isStopped()) return
    this.releaseOwner()
    this.owner = owner
    owner.on('resize', this.layoutAll)
    owner.on('focus', this.focusFront)
    owner.on('focus', this.refreshWhenVisible)
    owner.on('show', this.refreshWhenVisible)
    owner.on('restore', this.refreshWhenVisible)
    owner.on('hide', this.stopPolling)
    owner.on('minimize', this.stopPolling)
    owner.once('closed', this.ownerClosed)
    this.schedulePoll()
  }

  /** @returns What the caption shows now. */
  snapshot(): MachinesSnapshot {
    const own = this.edge?.hostId
    const others = this.listed.filter(machine => machine.id !== own)
    const front = this.active === null ? undefined : this.views.get(this.active)
    const reconnect = front?.relogging ? 'loading' : front?.retry?.state
    return Object.freeze({
      available: this.available,
      machines: Object.freeze([...others.filter(m => m.kind === 'cloud'), ...others.filter(m => m.kind !== 'cloud')]),
      active: this.active,
      ...(reconnect === undefined ? {} : { reconnect }),
      session: this.session,
    })
  }

  /** @returns The web contents of the machine view in front, undefined for this computer. */
  activeContents(): WebContents | undefined {
    const front = this.active === null ? undefined : this.views.get(this.active)
    return front === undefined || front.contents.isDestroyed() ? undefined : front.contents
  }

  /** Forget the previous workspace before a reused window can show its welcome screen. */
  leaveWorkspace(): void {
    if (this.disposed || this.suspended) return
    this.workspace++
    this.suspended = true
    this.stopPolling()
    this.portalRetryAt = 0
    this.signingIn = false
    this.inflight = undefined
    this.connecting = false
    this.loginBlockedUntil = 0
    this.lastFailure = undefined
    if (this.loginView !== undefined) this.drop(this.loginView)
    this.becomeUnavailable()
  }

  /** Only the remote-access plugin decides whether the new workspace has a machine session. */
  enterWorkspace(): void {
    if (!this.suspended || this.disposed) return
    this.suspended = false
    if (this.shouldPoll()) void this.refresh()
  }

  private stale(workspace: number): boolean {
    return this.disposed || this.suspended || this.workspace !== workspace
  }

  private canPoll(): boolean {
    return !this.disposed && !this.suspended && !this.connecting && this.owner !== undefined
      && !this.owner.isDestroyed() && this.shouldPoll()
  }

  /** Refresh on Host readiness and window or tab activation, unless automatic refreshes are paused. */
  readonly refreshWhenVisible = (): void => {
    if (this.pollMs !== undefined && this.canPoll()) void this.refresh()
  }

  private readonly stopPolling = (): void => {
    if (this.poll !== undefined) clearTimeout(this.poll)
    this.poll = undefined
  }

  private schedulePoll(): void {
    this.stopPolling()
    if (this.pollMs === undefined || this.inflight !== undefined || !this.canPoll()) return
    let delay = IDLE_POLL_MS
    if (this.session === 'error') delay = DEVICE_LOGIN_BACKOFF_MS
    else if (this.signingIn || this.session === 'connecting' || this.active !== null) delay = this.pollMs
    this.poll = setTimeout(() => {
      this.poll = undefined
      if (this.canPoll()) void this.readStatus()
    }, delay)
    this.poll.unref()
  }

  /**
   * Explicit requests also recheck a known 401, even when joining a pending periodic status read.
   * @returns Completion of the refresh, including a device login it had to run.
   */
  refresh(): Promise<void> {
    this.portalRetryAt = 0
    return this.readStatus()
  }

  private readStatus(): Promise<void> {
    if (this.disposed || this.suspended) return Promise.resolve()
    if (this.inflight !== undefined) return this.inflight
    this.stopPolling()
    const workspace = this.workspace
    this.inflight = this.doRefresh(workspace).catch(() => {
      if (!this.stale(workspace)) this.fail()
    }).finally(() => {
      if (this.workspace !== workspace) return
      this.inflight = undefined
      this.schedulePoll()
    })
    return this.inflight
  }

  /**
   * Show a machine (or this computer).
   * @param id - A listed, online machine; null shows this computer (本机). Anything else is ignored.
   * @param workspace - A Workspace for the remote page to open on arrival.
   */
  open(id: string | null, workspace?: string): void {
    const owner = this.owner
    if (this.isStopped() || owner === undefined || owner.isDestroyed()) return
    const previous = this.active === null ? undefined : this.views.get(this.active)
    if (id === null) {
      if (previous) delete previous.retry
      this.active = null
      this.applyVisibility()
      owner.webContents.focus()
      this.publish()
      this.refreshWhenVisible()
      return
    }
    const edge = this.edge
    const machine = this.snapshot().machines.find(candidate => candidate.id === id)
    if (edge === undefined || machine === undefined || !machine.online) return
    if (previous && (this.active !== id || workspace !== undefined)) delete previous.retry
    const url = this.openUrl(edge, id, workspace)
    let entry = this.views.get(id)
    if (entry === undefined) {
      entry = this.createEntry('machine', id, true)
      this.views.set(id, entry)
      this.load(entry, url)
    } else if (workspace !== undefined) {
      this.load(entry, url)
    }
    this.active = id
    this.applyVisibility()
    this.focusFrontView()
    this.publish()
    this.refreshWhenVisible()
  }

  /**
   * Re-enter just the current remote page via the trusted portal. A normal tab switch never reloads it.
   * @param id - machine displayed when the owner pressed the button, not a navigation URL.
   * @returns after loading, failing or abandoning the request on a switch.
   */
  async reconnect(id: string): Promise<void> {
    const entry = this.views.get(id)
    const edge = this.edge
    if (!this.available || this.active !== id || !entry || !edge || this.suspended || this.disposed
      || entry.retry?.state === 'loading' || entry.relogging || entry.contents.isDestroyed()) return
    const retry: NonNullable<Entry['retry']> = { state: 'loading' }
    const current = (): boolean => this.active === id && this.views.get(id) === entry && entry.retry === retry
      && !entry.dropped && !entry.contents.isDestroyed() && !this.disposed && !this.suspended
    entry.retry = retry
    this.publish()
    try {
      // A suspended laptop can have a stale offline flag or a stale portal login. Refresh never enables remote access.
      await this.refresh()
      if (!current()) return
      if (this.session !== 'ready' || this.edge?.portal !== edge.portal || this.edge.hostId !== edge.hostId
        || this.edge.hostSuffix !== edge.hostSuffix) {
        retry.state = 'failed'
        return
      }
      if (!this.snapshot().machines.some(machine => machine.id === id && machine.online)) {
        retry.state = 'offline'
        return
      }
      // Never replay a stale handoff, URL supplied by a page, or a one-shot workspace creation request.
      await this.loadWithin(entry, this.openUrl(edge, id, undefined))
      if (current()) delete entry.retry
    } catch {
      if (current()) retry.state = 'failed'
    } finally {
      if (this.active === id && this.views.get(id) === entry) this.publish()
    }
  }

  /**
   * The caption's connect entry: only while remote access is switched off (session 'off'), and only once the owner
   * confirms. Then remote access is switched on, the tunnel awaited and the device login run. One at a time; a
   * failure is told to the owner.
   * @returns Completion of the whole connect.
   */
  async connect(): Promise<void> {
    if (this.isStopped() || this.session !== 'off' || this.connecting) return
    const workspace = this.workspace
    this.connecting = true
    this.stopPolling()
    try {
      if (!await this.confirmConnect() || this.stale(workspace)) return
      // A read already in progress can discover an existing portal session before we switch inbound access on.
      await this.inflight
      if (this.stale(workspace) || this.snapshot().session !== 'off') return
      this.session = 'connecting'
      this.publish()
      try {
        await this.local.enable()
      } catch (error) {
        if (this.stale(workspace)) return
        this.session = 'off'
        this.publish()
        this.connectFailed(error instanceof DeviceLoginError ? error.code : 'REMOTE_CONNECT_FAILED')
        return
      }
      await this.waitForTunnel(workspace)
      if (this.stale(workspace)) return
      // An earlier failed login does not hold back a confirmed connection. A hidden window resumes on activation.
      this.loginBlockedUntil = 0
      if (!this.shouldPoll()) return
      // A manual read can still be waiting for a portal reply to a pre-connection status.
      const pending = this.inflight
      if (pending !== undefined) {
        await pending
        if (this.stale(workspace) || !this.shouldPoll()) return
      }
      const session = this.snapshot().session
      if (pending === undefined || session === 'off' || session === 'connecting') await this.refresh()
      // (snapshot(): the refresh changed the session.)
      if (!this.stale(workspace) && this.snapshot().session === 'error') this.connectFailed(this.lastFailure ?? 'REMOTE_CONNECT_FAILED')
    } finally {
      if (this.workspace === workspace) {
        this.connecting = false
        this.schedulePoll()
      }
    }
  }

  /** Remove and close every view and release the window; the manager answers nothing afterwards. */
  dispose(): void {
    this.disposed = true
    this.stopPolling()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    if (this.loginView !== undefined) this.drop(this.loginView)
    this.dropAll()
    this.releaseOwner()
  }

  // ---- list and session ----

  private async doRefresh(workspace: number): Promise<void> {
    const status = await this.local.status()
    if (this.stale(workspace)) return
    this.signingIn = status?.signingIn === true
    if (status === undefined || !status.signedIn) { this.becomeUnavailable(); return }
    const edge = parseEdge(status)
    if (edge === undefined) { this.fail(); return }
    // The inbound switch alone says nothing about an existing portal session. Only reuse an actual 401 from
    // this same portal and host while the reason a new device login was impossible still holds.
    const stillOff = this.session === 'off' && status.enabled === false
    const stillConnecting = this.session === 'connecting' && status.enabled === true && status.tunnel?.connected === false
    if ((stillOff || stillConnecting) && this.now() < this.portalRetryAt && this.edge?.portal === edge.portal
      && this.edge.hostId === edge.hostId && this.edge.hostSuffix === edge.hostSuffix) return
    this.portalRetryAt = 0
    this.edge = edge
    this.available = true
    let list = await this.fetchList(edge)
    if (this.stale(workspace)) return
    if (list.kind === 'unauthorized') {
      if (status.enabled !== true || status.tunnel?.connected !== true) {
        this.session = status.enabled === true ? 'connecting' : 'off'
        this.portalRetryAt = this.now() + PORTAL_RECHECK_MS
        this.publish()
        return
      }
      if (this.now() < this.loginBlockedUntil) {
        this.session = 'error'
        this.publish()
        return
      }
      this.session = 'connecting'
      this.publish()
      try {
        await this.deviceLogin('/account')
        if (this.stale(workspace)) return
        list = await this.fetchList(edge)
        if (list.kind === 'unauthorized') throw new DeviceLoginError('REMOTE_SESSION_NOT_SET')
      } catch (error) {
        if (!this.stale(workspace)) this.loginFailed(error)
        return
      }
    }
    if (this.stale(workspace)) return
    if (list.kind === 'ok') {
      this.apply(list.machines)
      this.session = 'ready'
    } else {
      this.session = 'error'
    }
    this.publish()
  }

  private loginFailed(error: unknown): void {
    const code = error instanceof DeviceLoginError ? error.code : 'REMOTE_DEVICE_LOGIN_FAILED'
    this.lastFailure = code
    // The tunnel dropped between the status and the login: it reconnects by itself, and the next look logs in.
    if (code === 'REMOTE_TUNNEL_OFFLINE') {
      this.session = 'connecting'
      this.publish()
      return
    }
    this.loginBlockedUntil = this.now() + DEVICE_LOGIN_BACKOFF_MS
    this.session = 'error'
    this.publish()
  }

  /** Poll only while the window is visible; an unfinished connection resumes at the normal connecting interval. */
  private async waitForTunnel(workspace: number): Promise<void> {
    for (let waited = 0; waited < CONNECT_TIMEOUT_MS; waited += CONNECT_POLL_MS) {
      if (this.stale(workspace) || !this.shouldPoll()) return
      const status = await this.local.status().catch(() => undefined)
      if (this.stale(workspace) || status?.tunnel?.connected === true) return
      await this.sleep(CONNECT_POLL_MS)
    }
  }

  /** A timer that dispose() cancels (the waiting flow then never resumes). */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.timers.delete(timer); resolve() }, ms)
      this.timers.add(timer)
    })
  }

  private fail(): void {
    if (this.isStopped()) return
    this.session = 'error'
    this.publish()
  }

  private becomeUnavailable(): void {
    const hadFront = this.active !== null
    this.dropAll()
    this.edge = undefined
    this.listed = []
    this.available = false
    this.active = null
    this.session = 'ready'
    if (hadFront) this.owner?.webContents.focus()
    this.publish()
  }

  /** Take a fresh list; machines that left it lose their view. */
  private apply(machines: readonly MachineTab[]): void {
    this.listed = machines
    const own = this.edge?.hostId
    const ids = new Set(machines.filter(machine => machine.id !== own).map(machine => machine.id))
    let lostFront = false
    for (const [id, entry] of [...this.views]) {
      if (ids.has(id)) {
        if (entry.retry?.state === 'offline' && machines.some(machine => machine.id === id && machine.online)) delete entry.retry
        continue
      }
      if (id === this.active) { this.active = null; lostFront = true }
      this.drop(entry)
    }
    if (lostFront) {
      this.applyVisibility()
      this.owner?.webContents.focus()
    }
  }

  private async fetchList(edge: Edge): Promise<EdgeList> {
    try {
      const response = await this.browser.fetch(`${edge.portal}/__vibedev_edge/machines`, {
        credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (response.status === 401) return { kind: 'unauthorized' }
      if (response.status !== 200) return { kind: 'error' }
      const machines = parseMachines(await response.json())
      return machines === undefined ? { kind: 'error' } : { kind: 'ok', machines }
    } catch {
      return { kind: 'error' }
    }
  }

  // ---- device login ----

  /** Run the device logins one at a time: they share the one bind cookie of the partition. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.loginChain.then(task, task)
    this.loginChain = next.catch(() => undefined)
    return next
  }

  /**
   * This computer vouches for its owner: ticket from the plugin, device login at the Edge, then the finish URL is
   * loaded in a document of the partition so that the portal session cookie lands there.
   * @param returnPath - Where the finish URL returns to.
   * @param target - The view to load it in; without one, a hidden view that is destroyed after the load.
   */
  private deviceLogin(returnPath: string, target?: Entry): Promise<void> {
    const workspace = this.workspace
    return this.serial(async () => {
      if (this.stale(workspace)) return
      const ticket = await this.local.deviceLogin()
      if (this.stale(workspace)) return
      const edge = this.edge
      if (edge === undefined || ticket.hostId !== edge.hostId || new URL(ticket.portal).origin !== edge.portal) {
        throw new DeviceLoginError('REMOTE_PORTAL_MISMATCH')
      }
      const bind = randomBytes(32).toString('base64url')
      const bindHash = createHash('sha256').update(bind).digest('base64url')
      await this.browser.cookies.set({
        url: edge.portal, name: DEVICE_LOGIN_BIND_COOKIE, value: bind,
        secure: true, httpOnly: true, path: '/', sameSite: 'lax',
      })
      // The machine views' device id stays the same across logins (the Edge's device cookie in this partition), so a
      // computer that approved it once is not asked again; this computer approves it while it confirms the login.
      const device = await this.deviceId(edge.portal)
      if (this.stale(workspace)) return
      const response = await this.browser.fetch(`${edge.portal}/device-login`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'omit', cache: 'no-store',
        redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ host: edge.hostId, request: ticket.request, secret: ticket.secret, bind_hash: bindHash,
          ...device === undefined ? {} : { device } }),
      }).catch(() => { throw new DeviceLoginError('REMOTE_EDGE_UNREACHABLE') })
      const body = record(await response.json().catch(() => undefined))
      if (this.stale(workspace)) return
      if (response.status !== 200) throw new DeviceLoginError(errorCode(body, response.status))
      const finish = body?.finish
      if (typeof finish !== 'string' || !finish.startsWith(`${edge.portal}/device-login/finish?code=`)) {
        throw new DeviceLoginError('REMOTE_DEVICE_LOGIN_INVALID')
      }
      const url = `${finish}&return=${encodeURIComponent(returnPath)}`
      if (target !== undefined) {
        if (target.dropped || target.contents.isDestroyed()) throw new DeviceLoginError('REMOTE_VIEW_CLOSED')
        this.load(target, url)
        return
      }
      const hidden = this.createEntry('hidden', null, false)
      this.loginView = hidden
      try { await this.loadWithin(hidden, url) } finally { this.loginView = undefined; this.drop(hidden) }
    })
  }

  /** The Edge's device cookie of this partition, when it has a well-formed one. */
  private async deviceId(portal: string): Promise<string | undefined> {
    try {
      const [cookie] = await this.browser.cookies.get({ url: portal, name: DEVICE_COOKIE })
      return cookie !== undefined && DEVICE_ID.test(cookie.value) ? cookie.value : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The view's page asked for the portal login: its session ended. Log in again. When that is not possible the view
   * closes and this computer comes to the front; a fresh look then shows why in the caption (switched off: the
   * connect entry). No password page opens here.
   */
  private async relogin(entry: Entry): Promise<void> {
    if (entry.relogging || entry.id === null) return
    // A guarded login redirect cancels loadURL. The login flow, not that cancelled navigation, owns the result.
    delete entry.retry
    entry.relogging = true
    if (entry.id === this.active) this.publish()
    try {
      if (this.now() < this.loginBlockedUntil || this.now() - entry.reloginAt < RELOGIN_LOOP_MS) {
        throw new DeviceLoginError('REMOTE_DEVICE_LOGIN_BACKOFF')
      }
      entry.reloginAt = this.now()
      await this.deviceLogin(`/hosts/${entry.id}/open`, entry)
    } catch (error) {
      if (this.isStopped() || entry.dropped || entry.contents.isDestroyed()) return
      if (!(error instanceof DeviceLoginError && error.code === 'REMOTE_DEVICE_LOGIN_BACKOFF')) this.loginFailed(error)
      this.dropEntry(entry)
      void this.refresh()
    } finally {
      entry.relogging = false
      if (!entry.dropped && entry.id === this.active) this.publish()
    }
  }

  // ---- views ----

  private openUrl(edge: Edge, id: string, workspace: string | undefined): string {
    const base = `${edge.portal}/hosts/${id}/open`
    return workspace === undefined ? base : `${base}?workspace=${encodeURIComponent(workspace)}`
  }

  private createEntry(kind: Entry['kind'], id: string | null, attach: boolean): Entry {
    const view = this.native.createView()
    const contents = view.webContents
    const entry: Entry = { kind, id, view, contents, attached: attach, relogging: false,
      reloginAt: Number.NEGATIVE_INFINITY, dropped: false }
    view.setBackgroundColor(this.background())
    contents.setWindowOpenHandler(({ url }) => { this.sendExternal(entry, url); return { action: 'deny' } })
    const guard = (event: NavigationEvent, url?: string): void => { this.guard(entry, event, url) }
    contents.on('will-navigate', guard)
    contents.on('will-redirect', guard)
    contents.on('render-process-gone', (_event, details) => {
      if (details.reason !== 'clean-exit') this.dropEntry(entry)
    })
    contents.on('destroyed', () => { this.dropEntry(entry, false) })
    if (attach) {
      // Below the overlays that are added later (update document, platform view).
      this.owner?.contentView.addChildView(view, 0)
      this.layout(entry)
      this.onView?.(contents)
    }
    return entry
  }

  /** A view that closed on its own (the page's window.close, a renderer crash) or is being closed. */
  private dropEntry(entry: Entry, close = true): void {
    if (entry.dropped) return
    const wasActive = entry.kind === 'machine' && entry.id === this.active
    this.drop(entry, close)
    if (this.isStopped()) return
    if (wasActive) this.active = null
    this.applyVisibility()
    if (wasActive) {
      this.owner?.webContents.focus()
      this.publish()
    }
  }

  private drop(entry: Entry, close = true): void {
    if (entry.dropped) return
    entry.dropped = true
    if (entry.kind === 'machine' && entry.id !== null && this.views.get(entry.id) === entry) this.views.delete(entry.id)
    const owner = this.owner
    if (entry.attached && owner !== undefined && !owner.isDestroyed()) owner.contentView.removeChildView(entry.view)
    if (close && !entry.contents.isDestroyed()) entry.contents.close({ waitForBeforeUnload: false })
  }

  private dropAll(): void {
    for (const entry of [...this.views.values()]) this.drop(entry)
  }

  private releaseOwner(): void {
    const owner = this.owner
    if (owner === undefined) return
    this.stopPolling()
    this.owner = undefined
    owner.off('resize', this.layoutAll)
    owner.off('focus', this.focusFront)
    owner.off('focus', this.refreshWhenVisible)
    owner.off('show', this.refreshWhenVisible)
    owner.off('restore', this.refreshWhenVisible)
    owner.off('hide', this.stopPolling)
    owner.off('minimize', this.stopPolling)
    owner.off('closed', this.ownerClosed)
    // The views belong to that window: they are gone with it.
    for (const entry of [...this.views.values()]) this.abandon(entry)
    this.views.clear()
    if (this.active !== null) { this.active = null; if (!this.isStopped()) this.publish() }
  }

  /** Close a view whose window is gone: nothing to detach. */
  private abandon(entry: Entry): void {
    entry.dropped = true
    if (!entry.contents.isDestroyed()) entry.contents.close({ waitForBeforeUnload: false })
  }

  private *attachedEntries(): Iterable<Entry> {
    yield* this.views.values()
  }

  private layout(entry: Entry): void {
    const owner = this.owner
    if (owner === undefined || owner.isDestroyed()) return
    const { width, height } = owner.getContentBounds()
    const top = this.captionHeight()
    entry.view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) })
  }

  /** The view in front is visible, every other one hidden. */
  private applyVisibility(): void {
    for (const entry of this.views.values()) entry.view.setVisible(entry.id === this.active)
  }

  private focusFrontView(): void {
    const front = this.active === null ? undefined : this.views.get(this.active)
    if (front !== undefined && !front.contents.isDestroyed()) front.contents.focus()
    else if (this.owner !== undefined && !this.owner.isDestroyed()) this.owner.webContents.focus()
  }

  private load(entry: Entry, url: string): void {
    // A navigation that is replaced or refused rejects with ERR_ABORTED; the page shows its own error otherwise.
    entry.contents.loadURL(url).catch(() => undefined)
  }

  /** Bound hidden login and owner-requested page loads by LOAD_TIMEOUT_MS. */
  private loadWithin(entry: Entry, url: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.timers.delete(timer); reject(new DeviceLoginError('REMOTE_LOAD_TIMEOUT')) }, LOAD_TIMEOUT_MS)
      this.timers.add(timer)
      const done = (): void => { clearTimeout(timer); this.timers.delete(timer) }
      entry.contents.loadURL(url).then(() => { done(); resolve() }, () => { done(); reject(new DeviceLoginError('REMOTE_LOAD_FAILED')) })
    })
  }

  // ---- navigation policy ----

  private guard(entry: Entry, event: NavigationEvent, fallbackUrl: string | undefined): void {
    if (event.isMainFrame === false) return
    const url = event.url ?? fallbackUrl ?? ''
    const verdict = this.verdict(entry, url)
    if (verdict.kind === 'allow') return
    event.preventDefault()
    if (verdict.kind === 'switch') {
      const own = this.edge?.hostId
      this.open(verdict.id === own ? null : verdict.id, verdict.workspace)
    } else if (verdict.kind === 'login') {
      void this.relogin(entry)
    } else if (verdict.kind === 'external') {
      this.sendExternal(entry, url)
    }
  }

  private verdict(entry: Entry, raw: string): Verdict {
    let url: URL
    try { url = new URL(raw) } catch { return BLOCK }
    if (url.protocol === 'http:') return entry.kind === 'hidden' ? BLOCK : EXTERNAL
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return BLOCK
    const edge = this.edge
    const foreign = entry.kind === 'hidden' ? BLOCK : EXTERNAL
    if (edge === undefined) return foreign
    if (url.origin === edge.portal) {
      const path = url.pathname
      if (entry.kind === 'hidden') return path === '/device-login/finish' || path === '/account' ? ALLOW : BLOCK
      if (path === '/account' || path === '/device-login/finish') return ALLOW
      // The portal session ended: the device login replaces it (never the web sign-in).
      if (isLoginPath(path)) return LOGIN
      // The portal's landing (the Edge's offline page links "回到云端" there) is the one-window shell in a browser:
      // here it is the cloud tab, else this computer.
      if (path === '/' || path === '/app/open') {
        const cloud = this.snapshot().machines.find(machine => machine.kind === 'cloud' && machine.online)
        return { kind: 'switch', id: cloud?.id ?? edge.hostId, workspace: undefined }
      }
      const open = /^\/hosts\/([^/]+)\/open\/?$/.exec(path)
      if (open?.[1] === undefined) return EXTERNAL
      if (open[1] === entry.id) return ALLOW
      if (!MACHINE_ID.test(open[1])) return EXTERNAL
      const workspace = url.searchParams.get('workspace') ?? undefined
      const valid = workspace !== undefined && workspace.length > 0 && workspace.length <= WORKSPACE_LENGTH
        && !/[\u0000-\u001f\u007f]/.test(workspace)
      return { kind: 'switch', id: open[1], workspace: valid ? workspace : undefined }
    }
    if (entry.kind === 'machine' && entry.id !== null && url.host === `${entry.id}.${edge.hostSuffix}`) return ALLOW
    return foreign
  }

  private sendExternal(entry: Entry, url: string): void {
    if (entry.kind === 'hidden' || !/^https?:\/\//i.test(url)) return
    try {
      void Promise.resolve(this.native.openExternal(url)).catch(() => undefined)
    } catch (_openRefused) {
      // Handing a link to the system browser is best effort: a refusal changes no view, tab or session here.
    }
  }

  // ---- permissions ----

  /** @returns Whether the permission may be used by the origin: machine origins and a short list only. */
  private permitted(permission: string, origin: string): boolean {
    const edge = this.edge
    if (edge === undefined || !ALLOWED_PERMISSIONS.has(permission)) return false
    let url: URL
    try { url = new URL(origin) } catch { return false }
    if (url.protocol !== 'https:') return false
    if (url.host === edge.portalHost) return true
    const suffix = `.${edge.hostSuffix}`
    if (!url.hostname.endsWith(suffix)) return false
    return url.port === '' && MACHINE_ID.test(url.hostname.slice(0, -suffix.length))
  }

  private publish(): void {
    if (this.isStopped()) return
    const snapshot = this.snapshot()
    const key = JSON.stringify(snapshot)
    if (key === this.lastSent) return
    this.lastSent = key
    this.sendSnapshot(snapshot)
  }
}
