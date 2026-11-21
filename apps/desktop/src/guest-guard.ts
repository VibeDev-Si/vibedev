/**
 * VibeDev: guard a guest WebContents against the document that embeds it. A `<webview>` element reaches its guest only
 * through Electron's guest-view IPC, which looks each method up on the guest object when the call arrives (Electron
 * 44.7.0, `lib/browser/guest-view-manager.ts`), and native events reach JavaScript through the guest object's `emit`
 * (`shell/common/gin_helper/event_emitter_caller.cc`), which is also how the element learns of them. Own properties of
 * that object therefore decide what the element can call and what it is told, while the shell keeps the original
 * methods for its own calls.
 */
import type { WebContents } from 'electron'

/** Methods the shell keeps for its own calls on a guarded guest. */
export type ShellGuestMethods = Pick<WebContents, 'executeJavaScript' | 'loadURL' | 'sendInputEvent'>

/** The parts of a guest the guard keeps or replaces; every WebContents has them. */
export type GuardableGuest = ShellGuestMethods & Pick<WebContents, 'getURL' | 'emit'>

/** What a guarded guest refuses, ignores and rewrites. */
export interface GuestGuard {
  /** Methods that throw {@link GuestGuard.refusal}. */
  readonly refused: readonly string[]
  /** Methods that do nothing; Electron's edit-menu roles call such methods on the focused guest. */
  readonly inert: readonly string[]
  /** Events no listener receives. */
  readonly withheld: readonly string[]
  /**
   * @param url - a URL a caller of the guest's `loadURL` asks for.
   * @returns whether the guest loads it.
   */
  loadable(url: string): boolean
  /**
   * @param text - a string the guest reports in an event or through `getURL`.
   * @returns the string reported instead.
   */
  redact(text: string): string
  /**
   * @param method - the refused method.
   * @returns the error its caller receives.
   */
  refusal(method: string): Error
}

const guarded = new WeakMap<object, ShellGuestMethods>()

/**
 * @param contents - any WebContents.
 * @returns the original methods of a guarded guest, or the contents itself.
 */
export function shellGuestMethods(contents: ShellGuestMethods): ShellGuestMethods {
  return guarded.get(contents) ?? contents
}

/**
 * @param contents - any WebContents.
 * @returns whether {@link guardGuest} guarded it.
 */
export function isGuardedGuest(contents: object): boolean {
  return guarded.has(contents)
}

/** Redact a string argument, or the writable string properties of an event object, which every listener shares. */
function redactArgument(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value)
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (descriptor.writable === true && typeof descriptor.value === 'string') Reflect.set(value, key, redact(descriptor.value))
    }
  }
  return value
}

/**
 * Guard a guest before its `<webview>` element can reach it; a second call changes nothing. The guarded methods are
 * fixed: no later assignment replaces them.
 * @param contents - the guest.
 * @param guard - what it refuses, ignores and rewrites.
 */
export function guardGuest(contents: GuardableGuest, guard: GuestGuard): void {
  if (guarded.has(contents)) return
  const shell: ShellGuestMethods = {
    executeJavaScript: contents.executeJavaScript.bind(contents),
    loadURL: contents.loadURL.bind(contents),
    sendInputEvent: contents.sendInputEvent.bind(contents),
  }
  const getURL = contents.getURL.bind(contents)
  const emit = contents.emit.bind(contents)
  const own = (name: string, value: unknown): void => {
    Object.defineProperty(contents, name, { value, writable: false, configurable: false, enumerable: false })
  }
  for (const name of guard.refused) own(name, () => { throw guard.refusal(name) })
  for (const name of guard.inert) own(name, () => undefined)
  own('loadURL', async (url: unknown, options?: Electron.LoadURLOptions): Promise<void> => {
    if (typeof url !== 'string' || !guard.loadable(url)) throw guard.refusal('loadURL')
    await shell.loadURL(url, options)
  })
  own('getURL', () => guard.redact(getURL()))
  own('emit', (name: string | symbol, ...args: unknown[]): boolean => {
    // Electron's internal events (named with a leading dash) carry IPC, not page content.
    if (typeof name !== 'string' || name.startsWith('-')) return emit(name, ...args)
    if (guard.withheld.includes(name)) return false
    return emit(name, ...args.map(argument => redactArgument(argument, text => guard.redact(text))))
  })
  guarded.set(contents, shell)
}
