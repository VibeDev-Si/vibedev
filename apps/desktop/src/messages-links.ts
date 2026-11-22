/**
 * VibeDev Messages: which links from the chat open in the system browser at once. A link the person just clicked opens
 * without a question; the shell asks first, showing the whole address, when the link points at an IP address, uses an
 * internationalized (Punycode) site name, a port other than the scheme's default, or an unusually long address, or
 * when the page asked for the window without the person's input.
 */
import { domainToUnicode } from 'node:url'

/** Why a link is shown to the person before it opens. */
export type MessagesLinkConcern =
  | { readonly kind: 'ip-address' }
  | { readonly kind: 'punycode'; readonly name: string }
  | { readonly kind: 'port' }
  | { readonly kind: 'long' }
  | { readonly kind: 'no-gesture' }

/** Longest address that opens without a question, in UTF-16 code units of its serialization. */
export const MESSAGES_LINK_MAX_LENGTH = 1024

/**
 * How long after the person's input a window the page asks for counts as theirs, as Chromium's transient user
 * activation does: a widget may first ask its server for the address (the GitHub sign-in of the integrations panel).
 */
export const MESSAGES_GESTURE_MS = 5_000

/** Input of the chat guest that counts as the person acting, by the type Electron's input events report. */
export const MESSAGES_GESTURE_INPUT: ReadonlySet<string> = new Set(['mouseDown', 'mouseUp', 'keyDown', 'rawKeyDown',
  'gestureTap', 'touchEnd'])

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

/**
 * @param value - An HTTP(S) URL without credentials, as `messagesExternalUrl` returns it.
 * @returns What makes the address suspicious, or undefined for an ordinary link.
 */
export function messagesLinkConcern(value: string): MessagesLinkConcern | undefined {
  const url = new URL(value)
  // The URL parser has already turned decimal, octal and hexadecimal forms of an IPv4 address into dotted decimal.
  if (url.hostname.startsWith('[') || IPV4.test(url.hostname)) return { kind: 'ip-address' }
  if (url.hostname.split('.').some(label => label.startsWith('xn--'))) {
    return { kind: 'punycode', name: domainToUnicode(url.hostname) || url.hostname }
  }
  if (url.port !== '') return { kind: 'port' }
  if (url.href.length > MESSAGES_LINK_MAX_LENGTH) return { kind: 'long' }
  return undefined
}

/** The latest input of each chat guest; one window the page asks for may use it. */
export class MessagesGestures {
  /** By WebContents id: the guest objects Electron hands to different events are not always the same object. */
  private readonly last = new Map<number, number>()

  /** @param now - clock in milliseconds. */
  constructor(private readonly now: () => number = Date.now) {}

  /** @param guest - a chat guest the person just acted in. */
  note(guest: { readonly id: number }): void {
    this.last.set(guest.id, this.now())
  }

  /**
   * @param guest - the chat guest that asked for a window.
   * @returns whether the person acted in it within {@link MESSAGES_GESTURE_MS}; that input is then used up, so a page
   * cannot open several windows on one click without a question.
   */
  take(guest: { readonly id: number }): boolean {
    const at = this.last.get(guest.id)
    this.last.delete(guest.id)
    return at !== undefined && this.now() - at <= MESSAGES_GESTURE_MS
  }

  /** @param guest - a chat guest that is gone. */
  forget(guest: { readonly id: number }): void {
    this.last.delete(guest.id)
  }
}
