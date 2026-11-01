import { describe, expect, it } from 'vitest'
import { assertSeedWithinBudget } from '../src/seed-budget.ts'
import type { SeedBudget } from '../src/seed-budget.ts'

/** A budget with every limit well above the fixtures unless a case overrides it. */
function budget(overrides: Partial<SeedBudget> = {}): SeedBudget {
  return { maxEvents: 100, maxTextBytes: 10_000, maxNodes: 10_000, ...overrides }
}

/** The error a synchronous check threw, or undefined when it passed. */
function failure(run: () => void): unknown {
  try { run() } catch (error) { return error }
  return undefined
}

/** The message of a thrown Error, or an empty string for another thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : ''
}

const TOO_LARGE = { code: 'FORK_CONTEXT_TOO_LARGE' }

describe('fork seed budget', () => {
  it('allows an empty prefix under every limit', () => {
    expect(() => { assertSeedWithinBudget([], 0, budget({ maxEvents: 1, maxTextBytes: 1, maxNodes: 1 })) }).not.toThrow()
  })

  it('measures only the completed prefix, not the open turn after it', () => {
    const openTurn = { text: 'x'.repeat(1_000) }
    expect(() => { assertSeedWithinBudget([{ n: 1 }, openTurn], 1, budget({ maxEvents: 1, maxTextBytes: 2, maxNodes: 2 })) }).not.toThrow()
  })

  it('allows the exact event count and rejects one past it', () => {
    const events = [{ n: 1 }, { n: 2 }]
    expect(() => { assertSeedWithinBudget(events, 2, budget({ maxEvents: 2 })) }).not.toThrow()
    const caught = failure(() => { assertSeedWithinBudget(events, 3, budget({ maxEvents: 2 })) })
    expect(caught).toMatchObject(TOO_LARGE)
    expect(messageOf(caught)).toContain('maxSeedEvents')
  })

  it('counts string values and object keys as UTF-8 bytes', () => {
    // Key "k" is one byte; the value "中" is three bytes.
    const events = [{ k: '中' }]
    expect(() => { assertSeedWithinBudget(events, 1, budget({ maxTextBytes: 4 })) }).not.toThrow()
    const caught = failure(() => { assertSeedWithinBudget(events, 1, budget({ maxTextBytes: 3 })) })
    expect(caught).toMatchObject(TOO_LARGE)
    expect(messageOf(caught)).toContain('maxSeedTextBytes')
  })

  it('allows the exact node count and rejects one past it', () => {
    // The object and its string value are two values; the key is text, not a node.
    const events = [{ a: 'x' }]
    expect(() => { assertSeedWithinBudget(events, 1, budget({ maxNodes: 2 })) }).not.toThrow()
    const caught = failure(() => { assertSeedWithinBudget(events, 1, budget({ maxNodes: 1 })) })
    expect(caught).toMatchObject(TOO_LARGE)
    expect(messageOf(caught)).toContain('maxSeedNodes')
  })

  it('counts nulls and booleans as values', () => {
    const events = [{ a: null, b: true }]
    expect(() => { assertSeedWithinBudget(events, 1, budget({ maxNodes: 3 })) }).not.toThrow()
    expect(failure(() => { assertSeedWithinBudget(events, 1, budget({ maxNodes: 2 })) })).toMatchObject(TOO_LARGE)
  })

  it('accepts empty objects and arrays', () => {
    expect(() => { assertSeedWithinBudget([{ object: {}, array: [] }], 1, budget({ maxNodes: 3 })) }).not.toThrow()
  })

  it('ends deep nesting with a defined result instead of a stack overflow', () => {
    const nested = (depth: number): unknown => {
      let value: unknown = 'leaf'
      for (let level = 0; level < depth; level++) value = [value]
      return value
    }
    // 50,000 nested arrays plus the leaf string is one node per level.
    const events = [nested(50_000)]
    expect(() => { assertSeedWithinBudget(events, 1, budget({ maxNodes: 50_001 })) }).not.toThrow()
    const caught = failure(() => { assertSeedWithinBudget(events, 1, budget({ maxNodes: 100 })) })
    expect(caught).toMatchObject(TOO_LARGE)
  })

  it('stops at the node budget instead of walking a large array', () => {
    const items = new Array<unknown>(100_000)
    let reads = 0
    for (let index = 0; index < 3; index++) {
      Object.defineProperty(items, index, { get() { reads += 1; return 0 } })
    }
    Object.defineProperty(items, 3, { get() { throw new Error('read past the node budget') } })
    // The event, the array, and items 0-1 fit; item 2 is the fourth value and exceeds the limit.
    expect(failure(() => { assertSeedWithinBudget([{ items }], 1, budget({ maxNodes: 4 })) })).toMatchObject(TOO_LARGE)
    expect(reads).toBe(3)
  })

  it('does not read later properties after the node budget is exceeded', () => {
    let readLater = false
    const event: Record<string, unknown> = { early: 1 }
    Object.defineProperty(event, 'later', { enumerable: true, get() { readLater = true; return 'x' } })
    expect(failure(() => { assertSeedWithinBudget([event], 1, budget({ maxNodes: 1 })) })).toMatchObject(TOO_LARGE)
    expect(readLater).toBe(false)
  })

  it('rejects a string longer than the remaining text budget without measuring it', () => {
    const huge = 'x'.repeat(1024 * 1024)
    expect(failure(() => { assertSeedWithinBudget([{ huge }], 1, budget({ maxTextBytes: 1024 })) })).toMatchObject(TOO_LARGE)
  })

  it('names the safe action in the rejection', () => {
    const caught = failure(() => { assertSeedWithinBudget([{ a: 1 }], 1, budget({ maxNodes: 1 })) })
    expect(caught).toMatchObject(TOO_LARGE)
    expect(messageOf(caught)).toMatch(/fresh subagent/i)
    expect(messageOf(caught)).toMatch(/self-contained/i)
  })
})
