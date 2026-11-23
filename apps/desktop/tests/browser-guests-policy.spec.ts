/** VibeDev: guests whose navigation a shell feature decides keep the Sidebar browser's attachment checks. */
import { EventEmitter } from 'node:events'
import type { DesktopBrowserLeaseId, DesktopBrowserReservation } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { DesktopBrowserGuests, type DesktopGuestNavigationSource } from '../src/browser-guests.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'

vi.mock('electron', () => ({
  app: { isPackaged: true },
  session: { fromPartition: vi.fn(() => ({
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(), on: vi.fn(), webRequest: { onBeforeRequest: vi.fn() },
  })) },
}))

type ContentsFixture = EventEmitter & Pick<WebContents, 'isDestroyed' | 'getURL' | 'setWindowOpenHandler' | 'close' | 'send'>
type PolicyFixture = {
  navigate(guest: ContentsFixture, url: string, source: DesktopGuestNavigationSource): boolean
  open(guest: ContentsFixture, url: string): void
}
// Electron is substituted at module load; fixtures implement the native members the guest owner uses.
type GuestsFixture = {
  acquire(owner: ContentsFixture, workspace: unknown): DesktopBrowserReservation
  reserve(owner: ContentsFixture, partition: string, policy: PolicyFixture): DesktopBrowserLeaseId
  attachedGuest(owner: ContentsFixture, id: DesktopBrowserLeaseId): ContentsFixture | undefined
  holds(id: DesktopBrowserLeaseId): boolean
  release(owner: ContentsFixture, id: unknown): Promise<void>
  bind(window: { webContents: ContentsFixture }, attachInput: (guest: ContentsFixture, name: DesktopBrowserLeaseId) => () => void): void
}

function contents() {
  const state: { url: string; destroyed: boolean; opened?: Parameters<WebContents['setWindowOpenHandler']>[0] } = { url: 'about:blank', destroyed: false }
  const send = vi.fn()
  const fake: ContentsFixture = Object.assign(new EventEmitter(), {
    isDestroyed: () => state.destroyed,
    getURL: () => state.url,
    setWindowOpenHandler: (handler: Parameters<WebContents['setWindowOpenHandler']>[0]) => { state.opened = handler },
    close: () => { state.destroyed = true; fake.emit('destroyed') },
    send,
  })
  /** A window request; Electron also reports save-to-disk, a disposition its typings omit. */
  const open = (url: string, disposition: Electron.HandlerDetails['disposition'] | 'save-to-disk' = 'foreground-tab', postBody?: Electron.PostBody) =>
    state.opened?.({ url, disposition, postBody } as Electron.HandlerDetails)
  return { fake, state, send, open }
}

function attach(owner: ContentsFixture, lease: string, partition: string) {
  const event = { preventDefault: vi.fn() }
  const preferences: Record<string, unknown> = { preload: '/guest-preload.js', nodeIntegration: true, disablePopups: false }
  // The element's attributes as Electron 44.11.5 passes them (unchanged since 44.7.0); it loads src with httpreferrer and
  // useragent as options.
  const params: Record<string, unknown> = { src: `about:blank#${lease}`, partition, httpreferrer: 'https://evil.example/', useragent: 'Other/1.0' }
  owner.emit('will-attach-webview', event, preferences, params)
  const guest = contents()
  if (event.preventDefault.mock.calls.length === 0) {
    owner.emit('did-attach-webview', {}, guest.fake)
    guest.state.url = `about:blank#${lease}`
    guest.fake.emit('dom-ready')
  }
  return { event, preferences, params, guest }
}

function fixture() {
  const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:4123/') as GuestsFixture
  const owner = contents()
  guests.bind({ webContents: owner.fake }, () => () => {})
  const policy = { navigate: vi.fn<PolicyFixture['navigate']>(() => false), open: vi.fn<PolicyFixture['open']>() }
  return { guests, owner, policy }
}

describe('feature-owned guests', () => {
  it('lock web preferences and accept only their own partition, once', () => {
    const f = fixture()
    const lease = f.guests.reserve(f.owner.fake, 'persist:vdm-test', f.policy)
    expect(attach(f.owner.fake, lease, 'persist:other').event.preventDefault).toHaveBeenCalled()
    const attached = attach(f.owner.fake, lease, 'persist:vdm-test')
    expect(attached.event.preventDefault).not.toHaveBeenCalled()
    expect(attached.preferences).toEqual(expect.objectContaining({ partition: 'persist:vdm-test', nodeIntegration: false, sandbox: true,
      contextIsolation: true, webviewTag: false, disableDialogs: true, disablePopups: false }))
    expect(attached.preferences).not.toHaveProperty('preload')
    // The Messages guest preload (preload-messages-guest.ts) relies on this: a session's frame preloads stay out of subframes.
    expect(attached.preferences).toEqual(expect.objectContaining({ nodeIntegrationInSubFrames: false }))
    // Electron's first load of a feature guest carries no referrer and no user agent the element chose.
    expect(attached.params).toEqual(expect.objectContaining({ httpreferrer: '', useragent: '' }))
    expect(attach(f.owner.fake, lease, 'persist:vdm-test').event.preventDefault).toHaveBeenCalled()
    expect(f.guests.attachedGuest(f.owner.fake, lease)).toBe(attached.guest.fake)
    expect(f.guests.attachedGuest(contents().fake, lease)).toBeUndefined()
  })

  it('ask their policy about main-frame navigations and window requests', () => {
    const f = fixture()
    const lease = f.guests.reserve(f.owner.fake, 'persist:vdm-test', f.policy)
    const { guest } = attach(f.owner.fake, lease, 'persist:vdm-test')
    const redirect = { preventDefault: vi.fn() }
    guest.fake.emit('will-redirect', redirect, 'https://account.example.org/consent', false, true)
    expect(f.policy.navigate).toHaveBeenLastCalledWith(guest.fake, 'https://account.example.org/consent', { kind: 'redirect' })
    expect(redirect.preventDefault).toHaveBeenCalledOnce()
    f.policy.navigate.mockReturnValueOnce(true)
    const navigation = { url: 'https://chat.example.org/', isMainFrame: true, initiator: { url: 'https://chat.example.org/#/home' }, preventDefault: vi.fn() }
    guest.fake.emit('will-frame-navigate', navigation)
    expect(f.policy.navigate).toHaveBeenLastCalledWith(guest.fake, 'https://chat.example.org/', { kind: 'document', url: 'https://chat.example.org/#/home' })
    expect(navigation.preventDefault).not.toHaveBeenCalled()
    guest.fake.emit('will-frame-navigate', { ...navigation, isMainFrame: false })
    guest.fake.emit('will-redirect', redirect, 'https://cdn.example.net/', false, false)
    expect(f.policy.navigate).toHaveBeenCalledTimes(2)
    expect(guest.open('https://docs.example.net/')).toEqual({ action: 'deny' })
    expect(f.policy.open).toHaveBeenCalledExactlyOnceWith(guest.fake, 'https://docs.example.net/')
    expect(f.owner.send).not.toHaveBeenCalled()
  })

  it('hand only tab and window requests to their policy, never a save-to-disk, a form POST or another disposition', () => {
    const f = fixture()
    const lease = f.guests.reserve(f.owner.fake, 'persist:vdm-test', f.policy)
    const { guest } = attach(f.owner.fake, lease, 'persist:vdm-test')
    // A target=_blank link or window.open(), a middle-click or Ctrl+click, and a Shift+click or a popup with features.
    for (const disposition of ['foreground-tab', 'background-tab', 'new-window'] as const) {
      expect(guest.open(`https://docs.example.net/${disposition}`, disposition)).toEqual({ action: 'deny' })
    }
    expect(f.policy.open.mock.calls.map(([, url]) => url)).toEqual(['https://docs.example.net/foreground-tab',
      'https://docs.example.net/background-tab', 'https://docs.example.net/new-window'])
    // Every other disposition Electron reports, and a form POST, open nothing.
    for (const disposition of ['save-to-disk', 'other', 'default'] as const) {
      expect(guest.open('https://docs.example.net/file.zip', disposition)).toEqual({ action: 'deny' })
    }
    const form = { contentType: 'application/x-www-form-urlencoded', data: [] } as Electron.PostBody
    expect(guest.open('https://docs.example.net/form', 'foreground-tab', form)).toEqual({ action: 'deny' })
    expect(f.policy.open).toHaveBeenCalledTimes(3)
    expect(f.owner.send).not.toHaveBeenCalled()
  })

  it('stop navigating once released, and report the lease as no longer held', async () => {
    const f = fixture()
    const lease = f.guests.reserve(f.owner.fake, 'persist:vdm-test', f.policy)
    const { guest } = attach(f.owner.fake, lease, 'persist:vdm-test')
    expect(f.guests.holds(lease)).toBe(true)
    await f.guests.release(f.owner.fake, lease)
    expect(guest.state.destroyed).toBe(true)
    expect(f.guests.holds(lease)).toBe(false)
    expect(f.guests.attachedGuest(f.owner.fake, lease)).toBeUndefined()
    const redirect = { preventDefault: vi.fn() }
    guest.fake.emit('will-redirect', redirect, 'https://chat.example.org/', false, true)
    expect(redirect.preventDefault).toHaveBeenCalledOnce()
    expect(f.policy.navigate).not.toHaveBeenCalled()
  })

  it('leave Sidebar browser guests to the browser rules', () => {
    const f = fixture()
    const { lease, partition } = f.guests.acquire(f.owner.fake, 'workspace')
    const { guest, params } = attach(f.owner.fake, lease, partition)
    // Upstream clears only the referrer of a Sidebar browser guest's first load.
    expect(params).toEqual(expect.objectContaining({ httpreferrer: '', useragent: 'Other/1.0' }))
    const allowed = { preventDefault: vi.fn() }
    guest.fake.emit('will-redirect', allowed, 'https://example.net/', false, true)
    const host = { preventDefault: vi.fn() }
    guest.fake.emit('will-redirect', host, 'http://127.0.0.1:4123/api', false, true)
    expect(allowed.preventDefault).not.toHaveBeenCalled()
    expect(host.preventDefault).toHaveBeenCalledOnce()
    guest.open('https://example.net/next')
    expect(f.owner.send).toHaveBeenCalledWith(DESKTOP_IPC.browserOpenRequested, { lease, url: 'https://example.net/next' })
    expect(f.policy.navigate).not.toHaveBeenCalled()
  })
})
