import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { installDesktopUpdateTaskControl } from '../src/update-tasks.ts'

/** A Host context with idle task services; requests reach the control through the real request waterfall. */
function host() {
  const ctx = new Context()
  ctx.provide('agents', { list: () => [] } as never)
  ctx.provide('jobs', { list: () => [] } as never)
  const control = installDesktopUpdateTaskControl(ctx)
  /** One request that stays open until `finish` is called; the control reads only its method. */
  const open = (method: string | undefined) => {
    const done = Promise.withResolvers<undefined>()
    const status: number[] = []
    const request = method === undefined ? {} : { method }
    const response = { writeHead: (code: number) => { status.push(code) }, end: () => undefined }
    const settled = ctx.waterfall('connection/request', request as never, response as never, async () => { await done.promise })
    return { finish: () => { done.resolve(undefined) }, settled, status }
  }
  return { control, open }
}

const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise, new Promise<'pending'>((resolve) => { setTimeout(() => { resolve('pending') }, ms) })])

describe('desktop update admission', () => {
  // VibeDev fork: the account plugin keeps a GET long poll open for up to 25 s; waiting for it made the
  // 10 s update deadline fail about every other attempt ("task inspection timed out").
  it('does not wait for an open read request (a long poll) before installing', async () => {
    const { control, open } = host()
    const poll = open('GET')
    expect(await within(control('lock'), 1000)).toBeNull()
    poll.finish(); await poll.settled
  })

  it('still waits for an admitted write to finish', async () => {
    const { control, open } = host()
    const write = open('POST')
    expect(await within(control('lock'), 200)).toBe('pending')
    write.finish(); await write.settled
    expect(await within(control('lock'), 1000)).toBeNull()
  })

  // Upstream's host-update-tasks spec admits requests whose method is not set at all; a request that is
  // not provably a read must drain, or a state change could slip past the lock.
  it('drains a request whose method is unknown', async () => {
    const { control, open } = host()
    const unknown = open(undefined)
    expect(await within(control('lock'), 200)).toBe('pending')
    unknown.finish(); await unknown.settled
    expect(await within(control('lock'), 1000)).toBeNull()
  })

  it('refuses new requests of any kind while locked, and admits them again after unlock', async () => {
    const { control, open } = host()
    await control('lock')
    const refused = open('GET'); await refused.settled
    expect(refused.status).toEqual([503])
    await control('unlock')
    const admitted = open('GET'); admitted.finish(); await admitted.settled
    expect(admitted.status).toEqual([])
  })
})
