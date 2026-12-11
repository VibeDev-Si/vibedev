/**
 * The in-process fork provider: a continuable provider whose children start
 * with the parent's completed turns. The subagent
 * manager selects and forks that history.
 * @module @deepseek-ai/dsh-subagent-fork-in-process
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SubagentCapabilities, SubagentProvider } from '@deepseek-ai/dsh-subagent'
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
  readonly inheritsParentContext = true
  readonly continuable = true

  constructor(readonly name: string, private readonly budget: SeedBudget) {}

  /**
   * VibeDev fork: the manager forks the parent's completed turns; this admits that prefix against the
   * configured limits, as read and before it is copied, so an oversized one fails before any child exists.
   * @param events - the parent's events as read at admission.
   * @param eventCount - the completed-turn prefix length; `events[0, eventCount)` is measured.
   * @throws {@link SubagentError} `FORK_CONTEXT_TOO_LARGE` when the prefix exceeds a limit.
   */
  admitSeed(events: readonly unknown[], eventCount: number): void {
    assertSeedWithinBudget(events, eventCount, this.budget)
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.subagents.registerProvider(new ForkInProcessProvider(config.providerName, {
    maxEvents: config.maxSeedEvents ?? DEFAULT_MAX_SEED_EVENTS,
    maxTextBytes: config.maxSeedTextBytes ?? DEFAULT_MAX_SEED_TEXT_BYTES,
    maxNodes: config.maxSeedNodes ?? DEFAULT_MAX_SEED_NODES,
  }))
}
