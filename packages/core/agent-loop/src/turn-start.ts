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
 * marker; replacement copies such as compaction summaries never start a turn.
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
