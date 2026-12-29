/** The corpus adapter applies to expected events only. */
import { expect, it } from 'vitest'
import { productRecording } from '../../../../../snapshots/sdk/vibedev-recording.ts'

const receipt = 'session-log-deepseek/delivery-accepted'

it('removes only upstream receipts and preserves references to the same original events', () => {
  const original = [
    { type: 'session' }, { type: 'turn/start' }, { type: receipt }, { type: 'request/header' },
    { type: 'developer/message', data: { headerSeq: 2 }, sourceEventSeqs: [0, 2] },
  ]
  expect(productRecording(original)).toEqual([
    { type: 'session' }, { type: 'turn/start' }, { type: 'request/header' },
    { type: 'developer/message', data: { headerSeq: 1 }, sourceEventSeqs: [0, 1] },
  ])
  expect(original.at(-1)?.data?.headerSeq).toBe(2)
  expect(() => productRecording([...original, { sourceEventSeqs: [1] }])).toThrow('removed delivery')
})

it('keeps SDK notification sequence numbers separate across Sessions and leaves user text intact', () => {
  const event = (sessionId: string, seq: number, type: string) => ({ method: 'session.event', params: { sessionId, event: { seq, type } } })
  const user = { type: 'user/message', data: { source: { kind: 'user' }, text: 'Check DSH’s plugins when the user asks how to do something in this app, whether it can, or says a capability' } }
  expect(productRecording([event('a', 3, receipt), event('b', 4, 'turn/end'), event('a', 4, 'turn/end'), user]))
    .toEqual([event('b', 4, 'turn/end'), event('a', 3, 'turn/end'), user])
})
