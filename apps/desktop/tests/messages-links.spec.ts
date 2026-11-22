/** Which chat links open in the system browser at once. */
import { describe, expect, it } from 'vitest'
import { MESSAGES_GESTURE_MS, MESSAGES_LINK_MAX_LENGTH, MessagesGestures, messagesLinkConcern } from '../src/messages-links.ts'

describe('link concerns', () => {
  it('opens ordinary links at once', () => {
    for (const url of ['https://docs.example.net/guide', 'http://example.com/', 'https://github.com/login/oauth/authorize?state=x&client_id=y']) {
      expect(messagesLinkConcern(new URL(url).href)).toBeUndefined()
    }
  })

  it.each([
    ['an IPv4 address', 'https://203.0.113.7/login', 'ip-address'],
    ['an IPv4 address in hexadecimal', 'http://0x7f.1/', 'ip-address'],
    ['an IPv6 address', 'https://[2001:db8::1]/', 'ip-address'],
    ['a Punycode name', 'https://xn--pple-43d.com/', 'punycode'],
    ['a Punycode label in a subdomain', 'https://xn--80ak6aa92e.example.com/', 'punycode'],
    ['a non-standard port', 'https://example.com:8443/', 'port'],
    ['an unusually long address', `https://example.com/${'a'.repeat(MESSAGES_LINK_MAX_LENGTH)}`, 'long'],
  ])('asks first for %s', (_name, url, kind) => {
    expect(messagesLinkConcern(new URL(url).href)?.kind).toBe(kind)
  })

  it('names an internationalized site in Unicode', () => {
    expect(messagesLinkConcern('https://xn--pple-43d.com/')).toEqual({ kind: 'punycode', name: 'аpple.com' })
  })
})

describe('gestures', () => {
  it('lets one window use the input of the last few seconds', () => {
    let now = 1_000
    const gestures = new MessagesGestures(() => now)
    const guest = { id: 3 }
    expect(gestures.take(guest)).toBe(false)
    gestures.note(guest)
    now += MESSAGES_GESTURE_MS
    expect(gestures.take(guest)).toBe(true)
    // The input is used up: a second window on the same click asks first.
    expect(gestures.take(guest)).toBe(false)
    gestures.note(guest)
    now += MESSAGES_GESTURE_MS + 1
    expect(gestures.take(guest)).toBe(false)
    // Another object for the same guest counts as the same guest.
    gestures.note({ id: 3 })
    expect(gestures.take(guest)).toBe(true)
  })
})
