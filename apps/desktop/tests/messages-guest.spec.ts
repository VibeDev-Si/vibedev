/**
 * VibeDev: a Messages guest refuses its `<webview>` element scripting, capture, input, search and DevTools, loads only
 * Element through it, and never reports a sign-in token; the shell keeps the original methods for its own calls.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { guardGuest, isGuardedGuest, shellGuestMethods, type GuestGuard } from '../src/guest-guard.ts'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import {
  guardMessagesGuest,
  MESSAGES_GUEST_INERT,
  MESSAGES_GUEST_REFUSED,
  MESSAGES_GUEST_WITHHELD,
  messagesGuestLoadable,
  redactMessagesSecrets,
} from '../src/messages-guest.ts'

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
})
const SIGNED_IN_URL = 'https://chat.example.org/?loginToken=syl_secret_value#/home'

type InputEvent = Electron.MouseInputEvent | Electron.MouseWheelInputEvent | Electron.KeyboardInputEvent

/** Electron keeps a WebContents' methods on its prototype; the guard defines own properties, as on the real object. */
function fakeGuest(url = SIGNED_IN_URL) {
  const prototype = {
    getURL: vi.fn(() => url),
    getTitle: vi.fn(() => 'VibeDev IM Test'),
    executeJavaScript: vi.fn(async (_code: string, _userGesture?: boolean): Promise<unknown> => 'ran'),
    loadURL: vi.fn(async (_url: string, _options?: Electron.LoadURLOptions) => {}),
    sendInputEvent: vi.fn((_input: InputEvent) => {}),
    setZoomFactor: vi.fn((_factor: number) => {}),
    reload: vi.fn(),
    copy: vi.fn(),
    selectAll: vi.fn(),
    paste: vi.fn(),
    capturePage: vi.fn(async () => 'pixels'),
    printToPDF: vi.fn(async () => 'pdf'),
    openDevTools: vi.fn(),
    findInPage: vi.fn(() => 1),
    downloadURL: vi.fn(),
  }
  class Guest extends EventEmitter {}
  Object.assign(Guest.prototype, prototype)
  return { guest: new Guest() as Guest & typeof prototype, prototype }
}

function call(target: object, method: string, ...args: unknown[]): unknown {
  const value: unknown = Reflect.get(target, method)
  if (typeof value !== 'function') throw new Error(`no method ${method}`)
  const result: unknown = Reflect.apply(value, target, args)
  return result
}

describe('guarded Messages guest', () => {
  it('refuses the element scripting, capture, printing, downloads, search and DevTools, and keeps the shell its originals', async () => {
    const { guest, prototype } = fakeGuest()
    guardMessagesGuest(guest, deployment)
    expect(isGuardedGuest(guest)).toBe(true)
    for (const method of MESSAGES_GUEST_REFUSED) {
      expect(() => call(guest, method), method).toThrow(`desktop messages: ${method} is not available for the chat`)
    }
    expect(prototype.executeJavaScript).not.toHaveBeenCalled()
    expect(prototype.capturePage).not.toHaveBeenCalled()
    expect(prototype.openDevTools).not.toHaveBeenCalled()
    const shell = shellGuestMethods(guest)
    await expect(shell.executeJavaScript('client.logout(true)')).resolves.toBe('ran')
    shell.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] })
    expect(prototype.executeJavaScript).toHaveBeenCalledExactlyOnceWith('client.logout(true)')
    expect(prototype.sendInputEvent).toHaveBeenCalledOnce()
  })

  it('lets edit commands do nothing, for Electron edit roles call them on the focused guest', () => {
    const { guest, prototype } = fakeGuest()
    guardMessagesGuest(guest, deployment)
    for (const method of MESSAGES_GUEST_INERT) expect(call(guest, method), method).toBeUndefined()
    expect(prototype.copy).not.toHaveBeenCalled()
    expect(prototype.selectAll).not.toHaveBeenCalled()
    expect(prototype.paste).not.toHaveBeenCalled()
  })

  it('leaves zoom, reload and status queries to the element', () => {
    const { guest, prototype } = fakeGuest()
    guardMessagesGuest(guest, deployment)
    call(guest, 'setZoomFactor', 0.8)
    call(guest, 'reload')
    expect(call(guest, 'getTitle')).toBe('VibeDev IM Test')
    expect(prototype.setZoomFactor).toHaveBeenCalledExactlyOnceWith(0.8)
    expect(prototype.reload).toHaveBeenCalledOnce()
  })

  it('loads only the blank page a lease starts with and Element for the element; the shell loads any page', async () => {
    const { guest, prototype } = fakeGuest()
    guardMessagesGuest(guest, deployment)
    await guest.loadURL('about:blank#00000000-0000-4000-8000-000000000001', { httpReferrer: '' })
    await guest.loadURL('https://chat.example.org/')
    await guest.loadURL('https://chat.example.org/#/room/%23community:example.org')
    expect(prototype.loadURL.mock.calls).toEqual([
      ['about:blank#00000000-0000-4000-8000-000000000001', { httpReferrer: '' }],
      ['https://chat.example.org/', undefined],
      ['https://chat.example.org/#/room/%23community:example.org', undefined],
    ])
    for (const url of ['javascript:alert(document.cookie)', 'data:text/html,<p>x</p>', 'https://account.example.org/chat-consent',
      'https://matrix.example.org/_matrix/client/v3/login', 'https://chat.example.org/config.json', 'file:///C:/Windows/win.ini']) {
      await expect(guest.loadURL(url), url).rejects.toThrow('desktop messages: loadURL is not available for the chat')
    }
    await expect(call(guest, 'loadURL', 42)).rejects.toThrow('loadURL is not available')
    expect(prototype.loadURL).toHaveBeenCalledTimes(3)
    await shellGuestMethods(guest).loadURL('https://account.example.org/chat-consent?handle=h')
    expect(prototype.loadURL).toHaveBeenLastCalledWith('https://account.example.org/chat-consent?handle=h')
  })

  it('reports its address and events without the sign-in token, and withholds selections and the console', () => {
    const { guest } = fakeGuest()
    guardMessagesGuest(guest, deployment)
    expect(guest.getURL()).toBe('https://chat.example.org/?loginToken=#/home')
    const received: unknown[][] = []
    for (const name of ['did-redirect-navigation', 'will-redirect', 'did-navigate', 'page-title-updated', 'context-menu',
      'console-message', '-ipc-message']) {
      guest.on(name, (...args: unknown[]) => { received.push([name, ...args]) })
    }
    const details = { url: 'https://chat.example.org/?loginToken=abc&x=1', isMainFrame: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true } }
    guest.emit('did-redirect-navigation', details, 'https://chat.example.org/?loginToken=abc&x=1', false, true, 4, 5)
    expect(received.at(-1)).toEqual(['did-redirect-navigation', expect.objectContaining({ url: 'https://chat.example.org/?loginToken=&x=1' }),
      'https://chat.example.org/?loginToken=&x=1', false, true, 4, 5])
    // Listeners still share the event object, so a policy that stops a redirect still stops it.
    guest.once('will-redirect', (event: { preventDefault(): void }) => { event.preventDefault() })
    const redirect = { url: 'https://chat.example.org/?access_token=syt_x', defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    guest.emit('will-redirect', redirect, redirect.url, false, true)
    expect(redirect).toEqual(expect.objectContaining({ url: 'https://chat.example.org/?access_token=', defaultPrevented: true }))
    guest.emit('did-navigate', {}, 'https://chat.example.org/#/room/!a:example.org', 200, 'OK')
    expect(received.at(-1)).toEqual(['did-navigate', {}, 'https://chat.example.org/#/room/!a:example.org', 200, 'OK'])
    const count = received.length
    expect(guest.emit('context-menu', {}, { selectionText: 'a private message', pageURL: SIGNED_IN_URL })).toBe(false)
    expect(guest.emit('console-message', {}, 1, `Vector starting at ${SIGNED_IN_URL}`, 1, 'bundle.js')).toBe(false)
    expect(received).toHaveLength(count)
    const internal = { channel: 'x', url: SIGNED_IN_URL }
    guest.emit('-ipc-message', internal)
    expect(received.at(-1)).toEqual(['-ipc-message', { channel: 'x', url: SIGNED_IN_URL }])
    expect(MESSAGES_GUEST_WITHHELD).toContain('found-in-page')
  })

  it('guards a guest once and leaves other contents their own methods', () => {
    const { guest, prototype } = fakeGuest()
    const guard: GuestGuard = { refused: ['capturePage'], inert: [], withheld: [], loadable: () => false, redact: text => text,
      refusal: method => new Error(`no ${method}`) }
    guardGuest(guest, guard)
    const shell = shellGuestMethods(guest)
    guardGuest(guest, { ...guard, refused: [] })
    expect(shellGuestMethods(guest)).toBe(shell)
    expect(() => call(guest, 'capturePage')).toThrow('no capturePage')
    // The guarded methods are fixed; a later definition does not replace them.
    expect(Reflect.defineProperty(guest, 'capturePage', { value: prototype.capturePage })).toBe(false)
    expect(() => call(guest, 'capturePage')).toThrow('no capturePage')
    const other = fakeGuest().guest
    expect(shellGuestMethods(other)).toBe(other)
    expect(isGuardedGuest(other)).toBe(false)
  })
})

describe('Messages guest rules', () => {
  it('removes login and access tokens from URLs and other text', () => {
    expect(redactMessagesSecrets('https://chat.example.org/?loginToken=syl_abc')).toBe('https://chat.example.org/?loginToken=')
    expect(redactMessagesSecrets('https://chat.example.org/?a=1&logintoken=x&b=2#/home')).toBe('https://chat.example.org/?a=1&logintoken=&b=2#/home')
    expect(redactMessagesSecrets('https://matrix.example.org/media?access_token=syt_1#x')).toBe('https://matrix.example.org/media?access_token=#x')
    expect(redactMessagesSecrets('https://chat.example.org/#/login?loginToken=z')).toBe('https://chat.example.org/#/login?loginToken=')
    expect(redactMessagesSecrets('https://chat.example.org/#/room/!a:example.org')).toBe('https://chat.example.org/#/room/!a:example.org')
    expect(redactMessagesSecrets('a loginToken without a query')).toBe('a loginToken without a query')
  })

  it('loads the blank start page and the Element document only', () => {
    expect(messagesGuestLoadable(deployment, 'about:blank')).toBe(true)
    expect(messagesGuestLoadable(deployment, 'about:blank#lease')).toBe(true)
    expect(messagesGuestLoadable(deployment, 'https://chat.example.org/?x#/room/a')).toBe(true)
    expect(messagesGuestLoadable(deployment, 'about:srcdoc')).toBe(false)
    expect(messagesGuestLoadable(deployment, 'JAVASCRIPT:alert(1)')).toBe(false)
    expect(messagesGuestLoadable(deployment, 'https://chat.example.org.evil.example/')).toBe(false)
  })
})
