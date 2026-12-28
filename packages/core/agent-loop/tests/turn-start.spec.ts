/** The per-turn `turnStartMessageId` the loop stamps on every request, derived from the log alone. */

import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService, createTestAgent, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { turnStartProjectionDefinition } from '../src/turn-start.ts'
import type { TurnStartState } from '../src/turn-start.ts'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'turn-start-test': { kind: 'turn-start-test' } & ContextFormed
  }
}

async function harness(adapter: MockAdapter) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  // The loop injects `sessionData`; memory-backed data keeps the created Sessions out of storage.
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

/** A Context whose only service is the Memory Session data provider; disposed with the test. */
async function memoryFixtureContext(): Promise<Context> {
  const fixtureCtx = new Context()
  onTestFinished(() => fixtureCtx.fiber.dispose())
  await fixtureCtx.plugin(MemorySessionDataService)
  return fixtureCtx
}

function said(text: string, kind: 'user' | 'turn-start-test' = 'user'): UserMessage {
  return kind === 'user'
    ? createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    : createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'turn-start-test' } })
}

const failed: StreamChunk[] = [
  { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } },
  { type: 'finish', reason: { kind: 'error', failure: { message: 'retry', code: 'SERVER' } } },
]

/** Fold a log with the projection alone, as a restored Session would. */
function fold(events: readonly SessionEvent[]): TurnStartState {
  return events.reduce<TurnStartState>(
    (state, event) => turnStartProjectionDefinition.apply(state, event),
    turnStartProjectionDefinition.init(),
  )
}

describe('turnStartMessageId', () => {
  it('stamps the first user message of the turn on every step and retry, keeps it across steering, and renews it per turn', async () => {
    const adapter = new MockAdapter([
      failed,
      toolCallResponse('c1', 'look', {}),
      textResponse('looked'),
      textResponse('second turn'),
      textResponse('third turn'),
    ])
    const ctx = await harness(adapter)
    ctx.on('agent/request-finish', async ({ reason }, next) => {
      if (reason.kind !== 'error' || adapter.requests.length !== 1) return next()
      return { kind: 'retry' }
    })
    const agent = await createTestAgent(ctx, brandString<SessionId>('turn-start'), { provider: 'mock', model: 'mock' })
    const steer = said('also check the audio')
    ctx.tools.register(defineContentToolFixture({
      name: 'look',
      description: '',
      parameters: {},
      execute() {
        agent.steer(steer)
        return Promise.resolve([{ type: 'text', text: 'looked' }])
      },
    }))

    const first = said('watch this')
    let idle = waitForIdle(ctx, agent)
    agent.followup(first)
    await idle
    // Failed attempt, its retry, and the step after the tool call (which entered the steering).
    expect(adapter.requests.slice(0, 3).map(request => request.turnStartMessageId)).toEqual([first.id, first.id, first.id])
    expect(adapter.requests[2]!.messages.some(message => message.id === steer.id)).toBe(true)

    // A turn started by any producer — goal continuation, schedule, relay — renews the marker.
    for (const next of [said('what is in the third shot?'), said('continue the goal', 'turn-start-test')]) {
      idle = waitForIdle(ctx, agent)
      agent.followup(next)
      await idle
      expect(adapter.requests.at(-1)!.turnStartMessageId).toBe(next.id)
    }
    expect(adapter.requests).toHaveLength(5)

    // The marker is a pure function of the log: a fold of the same events, as on resume, agrees.
    const events = agent.session.snapshotEvents()
    expect(fold(events)).toEqual({ awaiting: false, messageId: adapter.requests.at(-1)!.turnStartMessageId })
    // `Session.create(id, events)` is gone: an unpublished Session seeded with the same log replays it as a resume would.
    const restored = await createUnpublishedSession(ctx, {
      id: brandString<SessionId>('turn-start-restored'), seed: events,
    })
    expect(fold(restored.snapshotEvents()).messageId).toBe(adapter.requests.at(-1)!.turnStartMessageId)
  })

  it('keeps the marker when compaction summarizes the turn\'s first message, leaving the runtime to fall back', async () => {
    const adapter = new MockAdapter([toolCallResponse('c1', 'compact', {}), textResponse('done')])
    const ctx = await harness(adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('turn-start-compaction'), { provider: 'mock', model: 'mock' })
    const first = said('watch this')
    const summary = said('summary of the request', 'turn-start-test')
    ctx.tools.register(defineContentToolFixture({
      name: 'compact',
      description: '',
      parameters: {},
      execute() {
        const seq = agent.session.surface.nodes.find(seq => agent.session.eventAt(seq)?.type === 'user/message'
          && (agent.session.eventAt(seq)?.data as UserMessage).id === first.id)!
        agent.session.append('user/message', summary, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
        return Promise.resolve([{ type: 'text', text: 'compacted' }])
      },
    }))
    const idle = waitForIdle(ctx, agent)
    agent.followup(first)
    await idle
    expect(adapter.requests.map(request => request.turnStartMessageId)).toEqual([first.id, first.id])
    // The replacement copy never becomes a turn start; the shadowed marker is absent from the request.
    const after = adapter.requests[1]!
    expect(after.messages.some(message => message.id === first.id)).toBe(false)
    expect(after.messages.some(message => message.id === summary.id)).toBe(true)
  })

  it('folds turn/start to an awaiting state and takes only the first appended user message', async () => {
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('turn-start-fold') })
    const before = said('before any turn')
    session.append('user/message', before, { surfaceOp: 'append' })
    expect(fold(session.snapshotEvents())).toEqual({ awaiting: false, messageId: null })
    session.append('turn/start', { turn: 1 })
    expect(fold(session.snapshotEvents())).toEqual({ awaiting: true, messageId: null })
    const beforeSeq = session.surface.nodes[0]!
    const replacement = said('replacement copy')
    session.append('user/message', replacement, { surfaceOp: { op: 'replace', startSeq: beforeSeq, endSeq: beforeSeq }, sourceEventSeqs: [beforeSeq] })
    expect(fold(session.snapshotEvents())).toEqual({ awaiting: true, messageId: null })
    const opening = said('opening')
    session.append('user/message', opening, { surfaceOp: 'append' })
    session.append('user/message', said('steering'), { surfaceOp: 'append' })
    expect(fold(session.snapshotEvents())).toEqual({ awaiting: false, messageId: opening.id })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(fold(session.snapshotEvents())).toEqual({ awaiting: false, messageId: opening.id })
    session.append('turn/start', { turn: 2 })
    expect(fold(session.snapshotEvents())).toEqual({ awaiting: true, messageId: null })
    const state = fold(session.snapshotEvents())
    expect(turnStartProjectionDefinition.stateSchema.parse(structuredClone(state))).toEqual(state)
  })
})
