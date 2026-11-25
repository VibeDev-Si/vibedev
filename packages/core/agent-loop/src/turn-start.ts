/**
 * Host projection of the current turn's first message identity.
 * @module @deepseek-ai/dsh-agent-loop/turn-start
 */

import type { MessageId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

/** The first message identity after the latest turn boundary. */
export interface TurnStartState {
  /** Whether the latest `turn/start` still awaits its first appended `user/message`. */
  readonly awaiting: boolean
  /** Identity of the latest turn's first appended `user/message`; null before one is committed. */
  readonly messageId: MessageId | null
}

const turnStartSchema: z.ZodType<TurnStartState> = z.object({
  awaiting: z.boolean(),
  messageId: z.string().min(1).transform(brandString<MessageId>).nullable(),
})

const INITIAL: TurnStartState = Object.freeze({ awaiting: false, messageId: null })

/**
 * Fold that records the first `user/message` appended after each `turn/start`.
 * The value depends only on the log, so a resumed Session derives the same
 * marker.
 *
 * Only append-origin events (`surfaceOp: 'append'`) count. A replacement copy,
 * such as a compaction summary or another surface rewrite, never starts a
 * turn: it may reuse an earlier message's identity (the replacement in
 * `tests/request-freeze.spec.ts` keeps the replaced user message's id), and
 * taking it as the marker would move the turn start back to that much older
 * position, re-delivering earlier media as current.
 */
export const turnStartProjectionDefinition = {
  key: 'turnStartMessage',
  stateVersion: 1,
  stateSchema: turnStartSchema,
  init: () => INITIAL,
  apply: (state, event) => {
    if (event.type === 'turn/start') return { awaiting: true, messageId: null }
    if (!state.awaiting || event.type !== 'user/message' || !isAppendSurfaceEvent(event)) return state
    return { awaiting: false, messageId: event.data.id }
  },
} satisfies ProjectionDefinition<'turnStartMessage', TurnStartState>
