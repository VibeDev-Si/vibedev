/** Which chat links open in the system browser at once. */
import { describe, expect, it } from 'vitest'
import {
  MESSAGES_CLICK_MS,
  MESSAGES_LINK_MAX_LENGTH,
  MESSAGES_QUIET_CLICK_LIMIT,
  MESSAGES_QUIET_MAX_MS,
  MESSAGES_QUIET_RESET_MS,
  MESSAGES_QUIET_MS,
  MessagesLinkClicks,
  messagesLinkConcern,
  MessagesQuietGuests,
  messagesStripTokens,
} from '../src/messages-links.ts'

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
    ['localhost', 'http://localhost/admin', 'local'],
    ['a .local name', 'http://printer.local/', 'local'],
    ['an .internal name', 'https://wiki.corp.internal/', 'local'],
    ['localhost with a trailing dot', 'http://localhost./admin', 'local'],
    ['a .localhost name', 'https://app.localhost/', 'local'],
    ['a single-label name', 'http://intranet/', 'local'],
    ['an unusually long address', `https://example.com/${'a'.repeat(MESSAGES_LINK_MAX_LENGTH)}`, 'long'],
  ])('asks first for %s', (_name, url, kind) => {
    expect(messagesLinkConcern(new URL(url).href)?.kind).toBe(kind)
  })

  it('names an internationalized site in Unicode', () => {
    expect(messagesLinkConcern('https://xn--pple-43d.com/')).toEqual({ kind: 'punycode', name: 'аpple.com' })
  })
})

describe('clicked links', () => {
  it('lets one window open for exactly the link clicked, shortly after the click', () => {
    let now = 1_000
    const clicks = new MessagesLinkClicks(() => now)
    const guest = { id: 3 }
    expect(clicks.take(guest, 'https://docs.example.net/a')).toBe(false)
    clicks.note(guest, 'https://docs.example.net/a')
    expect(clicks.take(guest, 'https://docs.example.net/b')).toBe(false)
    clicks.note(guest, 'https://docs.example.net/a')
    now += MESSAGES_CLICK_MS
    expect(clicks.take({ id: 3 }, 'https://docs.example.net/a')).toBe(true)
    // The click is used up.
    expect(clicks.take(guest, 'https://docs.example.net/a')).toBe(false)
    clicks.note(guest, 'https://docs.example.net/a')
    now += MESSAGES_CLICK_MS + 1
    expect(clicks.take(guest, 'https://docs.example.net/a')).toBe(false)
  })
})

describe('quiet guests', () => {
  it('doubles the quiet period with each cancel up to a limit, ends it on a click, and starts over after an open', () => {
    let now = 0
    const quiet = new MessagesQuietGuests(() => now)
    const guest = { id: 4 }
    expect(quiet.isQuiet(guest)).toBe(false)
    quiet.quiet(guest)
    now += MESSAGES_QUIET_MS - 1
    expect(quiet.isQuiet(guest)).toBe(true)
    now += 1
    expect(quiet.isQuiet(guest)).toBe(false)
    // A second cancel soon after: twice as long.
    quiet.quiet(guest)
    now += 2 * MESSAGES_QUIET_MS - 1
    expect(quiet.isQuiet(guest)).toBe(true)
    // A click ends the period; the next cancel still counts as consecutive.
    quiet.clear(guest)
    expect(quiet.isQuiet(guest)).toBe(false)
    quiet.quiet(guest)
    now += 4 * MESSAGES_QUIET_MS - 1
    expect(quiet.isQuiet(guest)).toBe(true)
    // That was the third cancel in a row: a click no longer ends the period, only its time does.
    expect(MESSAGES_QUIET_CLICK_LIMIT).toBe(3)
    quiet.clear(guest)
    expect(quiet.isQuiet(guest)).toBe(true)
    // Never longer than the limit, and a cancel after a period at the limit stays there: the count holds.
    for (let cancel = 0; cancel < 10; cancel++) quiet.quiet(guest)
    now += MESSAGES_QUIET_MAX_MS
    expect(quiet.isQuiet(guest)).toBe(false)
    quiet.quiet(guest)
    now += MESSAGES_QUIET_MAX_MS - 1
    expect(quiet.isQuiet(guest)).toBe(true)
    quiet.clear(guest)
    expect(quiet.isQuiet(guest)).toBe(true)
    now += 1
    // Choosing to open one starts over, and so does an hour without cancels after the last quiet period.
    quiet.forget(guest)
    quiet.quiet(guest)
    now += MESSAGES_QUIET_MS
    expect(quiet.isQuiet(guest)).toBe(false)
    now += MESSAGES_QUIET_RESET_MS + 1
    quiet.quiet(guest)
    now += MESSAGES_QUIET_MS - 1
    expect(quiet.isQuiet(guest)).toBe(true)
    now += 1
    expect(quiet.isQuiet(guest)).toBe(false)
  })
})

describe('sign-in tokens', () => {
  it.each([
    ['query tokens', 'https://e.example/?access_token=a&x=1&scalar_token=b', 'https://e.example/?x=1'],
    ['fragment tokens', 'https://e.example/#access_token=a&state=s', 'https://e.example/#state=s'],
    ['a route with a query in the fragment', 'https://e.example/#/room/x?via=e.example&scalar_token=b', 'https://e.example/#/room/x?via=e.example'],
    ['refresh, id and login tokens', 'https://e.example/?refresh_token=a&id_token=b&loginToken=c&ok=1', 'https://e.example/?ok=1'],
    ['";" separators, keeping them', 'https://e.example/?a=1;access_token=x;b=2&c=3', 'https://e.example/?a=1;b=2&c=3'],
    ['encoded names', 'https://e.example/?scalar%5Ftoken=x&ok=1', 'https://e.example/?ok=1'],
    ['upper-case names', 'https://e.example/?ACCESS_TOKEN=x&ok=1', 'https://e.example/?ok=1'],
  ])('removes %s', (_name, url, expected) => {
    expect(messagesStripTokens(url)).toBe(expected)
  })

  it('removes tokens from URLs encoded in parameter values', () => {
    const inner = 'https://manager.example/?scalar_token=secret&room=1'
    const stripped = messagesStripTokens(`https://e.example/?next=${encodeURIComponent(inner)}&ok=1`)
    expect(stripped).not.toContain('secret')
    expect(decodeURIComponent(new URL(stripped).searchParams.get('next') ?? '')).toBe('https://manager.example/?room=1')
  })

  it('leaves other addresses alone', () => {
    for (const url of ['https://e.example/path?q=token&tokenizer=1', 'https://e.example/#section', 'https://e.example/',
      'https://e.example/search?q=a;b', 'https://e.example/#k=a;b', 'https://e.example/?next=https%3A%2F%2FExample.com&x=%7e']) {
      expect(messagesStripTokens(url)).toBe(url)
    }
  })
})
