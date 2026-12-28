/**
 * Bounded admission for a fork seed. Every event of the inherited event prefix is
 * deep-copied into the child session, and the whole prefix is encoded as one
 * JSONL frame, so the prefix is measured before any copy exists. The measured
 * value is a proxy: it counts text bytes and JSON values, not the structural
 * punctuation and escaping of the final encoding, and it makes no claim about
 * the process's resident set size.
 * @module @deepseek-ai/dsh-subagent-fork-in-process/seed-budget
 */

import { Buffer } from 'node:buffer'
import { SubagentError } from '@deepseek-ai/dsh-subagent'

/** The largest inherited event prefix a fork may copy into a child. */
export interface SeedBudget {
  /** Most events in the prefix. */
  readonly maxEvents: number
  /** Most UTF-8 bytes in event string values and object keys. */
  readonly maxTextBytes: number
  /**
   * Most JSON values in the prefix: every event, object, array, string,
   * number, boolean, and null. Object keys count toward text bytes, not nodes.
   */
  readonly maxNodes: number
}

function tooLarge(detail: string): SubagentError {
  return new SubagentError(
    `Fork context is too large to seed: ${detail}. Start a fresh subagent with a self-contained task instead.`,
    'FORK_CONTEXT_TOO_LARGE',
  )
}

type Frame =
  | { readonly kind: 'array'; readonly items: Iterator<unknown> }
  | { readonly kind: 'object'; readonly record: Readonly<Record<string, unknown>>; readonly keys: Iterator<string> }

/**
 * Enumerate an object's keys one at a time without materializing them.
 * SessionEvent values are plain JSON records; an inherited enumerable key can
 * only over-count this admission proxy.
 * @param record - the JSON object to enumerate.
 * @returns the enumerable keys in `for...in` order.
 */
function* enumerableKeys(record: Readonly<Record<string, unknown>>): Generator<string> {
  for (const key in record) yield key
}

/**
 * Reject a fork seed that exceeds one of the configured limits.
 *
 * The event count is decided first, before touching an event. Text and node
 * budgets then traverse the prefix lazily: array items and object keys are
 * pulled one at a time, nesting uses an explicit frame stack rather than
 * recursion, strings are measured only after a length check proves they fit the
 * remaining budget, and an exceeded budget stops the traversal immediately.
 * @param events - the parent's frozen event snapshot.
 * @param eventCount - the inherited event prefix length; `events[0, eventCount)` is measured.
 * @param budget - the configured limits.
 * @throws {@link SubagentError} `FORK_CONTEXT_TOO_LARGE` when a limit is exceeded.
 */
export function assertSeedWithinBudget(events: readonly unknown[], eventCount: number, budget: SeedBudget): void {
  if (eventCount > budget.maxEvents) {
    throw tooLarge(`event count ${eventCount} exceeds maxSeedEvents ${budget.maxEvents}`)
  }

  let nodes = 0
  let textBytes = 0
  const stack: Frame[] = []

  const addText = (text: string): void => {
    const remaining = budget.maxTextBytes - textBytes
    // UTF-8 bytes are never fewer than UTF-16 code units, so this rejects a huge
    // string before Buffer.byteLength can flatten it.
    if (text.length > remaining) throw tooLarge(`text exceeds maxSeedTextBytes ${budget.maxTextBytes}`)
    textBytes += Buffer.byteLength(text, 'utf8')
    if (textBytes > budget.maxTextBytes) throw tooLarge(`text exceeds maxSeedTextBytes ${budget.maxTextBytes}`)
  }

  const addValue = (value: unknown): void => {
    nodes += 1
    if (nodes > budget.maxNodes) throw tooLarge(`more than maxSeedNodes ${budget.maxNodes} JSON values`)
    if (typeof value === 'string') { addText(value); return }
    if (value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      stack.push({ kind: 'array', items: value.values() })
      return
    }
    const record = value as Readonly<Record<string, unknown>>
    stack.push({ kind: 'object', record, keys: enumerableKeys(record) })
  }

  for (let index = 0; index < eventCount; index++) {
    addValue(events[index])
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as Frame
      if (frame.kind === 'array') {
        const item = frame.items.next()
        if (item.done === true) { stack.pop(); continue }
        addValue(item.value)
        continue
      }
      const key = frame.keys.next()
      if (key.done === true) { stack.pop(); continue }
      addText(key.value)
      addValue(frame.record[key.value])
    }
  }
}
