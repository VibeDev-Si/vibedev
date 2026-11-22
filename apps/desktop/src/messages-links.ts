/**
 * VibeDev Messages: which links from the chat open in the system browser at once. A link opens without a question only
 * when the chat guest's preload saw the person click exactly that link in the Element document (a trusted click on an
 * `<a href>`), once. The shell asks first, showing the whole address, for every other window — those of frames inside
 * the chat and those a page opens by itself — and for links to an IP address, a local or single-label host name, an
 * internationalized (Punycode) site name, a port other than the scheme's default, or an unusually long address. Every
 * address loses its sign-in tokens before it is shown or opened.
 */
import { domainToUnicode } from 'node:url'

/** Why a link is shown to the person before it opens. */
export type MessagesLinkConcern =
  | { readonly kind: 'ip-address' }
  | { readonly kind: 'local' }
  | { readonly kind: 'punycode'; readonly name: string }
  | { readonly kind: 'port' }
  | { readonly kind: 'long' }
  | { readonly kind: 'no-gesture' }

/** Longest address that opens without a question, in UTF-16 code units of its serialization. */
export const MESSAGES_LINK_MAX_LENGTH = 1024

/** How long a click the preload reported may open its link: the window request follows the click at once. */
export const MESSAGES_CLICK_MS = 2_000

/**
 * After the person cancels a window they did not click, further unclicked windows of that guest are dropped for this long,
 * doubling with each further cancel up to {@link MESSAGES_QUIET_MAX_MS}, or until the person's next click in the Element
 * document (not after {@link MESSAGES_QUIET_CLICK_LIMIT} cancels in a row). Opaque blob downloads whose save dialog
 * the person cancelled follow the same rule.
 */
export const MESSAGES_QUIET_MS = 60_000
/** Longest quiet period. */
export const MESSAGES_QUIET_MAX_MS = 15 * 60_000
/**
 * A cancel counts as consecutive while it comes within this long after the previous quiet period ended, so the count
 * outlives a period at {@link MESSAGES_QUIET_MAX_MS}.
 */
export const MESSAGES_QUIET_RESET_MS = 60 * 60_000
/** After this many cancels in a row, a click no longer ends a quiet period; only its time does. */
export const MESSAGES_QUIET_CLICK_LIMIT = 3
/**
 * How long after the person's click in the guest an opaque blob download (Element's attachment frame) may start: a click
 * in the Element document as its preload reports it, or a mouse button released over any frame of the guest. Element
 * starts the download only after it has fetched and decrypted the whole file, which for a 20 MB attachment on a
 * 1 MB/s connection takes over 20 seconds. One click lets one download start.
 */
export const MESSAGES_DOWNLOAD_CLICK_MS = 30_000

/** Query and fragment parameters that sign in, compared by their decoded, lower-cased names. */
const TOKEN_PARAMETERS: ReadonlySet<string> = new Set(['access_token', 'scalar_token', 'refresh_token', 'id_token', 'logintoken'])

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

/**
 * @param value - An HTTP(S) URL without credentials, as `messagesExternalUrl` returns it.
 * @returns What makes the address suspicious, or undefined for an ordinary link.
 */
export function messagesLinkConcern(value: string): MessagesLinkConcern | undefined {
  const url = new URL(value)
  // The URL parser has already turned decimal, octal and hexadecimal forms of an IPv4 address into dotted decimal.
  if (url.hostname.startsWith('[') || IPV4.test(url.hostname)) return { kind: 'ip-address' }
  const host = url.hostname.replace(/\.$/u, '')
  const local = ['localhost', 'local', 'internal'].some(name => host === name || host.endsWith(`.${name}`))
  if (local || !host.includes('.')) return { kind: 'local' }
  if (url.hostname.split('.').some(label => label.startsWith('xn--'))) {
    return { kind: 'punycode', name: domainToUnicode(url.hostname) || url.hostname }
  }
  if (url.port !== '') return { kind: 'port' }
  if (url.href.length > MESSAGES_LINK_MAX_LENGTH) return { kind: 'long' }
  return undefined
}

function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text.replace(/\+/gu, ' '))
  } catch (_error) {
    return undefined
  }
}

/**
 * Remove sign-in parameters from a `&`- or `;`-separated parameter list, and from HTTP(S) URLs encoded in its values.
 * A name that cannot be decoded counts as a token, so nothing doubtful passes. A list that loses nothing comes back as it
 * was, and a list that does keeps its own separators.
 * @returns the list, and whether it changed.
 */
function stripParameters(list: string, depth: number): { readonly text: string; readonly changed: boolean } {
  const parts = list.split(/([&;])/u)
  let changed = false
  let text = ''
  for (let index = 0; index < parts.length; index += 2) {
    const part = parts[index] ?? ''
    const separator = index === 0 ? '' : parts[index - 1] ?? ''
    const equals = part.indexOf('=')
    const name = part === '' ? '' : decoded(equals < 0 ? part : part.slice(0, equals))
    if (name === undefined || TOKEN_PARAMETERS.has(name.trim().toLowerCase())) {
      changed = true
      continue
    }
    let segment = part
    if (equals >= 0 && depth > 0) {
      const value = decoded(part.slice(equals + 1))
      if (value !== undefined && /^https?:\/\//iu.test(value) && URL.canParse(value)) {
        const inner = stripUrl(value, depth - 1)
        if (inner !== value) {
          segment = `${part.slice(0, equals)}=${encodeURIComponent(inner)}`
          changed = true
        }
      }
    }
    // The first kept parameter takes no separator; every later one keeps the separator written before it.
    text += text === '' && index > 0 && changed ? segment : `${separator}${segment}`
  }
  return changed ? { text: text.replace(/^[&;]/u, ''), changed } : { text: list, changed }
}

/** @returns the URL without sign-in parameters; the input itself, character for character, when it held none. */
function stripUrl(value: string, depth: number): string {
  const url = new URL(value)
  let changed = false
  if (url.search !== '') {
    const query = stripParameters(url.search.slice(1), depth)
    if (query.changed) {
      url.search = query.text === '' ? '' : `?${query.text}`
      changed = true
    }
  }
  if (url.hash !== '') {
    const hash = url.hash.slice(1)
    const mark = hash.indexOf('?')
    // A fragment either holds a route with its own query (`#/room/x?via=…`, `#?roomId=…`) or parameters (`#access_token=…`).
    if (mark >= 0) {
      const query = stripParameters(hash.slice(mark + 1), depth)
      if (query.changed) {
        url.hash = `${hash.slice(0, mark)}${query.text === '' ? '' : `?${query.text}`}`
        changed = true
      }
    } else if (hash.includes('=')) {
      const parameters = stripParameters(hash, depth)
      if (parameters.changed) {
        url.hash = parameters.text
        changed = true
      }
    }
  }
  return changed ? url.href : value
}

/**
 * @param value - An HTTP(S) URL.
 * @returns the URL without sign-in parameters (`access_token`, `scalar_token`, `refresh_token`, `id_token`, `loginToken`)
 * in its query or fragment, by decoded name and also when separated by `;`, and without them in HTTP(S) URLs encoded in
 * its parameter values (two levels deep).
 */
export function messagesStripTokens(value: string): string {
  return URL.canParse(value) ? stripUrl(value, 2) : value
}

/** The links the person clicked in each chat guest's Element document, as the guest's preload reports them. */
export class MessagesLinkClicks {
  /** By WebContents id: the guest objects Electron hands to different events are not always the same object. */
  private readonly last = new Map<number, { readonly href: string; readonly at: number }>()

  /** @param now - clock in milliseconds. */
  constructor(private readonly now: () => number = Date.now) {}

  /**
   * @param guest - the chat guest.
   * @param href - the clicked link's address.
   */
  note(guest: { readonly id: number }, href: string): void {
    if (!URL.canParse(href)) return
    this.last.set(guest.id, { href: new URL(href).href, at: this.now() })
  }

  /**
   * @param guest - the chat guest that asked for a window.
   * @param url - the window's address.
   * @returns whether the person clicked exactly this link within {@link MESSAGES_CLICK_MS}; the click is then used up.
   */
  take(guest: { readonly id: number }, url: string): boolean {
    const click = this.last.get(guest.id)
    if (click === undefined || !URL.canParse(url) || click.href !== new URL(url).href) return false
    this.last.delete(guest.id)
    return this.now() - click.at <= MESSAGES_CLICK_MS
  }

  /** @param guest - a chat guest that is gone. */
  forget(guest: { readonly id: number }): void {
    this.last.delete(guest.id)
  }
}

/** Guests whose unclicked windows (or downloads) are dropped after the person cancelled one. */
export class MessagesQuietGuests {
  /** By WebContents id: when the quiet period ends, the cancels in a row, and until when the next cancel continues them. */
  private readonly state = new Map<number, { until: number; strikes: number; keep: number }>()

  /** @param now - clock in milliseconds. */
  constructor(private readonly now: () => number = Date.now) {}

  /** @param guest - a guest whose unclicked window the person cancelled; each consecutive cancel doubles the period. */
  quiet(guest: { readonly id: number }): void {
    const now = this.now()
    const previous = this.state.get(guest.id)
    const strikes = previous !== undefined && now <= previous.keep ? previous.strikes + 1 : 1
    const period = Math.min(MESSAGES_QUIET_MS * 2 ** Math.min(strikes - 1, 20), MESSAGES_QUIET_MAX_MS)
    this.state.set(guest.id, { until: now + period, strikes, keep: now + period + MESSAGES_QUIET_RESET_MS })
  }

  /**
   * @param guest - a guest whose Element document the person clicked: its quiet period ends and its count of cancels
   * stays, unless the person cancelled {@link MESSAGES_QUIET_CLICK_LIMIT} times in a row; then only time ends it.
   */
  clear(guest: { readonly id: number }): void {
    const state = this.state.get(guest.id)
    if (state !== undefined && state.strikes < MESSAGES_QUIET_CLICK_LIMIT) state.until = 0
  }

  /** @param guest - a guest whose unclicked window the person chose to open, or one that is gone. */
  forget(guest: { readonly id: number }): void {
    this.state.delete(guest.id)
  }

  /** @param guest - a guest asking for a window. @returns whether its unclicked windows are dropped now. */
  isQuiet(guest: { readonly id: number }): boolean {
    const state = this.state.get(guest.id)
    return state !== undefined && this.now() < state.until
  }
}
