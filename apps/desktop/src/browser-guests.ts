/** Main-process ownership and fixed isolation policy for Sidebar webview guests. */
import { randomUUID } from 'node:crypto'
import { app, session, type BrowserWindow, type Session, type WebContents } from 'electron'
import type { DesktopBrowserLeaseId, DesktopBrowserOpenRequest, DesktopBrowserReservation } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import { DESKTOP_IPC } from './ipc.ts'

/** VibeDev: where a guest's main-frame navigation comes from, a server redirect or one of its documents. */
export type DesktopGuestNavigationSource = { readonly kind: 'redirect' } | { readonly kind: 'document'; readonly url: string }

/**
 * VibeDev: navigation and window decisions for a guest another shell feature reserves (Messages). The lease keeps the
 * attachment checks and locked web preferences of Sidebar browser guests.
 */
export interface DesktopGuestPolicy {
  /**
   * @param guest - The attached guest.
   * @param url - Requested main-frame URL.
   * @param source - The redirect or the document that started the navigation.
   * @returns Whether the navigation proceeds; false stops it, and the policy may continue the request itself.
   */
  navigate(guest: WebContents, url: string, source: DesktopGuestNavigationSource): boolean
  /**
   * The guest asked for a new window; the guest never opens one.
   * @param guest - The attached guest.
   * @param url - Requested URL.
   */
  open(guest: WebContents, url: string): void
}

interface GuestLease {
  readonly owner: WebContents
  readonly partition: string
  /** VibeDev: present for a guest whose navigation another shell feature decides. */
  readonly policy?: DesktopGuestPolicy
  attached: boolean
  guest?: WebContents
  releaseInput?: () => void
}

function initiatorUrl(initiator: Electron.WebFrameMain | null | undefined, guest: WebContents): string {
  try {
    return initiator?.url ?? guest.getURL()
  } catch (_error) {
    // A disposed initiator frame has no URL; the guest's committed document stands for it.
    return guest.getURL()
  }
}

/** Owns workspace storage partitions independently from individual tab guests. */
/** Window dispositions a feature-owned guest's policy is asked to open: a new tab, in front or behind, or a new window. */
const FEATURE_OPEN_DISPOSITIONS: ReadonlySet<string> = new Set(['foreground-tab', 'background-tab', 'new-window'])

export class DesktopBrowserGuests {
  private readonly partitions = new Map<string, string>()
  private readonly leases = new Map<DesktopBrowserLeaseId, GuestLease>()

  /** @param hostUrl - current authenticated DSH Host, which guests cannot request. */
  constructor(private readonly hostUrl: () => string | undefined) {}

  /**
   * Reserve one guest in a workspace's process-lifetime partition.
   * @param owner - authenticated primary application WebContents.
   * @param workspace - workspace identity received over IPC.
   * @returns opaque lease and the partition approved for it.
   */
  acquire(owner: WebContents, workspace: unknown): DesktopBrowserReservation {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('desktop browser: a workspace storage identity is required')
    }
    let partition = this.partitions.get(workspace)
    if (partition === undefined) {
      partition = `dsh-sidebar-browser-${randomUUID()}`
      this.configureSession(session.fromPartition(partition))
      this.partitions.set(workspace, partition)
    }
    const lease = randomUUID() as DesktopBrowserLeaseId
    this.leases.set(lease, { owner, partition, attached: false })
    return { lease, partition }
  }

  /**
   * VibeDev: reserve one guest in a partition its caller has configured; the policy decides its navigation.
   * @param owner - authenticated primary application WebContents.
   * @param partition - configured partition of the guest.
   * @param policy - navigation and window decisions for the guest.
   * @returns opaque lease, released like any other.
   */
  reserve(owner: WebContents, partition: string, policy: DesktopGuestPolicy): DesktopBrowserLeaseId {
    const lease = randomUUID() as DesktopBrowserLeaseId
    this.leases.set(lease, { owner, partition, policy, attached: false })
    return lease
  }

  /**
   * VibeDev: the guest attached to a current lease.
   * @param owner - the lease's owner.
   * @param id - lease to look up.
   * @returns the live guest, or undefined when the lease is released, foreign, or not yet attached.
   */
  attachedGuest(owner: WebContents, id: DesktopBrowserLeaseId): WebContents | undefined {
    const lease = this.leases.get(id)
    return lease?.owner === owner && lease.guest !== undefined && !lease.guest.isDestroyed() ? lease.guest : undefined
  }

  /**
   * VibeDev: whether a lease is still held.
   * @param id - lease to look up.
   * @returns false once the lease is released, its guest destroyed, or its owner navigated or closed.
   */
  holds(id: DesktopBrowserLeaseId): boolean {
    return this.leases.has(id)
  }

  /**
   * Release only a lease issued to this application window; workspace storage survives.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   */
  async release(owner: WebContents, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const key = id as DesktopBrowserLeaseId
    const lease = this.leases.get(key)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    lease.releaseInput?.()
    this.leases.delete(key)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      const destroyed = new Promise<void>((resolve) => { guest.once('destroyed', resolve) })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /**
   * Install attachment checks before the application document can create a webview.
   * @param window - primary application window.
   * @param attachInput - attaches native input after guest ownership is verified and returns its disposer.
   */
  bind(window: BrowserWindow, attachInput: (guest: WebContents, name: DesktopBrowserLeaseId) => () => void): void {
    const owner = window.webContents
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#')
        ? params.src.slice('about:blank#'.length) : ''
      const lease = this.leases.get(id as DesktopBrowserLeaseId)
      if (lease === undefined || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault()
        return
      }
      lease.attached = true
      // Keep Electron's allowpopups dispatch flag; the guest handler still denies native windows.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true,
        devTools: !app.isPackaged,
      })
      params.httpreferrer = ''
      // VibeDev fork: Electron also loads `src` with the element's `useragent` attribute, which sets the guest's user
      // agent from then on; a feature-owned guest (Messages) loses it, Sidebar browser guests keep upstream behavior.
      // The other request-shaping attributes become preferences, which are replaced above.
      if (lease.policy !== undefined) params.useragent = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      let attachedLease: DesktopBrowserLeaseId | undefined
      // VibeDev: the policy of a feature-owned lease keeps deciding after that lease is released.
      let attachedPolicy: DesktopGuestPolicy | undefined
      // The first document is an inert about:blank carrying the approved lease.
      // Bind on the main-process event before the renderer can navigate the ready guest.
      guest.once('dom-ready', () => {
        const url = guest.getURL()
        const id = (url.startsWith('about:blank#') ? url.slice('about:blank#'.length) : '') as DesktopBrowserLeaseId
        const lease = this.leases.get(id)
        if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        lease.guest = guest
        attachedLease = id
        attachedPolicy = lease.policy
        lease.releaseInput = attachInput(guest, id)
        guest.once('destroyed', () => { lease.releaseInput?.(); this.leases.delete(id) })
      })
      // VibeDev: a released feature-owned guest navigates nowhere while it closes.
      const featureNavigation = (url: string, source: DesktopGuestNavigationSource): boolean | undefined => {
        if (attachedPolicy === undefined) return undefined
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        return lease?.guest === guest && attachedPolicy.navigate(guest, url, source)
      }
      guest.setWindowOpenHandler(({ url, postBody, disposition }) => {
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        if (attachedPolicy !== undefined) {
          // VibeDev: only a request for a new tab or a new window goes to the feature's policy. Electron reports every
          // disposition other than the current tab here, save-to-disk and other included; those open nothing.
          if (lease?.guest === guest && postBody === undefined && FEATURE_OPEN_DISPOSITIONS.has(disposition)) {
            attachedPolicy.open(guest, url)
          }
          return { action: 'deny' }
        }
        if (attachedLease !== undefined && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed()
          && postBody === undefined && this.allowedNavigation(url)) {
          const request: DesktopBrowserOpenRequest = { lease: attachedLease, url: new URL(url).href }
          owner.send(DESKTOP_IPC.browserOpenRequested, request)
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (!event.isMainFrame) return
        const allowed = featureNavigation(event.url, { kind: 'document', url: initiatorUrl(event.initiator, guest) })
        if (!(allowed ?? this.allowedNavigation(event.url))) event.preventDefault()
      })
      guest.on('will-redirect', (event, url, _inPlace, mainFrame) => {
        if (!mainFrame) return
        if (!(featureNavigation(url, { kind: 'redirect' }) ?? this.allowedNavigation(url))) event.preventDefault()
      })
      guest.on('will-attach-webview', (event) => { event.preventDefault() })
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
    })
    const releaseAll = (): void => {
      for (const [id, lease] of this.leases) {
        if (lease.owner === owner) void this.release(owner, id).catch((error: unknown) => { console.error(error) })
      }
    }
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  private configureSession(browserSession: Session): void {
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.setDevicePermissionHandler(() => false)
    browserSession.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    browserSession.on('will-download', (event) => { event.preventDefault() })
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url)
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
      callback({ cancel: network
        ? url.username !== '' || url.password !== '' || this.isApplicationHost(url)
        : !['about:', 'data:', 'blob:'].includes(url.protocol) })
    })
  }

  private allowedNavigation(value: string): boolean {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === ''
      && !this.isApplicationHost(url)
  }

  private isApplicationHost(url: URL): boolean {
    const value = this.hostUrl()
    if (value === undefined) return false
    const host = new URL(value)
    return url.port === host.port
      && (url.hostname === host.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  }
}
