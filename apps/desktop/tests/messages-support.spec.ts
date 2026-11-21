/** VibeDev: the support script runs against a stand-in for Element's document and Matrix client. */
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import {
  MESSAGES_SUPPORT_BUDGET_MS, MESSAGES_SUPPORT_REQUEST_MS, MESSAGES_SUPPORT_ROOM_WAIT_MS, messagesSupportOutcome, messagesSupportScript,
} from '../src/messages-support.ts'

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
  supportPath: '/api/support/room',
})
const ROOM = '!support:example.org'
const TOKEN = 'syt_ZXhhbXBsZQ_secret'

afterEach(() => { vi.useRealTimers() })

interface Reply { readonly status: number; readonly json: () => Promise<unknown> }

/**
 * Element's document as the script sees it: its origin, `window.mxMatrixClientPeg` with a Matrix client whose rooms the
 * test changes as a sync would, `fetch`, and the timers and clock of the test (fake timers when a test installs them).
 */
function element(reply: Reply | (() => Promise<Reply>), overrides: { origin?: string; homeserver?: string; token?: string } = {}) {
  const rooms = new Map<string, string>()
  const fetch = vi.fn(async (_url: string, _init: object): Promise<Reply> => typeof reply === 'function' ? reply() : reply)
  const joinRoom = vi.fn(async (roomId: string): Promise<object> => {
    rooms.set(roomId, 'join')
    return {}
  })
  const client = {
    getHomeserverUrl: () => `${overrides.homeserver ?? 'https://matrix.example.org'}/`,
    getAccessToken: () => overrides.token ?? TOKEN,
    getRoom: (roomId: string) => {
      const membership = rooms.get(roomId)
      return membership === undefined ? null : { getMyMembership: () => membership }
    },
    joinRoom,
  }
  const context = {
    location: { origin: overrides.origin ?? 'https://chat.example.org' },
    window: { mxMatrixClientPeg: { get: () => client } },
    fetch,
    AbortSignal: { timeout: (ms: number) => ({ timeout: ms }) },
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    Date: { now: () => Date.now() },
  }
  let settled: unknown
  const run = (): Promise<unknown> => {
    // The script is an async function expression, so it evaluates to the promise of its answer, which this adopts.
    const evaluated: unknown = runInNewContext(messagesSupportScript(deployment, '/api/support/room'), context)
    const result = Promise.resolve(evaluated)
    void result.then((value) => { settled = value })
    return result
  }
  return { rooms, fetch, joinRoom, run, settled: () => settled }
}

const answer = (status: number, body: unknown = {}): Reply => ({ status, json: async () => body })
const room = answer(200, { room_id: ROOM })

describe('support script', () => {
  it('waits until Element learns of the invitation, joins the room, and then answers ready', async () => {
    vi.useFakeTimers()
    const chat = element(room)
    const join = Promise.withResolvers<object>()
    chat.joinRoom.mockImplementationOnce(async (roomId) => {
      await join.promise
      chat.rooms.set(roomId, 'join')
      return {}
    })
    const result = chat.run()
    await vi.advanceTimersByTimeAsync(1_000)
    // The answer arrived, but Element has not synced the invitation yet.
    expect(chat.settled()).toBeUndefined()
    expect(chat.joinRoom).not.toHaveBeenCalled()
    chat.rooms.set(ROOM, 'invite')
    await vi.advanceTimersByTimeAsync(200)
    expect(chat.joinRoom).toHaveBeenCalledExactlyOnceWith(ROOM)
    // The desktop opens the room only once the join has finished.
    expect(chat.settled()).toBeUndefined()
    join.resolve({})
    await expect(result).resolves.toEqual({ status: 'ready', roomId: ROOM })
    expect(chat.rooms.get(ROOM)).toBe('join')
  })

  it('opens a room the account is in already without joining it again', async () => {
    const chat = element(room)
    chat.rooms.set(ROOM, 'join')
    await expect(chat.run()).resolves.toEqual({ status: 'ready', roomId: ROOM })
    expect(chat.joinRoom).not.toHaveBeenCalled()
  })

  it(`answers ready after ${String(MESSAGES_SUPPORT_ROOM_WAIT_MS)} ms when Element never learns of the room`, async () => {
    vi.useFakeTimers()
    const chat = element(room)
    const result = chat.run()
    await vi.advanceTimersByTimeAsync(MESSAGES_SUPPORT_ROOM_WAIT_MS - 1)
    expect(chat.settled()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    await expect(result).resolves.toEqual({ status: 'ready', roomId: ROOM })
    expect(chat.joinRoom).not.toHaveBeenCalled()
  })

  it('answers ready when the join fails', async () => {
    const chat = element(room)
    chat.rooms.set(ROOM, 'invite')
    chat.joinRoom.mockRejectedValueOnce(new Error('M_FORBIDDEN'))
    await expect(chat.run()).resolves.toEqual({ status: 'ready', roomId: ROOM })
    expect(chat.joinRoom).toHaveBeenCalledOnce()
  })

  it('answers ready within its budget when a slow answer, a late room and an endless join add up', async () => {
    vi.useFakeTimers()
    const chat = element(() => new Promise((resolve) => { setTimeout(() => { resolve(room) }, MESSAGES_SUPPORT_REQUEST_MS - 1_000) }))
    chat.joinRoom.mockReturnValueOnce(new Promise(() => {}))
    const result = chat.run()
    await vi.advanceTimersByTimeAsync(16_000)
    chat.rooms.set(ROOM, 'invite')
    await vi.advanceTimersByTimeAsync(MESSAGES_SUPPORT_BUDGET_MS - 16_000 - 1)
    expect(chat.joinRoom).toHaveBeenCalledOnce()
    expect(chat.settled()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toEqual({ status: 'ready', roomId: ROOM })
    // The main process waits 2 s longer than the budget (messages.ts).
    expect(MESSAGES_SUPPORT_BUDGET_MS + 2_000).toBe(20_000)
  })

  it.each([
    ['a room being prepared', answer(202), { status: 'pending' }],
    ['an expired chat session', answer(401), { status: 'sign-in' }],
    ['a refused account', answer(403), { status: 'unavailable' }],
    ['a server error', answer(500), { status: 'failed' }],
    ['a malformed answer', { status: 200, json: async () => { throw new SyntaxError('bad JSON') } }, { status: 'failed' }],
  ])('answers %s as before', async (_name, reply, outcome) => {
    const chat = element(reply)
    await expect(chat.run()).resolves.toEqual(outcome)
    expect(chat.joinRoom).not.toHaveBeenCalled()
  })

  it('answers failed for a request that fails, and sign-in without a Matrix session of the deployment', async () => {
    const failing = element(() => Promise.reject(new TypeError('Failed to fetch')))
    await expect(failing.run()).resolves.toEqual({ status: 'failed' })
    for (const overrides of [{ origin: 'https://other.example.org' }, { homeserver: 'https://matrix.other.example.org' }, { token: '' }]) {
      const chat = element(room, overrides)
      await expect(chat.run(), JSON.stringify(overrides)).resolves.toEqual({ status: 'sign-in' })
      expect(chat.fetch).not.toHaveBeenCalled()
    }
  })

  it('sends the token only to the support endpoint and answers only a status and a room id', async () => {
    const chat = element(room)
    chat.rooms.set(ROOM, 'invite')
    const result = await chat.run()
    expect(chat.fetch).toHaveBeenCalledExactlyOnceWith('/api/support/room', {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${TOKEN}` }, signal: { timeout: MESSAGES_SUPPORT_REQUEST_MS },
    })
    // Joining uses Element's own client, which holds the session; the script hands it nothing but the room.
    expect(chat.joinRoom.mock.calls).toEqual([[ROOM]])
    expect(Object.keys(result as object).sort()).toEqual(['roomId', 'status'])
    expect(JSON.stringify(result)).not.toContain(TOKEN)
  })

  it('leaves a malformed room id to the outcome check', async () => {
    const chat = element(answer(200, { room_id: 42 }))
    const value = await chat.run()
    expect(value).toEqual({ status: 'ready', roomId: 42 })
    expect(chat.joinRoom).not.toHaveBeenCalled()
    expect(messagesSupportOutcome(deployment, value)).toEqual({ status: 'failed' })
    expect(messagesSupportOutcome(deployment, { status: 'ready', roomId: ROOM })).toEqual({ status: 'ready', roomId: ROOM })
  })
})
