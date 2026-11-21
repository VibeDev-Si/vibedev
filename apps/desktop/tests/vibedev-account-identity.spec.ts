/** VibeDev: the Messages identity read from the account plugin's Host route: three states, ordered reads, isolated listeners. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectVibeDevAccount, pluginAccountView, vibedevIdentity, VIBEDEV_ACCOUNT_ROUTE, type VibeDevIdentityRead } from '../src/vibedev-account-backend.ts'

const ORIGIN = 'http://127.0.0.1:19387'
const COOKIE = 'dsh-auth-fixture=signed'
const LINKS = { topUp: 'https://vibedev.example/purchase', usage: 'https://vibedev.example/usage' }

afterEach(() => { vi.restoreAllMocks() })

function host(initial: Record<string, unknown>) {
  const state: { view: Record<string, unknown>; fail: boolean } = { view: { links: LINKS, primary: true, ...initial }, fail: false }
  const send = vi.fn(async (input: string): Promise<Response> => {
    if (state.fail) throw new TypeError('fetch failed')
    return new URL(input).pathname === VIBEDEV_ACCOUNT_ROUTE ? Response.json(state.view) : new Response(null, { status: 404 })
  })
  return { state, send }
}

describe('Messages identity', () => {
  it.each([
    ['a plugin sign-in with a user id', { source: 'plugin', user: { id: '8451', nickname: 'Ada', email: 'ada@example.org' } },
      { kind: 'signed-in', subject: '8451', name: 'Ada', email: 'ada@example.org' }],
    ['a Host account with a numeric id', { source: 'host', user: { id: 8451 } }, { kind: 'signed-in', subject: '8451' }],
    ['no credential', { source: 'none' }, { kind: 'signed-out' }],
    ['an API key instead of an app account', { source: 'key', user: { id: '8451' } }, { kind: 'signed-out' }],
    ['a signed-in account whose id could not be read', { source: 'plugin' }, { kind: 'unknown' }],
    ['an id the consent service would refuse', { source: 'plugin', user: { id: '08451' } }, { kind: 'unknown' }],
    ['a plugin that is not the main account', { source: 'plugin', primary: false, user: { id: '8451' } }, { kind: 'unknown' }],
  ])('reads %s', (_name, view, identity) => {
    expect(vibedevIdentity(pluginAccountView({ links: LINKS, primary: true, ...view }))).toEqual(identity)
  })

  it('keeps names on one line', () => {
    const view = pluginAccountView({ source: 'plugin', primary: true, links: LINKS, user: { id: '1', nickname: 'Ada\nAllow sign-in', email: 'x'.repeat(400) } })
    expect(vibedevIdentity(view)).toEqual({ kind: 'signed-in', subject: '1', name: 'Ada Allow sign-in' })
  })

  it('numbers every read when it is issued and reports a failed read as unknown', async () => {
    const h = host({ source: 'plugin', user: { id: '8451' } })
    const account = (await connectVibeDevAccount(ORIGIN, COOKIE, h.send))!
    const first = await account.identity()
    expect(first.identity).toEqual({ kind: 'signed-in', subject: '8451' })
    h.state.fail = true
    const second = await account.identity()
    expect(second).toEqual({ identity: { kind: 'unknown' }, sequence: first.sequence + 1 })
  })

  it('gives the poll identity to its own listener before the welcome listener, which a throwing identity listener does not stop', async () => {
    const h = host({ source: 'plugin', user: { id: '8451' } })
    const account = (await connectVibeDevAccount(ORIGIN, COOKIE, h.send, { idleMs: 60_000 }))!
    const order: string[] = []
    const reads: VibeDevIdentityRead[] = []
    const failed = vi.fn()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stop = account.watch(() => { order.push('welcome') }, failed, (read) => {
      reads.push(read)
      order.push('identity')
      throw new Error('listener bug')
    })
    try {
      await vi.waitFor(() => { expect(order).toEqual(['identity', 'welcome']) })
      expect(reads[0]?.identity).toEqual({ kind: 'signed-in', subject: '8451' })
      expect(failed).not.toHaveBeenCalled()
      expect(logged).toHaveBeenCalledWith('vibedev account: the identity listener failed', expect.any(Error))
      const later = await account.identity()
      expect(later.sequence).toBeGreaterThan(reads[0]!.sequence)
    } finally { stop() }
  })
})
