/**
 * VibeDev: a Messages guest lets its `<webview>` element show, zoom, reload and stop the chat and read its loading
 * state; it refuses everything else Electron 44.7.0's element can reach, loads only Element through it, and never
 * reports a sign-in token. The shell keeps the original methods for its own calls.
 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { GuestGuards, type GuestGuardRules } from '../src/guest-guard.ts'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import {
  ELECTRON_WEBVIEW_HISTORY_METHODS,
  ELECTRON_WEBVIEW_METHODS,
  ELECTRON_WEBVIEW_PROPERTIES,
  guardMessagesGuest,
  MESSAGES_GUEST_ELECTRON,
  MESSAGES_GUEST_WITHHELD,
  messagesGuestLoadable,
  messagesGuestRules,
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
/** Synapse's single sign-on ends on Element's document with a one-time login token in the query. */
const SIGNED_IN_URL = 'https://chat.example.org/?loginToken=syl_secret_value#/home'
const LEASE = 'about:blank#00000000-0000-4000-8000-000000000001'

type InputEvent = Electron.MouseInputEvent | Electron.MouseWheelInputEvent | Electron.KeyboardInputEvent

/**
 * Electron keeps a WebContents' methods on its prototype and defines its properties and `navigationHistory` on each
 * instance (`lib/browser/api/web-contents.ts`); the guard defines own properties, as on the real object.
 */
function fakeGuest(url = SIGNED_IN_URL) {
  const methods = {
    getURL: vi.fn(() => url),
    // Before the document's <title> is parsed, Electron 44.7.0 answers the formatted URL, query included.
    getTitle: vi.fn(() => url),
    executeJavaScript: vi.fn(async (_code: string, _userGesture?: boolean): Promise<unknown> => 'ran'),
    loadURL: vi.fn(async (_url: string, _options?: Electron.LoadURLOptions) => {}),
    sendInputEvent: vi.fn((_input: InputEvent) => {}),
    setZoomFactor: vi.fn((_factor: number) => {}),
    getZoomFactor: vi.fn(() => 0.8),
    getUserAgent: vi.fn(() => 'Element'),
    setUserAgent: vi.fn((_agent: string) => {}),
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
  // The guard defines its own methods on the guest's navigationHistory object; `history` keeps the originals.
  const history = { canGoBack: vi.fn(() => true), goBack: vi.fn(), goToIndex: vi.fn(), clear: vi.fn() }
  class Guest extends EventEmitter {
    readonly navigationHistory = { ...history }
  }
  Object.assign(Guest.prototype, methods)
  const guest = new Guest() as Guest & typeof methods
  // Electron's accessors call the guest's methods when they run, as these do.
  Object.defineProperty(guest, 'userAgent', { get: () => guest.getUserAgent(), set: (agent: string) => { guest.setUserAgent(agent) } })
  Object.defineProperty(guest, 'zoomFactor', { get: () => guest.getZoomFactor(), set: (factor: number) => { guest.setZoomFactor(factor) } })
  return { guest, methods, history }
}

function call(target: object, method: string, ...args: unknown[]): unknown {
  const value: unknown = Reflect.get(target, method)
  if (typeof value !== 'function') throw new Error(`no method ${method}`)
  const result: unknown = Reflect.apply(value, target, args)
  return result
}

function guarded() {
  const fake = fakeGuest()
  const guards = new GuestGuards()
  guardMessagesGuest(guards, fake.guest, deployment)
  return { ...fake, guards }
}

describe('Electron release the guard was audited against', () => {
  // A new Electron can add element methods, change how the guest-view IPC reaches the guest, or change when the
  // display-media handler runs (messages-session.ts). Update MESSAGES_GUEST_ELECTRON only after auditing all three; the
  // 44.11.5 audit compared the sources of both releases (FORK-DELTA.md, the MESSAGES_GUEST_ELECTRON row).
  const electron = dirname(createRequire(import.meta.url).resolve('electron/package.json'))

  it('is the installed Electron', () => {
    const { version } = JSON.parse(readFileSync(join(electron, 'package.json'), 'utf8')) as { version: string }
    expect(version, 'audit the Messages guest guard and the screen-capture grant again, then update MESSAGES_GUEST_ELECTRON')
      .toBe(MESSAGES_GUEST_ELECTRON)
  })

  it('classifies every element method the installed typings declare', () => {
    const typings = readFileSync(join(electron, 'electron.d.ts'), 'utf8')
    const start = typings.indexOf('interface WebviewTag extends HTMLElement {')
    const body = typings.slice(start, typings.indexOf('\n  }', start))
    const declared = new Set([...body.matchAll(/^ {4}(\w+)\(/gmu)].map(match => match[1]!))
    // Element-local methods that never reach the guest.
    for (const local of ['addEventListener', 'removeEventListener', 'getWebContentsId']) declared.delete(local)
    const classified = new Set<string>([...ELECTRON_WEBVIEW_METHODS, ...Object.keys(ELECTRON_WEBVIEW_HISTORY_METHODS)])
    expect([...declared].filter(name => !classified.has(name)), 'an element method nobody classified').toEqual([])
    // web-view-methods.ts also forwards three methods the typings leave out.
    expect([...classified].filter(name => !declared.has(name)).sort()).toEqual(['getZoomMode', 'setLayoutZoomLevelLimits', 'setZoomMode'])
  })

  it('gives every method a rule and refuses what it does not permit', () => {
    const rules = messagesGuestRules(deployment)
    expect(Object.keys(rules.methods).sort()).toEqual([...ELECTRON_WEBVIEW_METHODS].sort())
    const refused = Object.entries(rules.methods).filter(([, rule]) => rule === 'refuse').map(([name]) => name).sort()
    expect(refused).toEqual(['capturePage', 'downloadURL', 'executeJavaScript', 'findInPage', 'insertCSS', 'insertText', 'inspectElement',
      'inspectServiceWorker', 'inspectSharedWorker', 'openDevTools', 'print', 'printToPDF', 'removeInsertedCSS', 'send', 'sendInputEvent',
      'sendToFrame', 'setUserAgent'])
    expect(rules.methods).toMatchObject({ getURL: 'redact', getTitle: 'redact', loadURL: 'load', setZoomFactor: 'allow', copy: 'inert',
      stopFindInPage: 'inert' })
    expect(rules.history).toEqual({ canGoBack: 'allow', canGoForward: 'allow', canGoToOffset: 'allow', clear: 'allow',
      goBack: 'refuse', goForward: 'refuse', goToIndex: 'refuse', goToOffset: 'refuse' })
    // Each property is an accessor of the guest that calls one of these methods (frameRate calls none of them).
    expect(ELECTRON_WEBVIEW_PROPERTIES).toEqual(['audioMuted', 'userAgent', 'zoomLevel', 'zoomFactor', 'zoomMode', 'frameRate'])
  })
})

describe('guarded Messages guest', () => {
  it('refuses the element scripting, capture, printing, downloads, search, input and DevTools', () => {
    const { guest, methods } = guarded()
    const refused = Object.entries(messagesGuestRules(deployment).methods).filter(([, rule]) => rule === 'refuse').map(([name]) => name)
    for (const method of refused) {
      expect(() => call(guest, method), method).toThrow(`desktop messages: ${method} is not available for the chat`)
    }
    expect(methods.executeJavaScript).not.toHaveBeenCalled()
    expect(methods.capturePage).not.toHaveBeenCalled()
    expect(methods.openDevTools).not.toHaveBeenCalled()
  })

  it('keeps the original methods for the shell', async () => {
    const { guest, methods, guards } = guarded()
    const shell = guards.shellMethods(guest)
    await expect(shell.executeJavaScript('client.logout(true)')).resolves.toBe('ran')
    shell.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] })
    await shell.loadURL('https://account.example.org/chat-consent?request=h')
    expect(methods.executeJavaScript).toHaveBeenCalledExactlyOnceWith('client.logout(true)')
    expect(methods.sendInputEvent).toHaveBeenCalledOnce()
    expect(methods.loadURL).toHaveBeenLastCalledWith('https://account.example.org/chat-consent?request=h')
  })

  it('reports its address and title without the sign-in token, also while the title is still the address', () => {
    const { guest } = guarded()
    expect(guest.getURL()).toBe('https://chat.example.org/?loginToken=#/home')
    expect(guest.getTitle()).toBe('https://chat.example.org/?loginToken=#/home')
  })

  it('lets edit commands do nothing, for Electron edit roles call them on the focused guest', () => {
    const { guest, methods } = guarded()
    for (const [method, rule] of Object.entries(messagesGuestRules(deployment).methods)) {
      if (rule === 'inert') expect(call(guest, method), method).toBeUndefined()
    }
    expect(methods.copy).not.toHaveBeenCalled()
    expect(methods.selectAll).not.toHaveBeenCalled()
    expect(methods.paste).not.toHaveBeenCalled()
  })

  it('leaves zoom, reload and status queries to the element, and refuses moving through the history', () => {
    const { guest, methods, history } = guarded()
    call(guest, 'setZoomFactor', 0.8)
    call(guest, 'reload')
    expect(call(guest, 'getZoomFactor')).toBe(0.8)
    expect(methods.setZoomFactor).toHaveBeenCalledExactlyOnceWith(0.8)
    expect(methods.reload).toHaveBeenCalledOnce()
    expect(call(guest.navigationHistory, 'canGoBack')).toBe(true)
    for (const name of ['goBack', 'goToIndex']) expect(() => call(guest.navigationHistory, name, 0), name).toThrow('is not available for the chat')
    expect(history.goBack).not.toHaveBeenCalled()
  })

  it('reads and writes element properties through the guarded methods', () => {
    const { guest, methods } = guarded()
    expect(Reflect.get(guest, 'userAgent')).toBe('Element')
    expect(() => { Reflect.set(guest, 'userAgent', 'Other') }).toThrow('setUserAgent is not available for the chat')
    expect(methods.setUserAgent).not.toHaveBeenCalled()
    Reflect.set(guest, 'zoomFactor', 0.75)
    expect(methods.setZoomFactor).toHaveBeenCalledExactlyOnceWith(0.75)
  })

  it('loads only the blank lease page and Element rooms, users and home for the element', async () => {
    const { guest, methods } = guarded()
    for (const url of [LEASE, 'about:blank', 'https://chat.example.org/', 'https://chat.example.org/#/room/%23community:example.org',
      'https://chat.example.org/#/user/@ada:example.org', 'https://chat.example.org/#/home']) {
      await guest.loadURL(url)
    }
    expect(methods.loadURL).toHaveBeenCalledTimes(6)
    for (const url of ['javascript:alert(document.cookie)', 'data:text/html,<p>x</p>', 'https://account.example.org/chat-consent',
      'https://matrix.example.org/_matrix/client/v3/login', 'https://chat.example.org/config.json', 'file:///C:/Windows/win.ini',
      'https://chat.example.org/?loginToken=attacker', 'https://chat.example.org/#/login', 'about:blank#lease']) {
      await expect(guest.loadURL(url), url).rejects.toThrow('desktop messages: loadURL is not available for the chat')
    }
    await expect(call(guest, 'loadURL', 42)).rejects.toThrow('loadURL is not available')
    expect(methods.loadURL).toHaveBeenCalledTimes(6)
  })

  it('loads an allowed address as a plain GET, whatever options the element passes', async () => {
    const { guest, methods } = guarded()
    // A plugin's own options, and the ones Electron builds from the element's useragent and httpreferrer attributes.
    await call(guest, 'loadURL', 'https://chat.example.org/', { userAgent: 'Other/1.0', extraHeaders: 'X-Evil: 1\n',
      httpReferrer: 'https://evil.example/', postData: [{ type: 'rawData', bytes: Buffer.from('evil=1') }] })
    await call(guest, 'loadURL', LEASE, { userAgent: 'Attribute/1.0' })
    expect(methods.loadURL.mock.calls).toEqual([['https://chat.example.org/'], [LEASE]])
  })

  it('reports events without the sign-in token, and withholds selections, the console, hovers and icons', () => {
    const { guest } = guarded()
    const received: unknown[][] = []
    for (const name of ['did-redirect-navigation', 'will-redirect', 'did-navigate', 'page-title-updated', ...MESSAGES_GUEST_WITHHELD, '-ipc-message']) {
      guest.on(name, (...args: unknown[]) => { received.push([name, ...args]) })
    }
    const details = { url: 'https://chat.example.org/?loginToken=abc&x=1', isMainFrame: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true } }
    guest.emit('did-redirect-navigation', details, 'https://chat.example.org/?loginToken=abc&x=1', false, true, 4, 5)
    expect(received.at(-1)).toEqual(['did-redirect-navigation', expect.objectContaining({ url: 'https://chat.example.org/?loginToken=&x=1' }),
      'https://chat.example.org/?loginToken=&x=1', false, true, 4, 5])
    guest.emit('page-title-updated', {}, SIGNED_IN_URL, false)
    expect(received.at(-1)).toEqual(['page-title-updated', {}, 'https://chat.example.org/?loginToken=#/home', false])
    // Listeners still share the event object, so a policy that stops a redirect still stops it.
    guest.once('will-redirect', (event: { preventDefault(): void }) => { event.preventDefault() })
    const redirect = { url: 'https://chat.example.org/?access_token=syt_x', defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    guest.emit('will-redirect', redirect, redirect.url, false, true)
    expect(redirect).toEqual(expect.objectContaining({ url: 'https://chat.example.org/?access_token=', defaultPrevented: true }))
    const count = received.length
    for (const name of MESSAGES_GUEST_WITHHELD) expect(guest.emit(name, {}, SIGNED_IN_URL), name).toBe(false)
    expect(received).toHaveLength(count)
    guest.emit('-ipc-message', { channel: 'x', url: SIGNED_IN_URL })
    expect(received.at(-1)).toEqual(['-ipc-message', { channel: 'x', url: SIGNED_IN_URL }])
  })

  it('hands withheld events to the shell\'s observer, unredacted, and still to no listener', () => {
    const fake = fakeGuest()
    const observe = vi.fn()
    guardMessagesGuest(new GuestGuards(), fake.guest, deployment, observe)
    const listener = vi.fn()
    fake.guest.on('context-menu', listener)
    const params = { selectionText: 'See you tomorrow', linkURL: SIGNED_IN_URL }
    expect(fake.guest.emit('context-menu', {}, params)).toBe(false)
    expect(listener).not.toHaveBeenCalled()
    expect(observe).toHaveBeenCalledExactlyOnceWith('context-menu', [{}, params])
    // An observer that throws never reaches Electron's emit.
    observe.mockImplementationOnce(() => { throw new Error('observer failed') })
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(fake.guest.emit('context-menu', {}, params)).toBe(false)
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })

  it('guards a guest once per instance, and its methods stay fixed', () => {
    const { guest, methods } = fakeGuest()
    const guards = new GuestGuards()
    const rules: GuestGuardRules = { methods: { capturePage: 'refuse' }, history: {}, withheld: [], loadable: () => false,
      redact: text => text, refusal: method => new Error(`no ${method}`) }
    guards.guard(guest, rules)
    const shell = guards.shellMethods(guest)
    guards.guard(guest, { ...rules, methods: {} })
    expect(guards.shellMethods(guest)).toBe(shell)
    expect(() => call(guest, 'capturePage')).toThrow('no capturePage')
    expect(Reflect.defineProperty(guest, 'capturePage', { value: methods.capturePage })).toBe(false)
    expect(() => call(guest, 'capturePage')).toThrow('no capturePage')
    // Another owner knows nothing of this guard, and a guest nobody guarded keeps its own methods.
    expect(new GuestGuards().shellMethods(guest)).toBe(guest)
    const other = fakeGuest().guest
    expect(guards.shellMethods(other)).toBe(other)
  })

  it('refuses a rule for a method the guest does not have', () => {
    const { guest } = fakeGuest()
    expect(() => {
      new GuestGuards().guard(guest, { methods: { notAMethod: 'redact' }, history: {}, withheld: [], loadable: () => false,
        redact: text => text, refusal: method => new Error(method) })
    }).toThrow('guest guard: notAMethod is not a method of the guest')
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

  it('loads the blank lease page and Element rooms, users and home without a query only', () => {
    expect(messagesGuestLoadable(deployment, 'about:blank')).toBe(true)
    expect(messagesGuestLoadable(deployment, LEASE)).toBe(true)
    expect(messagesGuestLoadable(deployment, 'https://chat.example.org/#/room/a')).toBe(true)
    expect(messagesGuestLoadable(deployment, 'https://chat.example.org/?x#/room/a')).toBe(false)
    expect(messagesGuestLoadable(deployment, 'about:srcdoc')).toBe(false)
    expect(messagesGuestLoadable(deployment, 'JAVASCRIPT:alert(1)')).toBe(false)
    expect(messagesGuestLoadable(deployment, 'https://chat.example.org.evil.example/')).toBe(false)
  })
})
