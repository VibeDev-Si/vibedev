/**
 * The in-process FORK subagent backend: registers a {@link SubagentProvider} on
 * `ctx.subagents` that runs each child as a child {@link Agent} SEEDED with a prefix of the
 * parent's session log — so the child inherits the parent's conversation context instead of
 * starting fresh. The seed ends at the last `turn/end`: the current tool-call turn is
 * unbalanced and cannot be replayed as a valid child session.
 * @module @deepseek-ai/dsh-subagent-fork-in-process
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  ContinuableCreateRequest,
  ContinuableCreateSpec,
  SubagentCapabilities,
  SubagentProvider,
} from '@deepseek-ai/dsh-subagent'
import { assertSeedWithinBudget } from './seed-budget.ts'
import type { SeedBudget } from './seed-budget.ts'

export const name = 'subagent-fork-in-process'
// `tools` is deliberately NOT injected — same rationale as subagent-spawn-in-process: the
// per-run structured runtime gates its capture-tool registration on `tools`
// itself, so this backend's apply timing (and the delegation tool's position
// in the model-visible tool list) is unchanged by structured output.
export const inject = ['subagents']

/** Config: the provider name and the admission limits of the inherited seed. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `fork`). */
  providerName: string
  /**
   * Most events a fork may copy from the parent's completed turns (default
   * 10,000). A larger prefix is rejected before any child session exists, with
   * `FORK_CONTEXT_TOO_LARGE`: start a fresh subagent with a self-contained task.
   */
  maxSeedEvents?: number
  /**
   * Most UTF-8 bytes in event string values and object keys that a fork may copy
   * (default 16 MiB). The budget covers the seed's text, not the structural
   * punctuation or escaping added by the persisted JSONL encoding.
   */
  maxSeedTextBytes?: number
  /**
   * Most JSON values in the copied prefix (default 200,000): events, objects,
   * arrays, strings, numbers, booleans, and nulls; object keys count as text.
   */
  maxSeedNodes?: number
}

const DEFAULT_MAX_SEED_EVENTS = 10_000
const DEFAULT_MAX_SEED_TEXT_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_SEED_NODES = 200_000

export const Config: z<Config> = z.object({
  providerName: z.string().default('fork'),
  maxSeedEvents: z.natural().min(1).default(DEFAULT_MAX_SEED_EVENTS),
  maxSeedTextBytes: z.natural().min(1).default(DEFAULT_MAX_SEED_TEXT_BYTES),
  maxSeedNodes: z.natural().min(1).default(DEFAULT_MAX_SEED_NODES),
})

/**
 * The balanced completed-turn prefix of `parent`'s log: every event up to and including the
 * last `turn/end`. The in-flight turn is excluded; before any completed turn the child starts
 * fresh. Because live sequence numbers equal array indexes, the result remains a valid seed
 * beginning at sequence zero.
 * @param parent - the agent whose session log to slice.
 * @param budget - the seed admission limits applied before the prefix is cut.
 * @returns the seed events, contiguous from seq 0; empty when no turn has completed.
 * @throws {@link SubagentError} `FORK_CONTEXT_TOO_LARGE` when the prefix exceeds a limit.
 */
function completedTurnPrefix(parent: Agent, budget: SeedBudget): SessionEvent[] {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const events = parent.session.snapshotEvents()
  const lastEnd = events.findLast(e => e.type === 'turn/end')
  if (lastEnd === undefined) return []
  // seq === array index (the append contract), so the prefix ends at lastEnd.seq + 1.
  const end = lastEnd.seq + 1
  assertSeedWithinBudget(events, end, budget)
  return events.slice(0, end)
}

/**
 * The fork provider. Supports `depthLimit` and `outputSchema` (via the shared
 * in-process structured runtime), `agentOptions` (merged over the parent
 * route). The child inherits its parent's preset composition.
 */
class ForkInProcessProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    agentPreset: false,
    outputSchema: true,
    depthLimit: true,
  }
  // Context contract: a forked child IS seeded with the parent's completed-turn prefix.
  readonly inheritsParentContext = true

  constructor(readonly name: string, private readonly budget: SeedBudget) {}

  prepareContinuable(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec> {
    // The fork prefix is captured ONCE, at creation: it becomes part of the
    // child's own durable transcript, so a later cold resume replays that
    // prefix instead of re-forking the parent's newer history. Admission runs
    // against the parent's frozen snapshot before the prefix is cut or copied.
    const seed = completedTurnPrefix(request.parent, this.budget)
    return Promise.resolve(seed.length > 0 ? { seed } : {})
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.subagents.registerProvider(new ForkInProcessProvider(config.providerName, {
    maxEvents: config.maxSeedEvents ?? DEFAULT_MAX_SEED_EVENTS,
    maxTextBytes: config.maxSeedTextBytes ?? DEFAULT_MAX_SEED_TEXT_BYTES,
    maxNodes: config.maxSeedNodes ?? DEFAULT_MAX_SEED_NODES,
  }))
}
