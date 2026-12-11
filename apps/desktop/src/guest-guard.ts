/**
 * VibeDev: guard a guest WebContents against the document that embeds it. A `<webview>` element reaches its guest only
 * through Electron's guest-view IPC (Electron 44.11.5, `lib/browser/guest-view-manager.ts`, identical to 44.7.0's): an
 * element method is looked up on the guest object when the call arrives, a history method on the guest's `navigationHistory` object, and an
 * element property goes through the guest's own accessors, which call the guest's methods (`lib/browser/api/
 * web-contents.ts`). Native events reach JavaScript through the guest object's `emit` (`shell/common/gin_helper/
 * event_emitter_caller.cc`), which is also how the element learns of them. Own properties on those two objects
 * therefore decide what the element can call and learn, while the guard keeps the original methods for the shell.
 */
import type { WebContents } from 'electron'

/** Methods the shell keeps for its own calls on a guarded guest. */
export type ShellGuestMethods = Pick<WebContents, 'executeJavaScript' | 'loadURL' | 'sendInputEvent'>

/** The parts of a guest the guard keeps or replaces; every WebContents has them. */
export type GuardableGuest = ShellGuestMethods & Pick<WebContents, 'getURL' | 'emit'> & {
  readonly navigationHistory: object
}

/**
 * What a guarded guest does when its element calls one method: `allow` keeps the guest's method, `refuse` throws,
 * `inert` does nothing, `redact` returns the method's text through {@link GuestGuardRules.redact}, and `load` loads only
 * what {@link GuestGuardRules.loadable} accepts, as a plain GET: the caller's options are dropped, since a user agent,
 * extra headers, a referrer or a POST body would change the request (and a user agent the guest's from then on).
 */
export type GuestMethodRule = 'allow' | 'refuse' | 'inert' | 'redact' | 'load'

/** Every method an element can reach and the events it may learn of. */
export interface GuestGuardRules {
  /** Each method the element calls on the guest object. */
  readonly methods: Readonly<Record<string, GuestMethodRule>>
  /** Each method the element calls on the guest's `navigationHistory`, by that object's own name. */
  readonly history: Readonly<Record<string, 'allow' | 'refuse'>>
  /** Events no listener receives. */
  readonly withheld: readonly string[]
  /** VibeDev: the withheld events the shell observes itself; any other withheld event reaches nobody. */
  readonly observed?: readonly string[]
  /**
   * VibeDev: the shell's own view of the {@link observed} events, which reach no listener and so not the element.
   * @param name - an observed withheld event.
   * @param args - its arguments, unredacted.
   */
  readonly observe?: (name: string, args: readonly unknown[]) => void
  /**
   * @param url - a URL a caller of the guest's `loadURL` asks for.
   * @returns whether the guest loads it.
   */
  loadable(url: string): boolean
  /**
   * @param text - a string the guest reports in an event or a `redact` method.
   * @returns the string reported instead.
   */
  redact(text: string): string
  /**
   * @param method - the refused method.
   * @returns the error its caller receives.
   */
  refusal(method: string): Error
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

function own(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, writable: false, configurable: false, enumerable: false })
}

function method(target: object, name: string): (...args: unknown[]) => unknown {
  const value: unknown = Reflect.get(target, name)
  if (typeof value !== 'function') throw /* plain-error: The rule tables name Electron's own guest methods; a missing one is a defect. */ new TypeError(`guest guard: ${name} is not a method of the guest`)
  return (...args: unknown[]): unknown => {
    const result: unknown = Reflect.apply(value, target, args)
    return result
  }
}

/**
 * The guests one shell feature guards, with the original methods each kept for the shell. The feature that creates
 * the instance owns it; a guest's entry lives as long as the guest.
 */
export class GuestGuards {
  private readonly originals = new WeakMap<object, ShellGuestMethods>()

  /**
   * Guard a guest before its `<webview>` element can reach it; a second call changes nothing. The guarded methods
   * are fixed: no later definition replaces them.
   * @param contents - the guest.
   * @param rules - what it allows, refuses, ignores and rewrites.
   */
  guard(contents: GuardableGuest, rules: GuestGuardRules): void {
    if (this.originals.has(contents)) return
    const shell: ShellGuestMethods = {
      executeJavaScript: contents.executeJavaScript.bind(contents),
      loadURL: contents.loadURL.bind(contents),
      sendInputEvent: contents.sendInputEvent.bind(contents),
    }
    for (const [name, rule] of Object.entries(rules.methods)) {
      if (rule === 'allow') continue
      if (rule === 'refuse') own(contents, name, () => { throw rules.refusal(name) })
      else if (rule === 'inert') own(contents, name, () => undefined)
      else if (rule === 'redact') {
        const original = method(contents, name)
        own(contents, name, (...args: unknown[]): unknown => {
          const value = original(...args)
          return typeof value === 'string' ? rules.redact(value) : value
        })
      } else {
        // Electron passes the element's `httpreferrer` and `useragent` attributes as options of every load it starts.
        own(contents, name, async (url: unknown): Promise<void> => {
          if (typeof url !== 'string' || !rules.loadable(url)) throw rules.refusal(name)
          await shell.loadURL(url)
        })
      }
    }
    for (const [name, rule] of Object.entries(rules.history)) {
      if (rule === 'refuse') own(contents.navigationHistory, name, () => { throw rules.refusal(name) })
    }
    const emit = contents.emit.bind(contents)
    own(contents, 'emit', (name: string | symbol, ...args: unknown[]): boolean => {
      // Electron's internal events (named with a leading dash) carry IPC, not page content.
      if (typeof name !== 'string' || name.startsWith('-')) return emit(name, ...args)
      if (rules.withheld.includes(name)) {
        if (rules.observed?.includes(name) === true) {
          try { rules.observe?.(name, args) } catch (error) { console.error('guest guard: observing a withheld event failed', error) }
        }
        return false
      }
      return emit(name, ...args.map(argument => redactArgument(argument, text => rules.redact(text))))
    })
    this.originals.set(contents, shell)
  }

  /**
   * @param contents - any WebContents.
   * @returns the original methods of a guest this instance guards, or the contents itself.
   */
  shellMethods(contents: ShellGuestMethods): ShellGuestMethods {
    return this.originals.get(contents) ?? contents
  }
}
