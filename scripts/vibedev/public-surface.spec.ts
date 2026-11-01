/** The VibeDev public-surface gate classifies differences between an upstream module and its fork. */
import { describe, expect, it } from 'vitest'
import {
  compareModule, exportedDeclarations, isUpstreamSource, registryProblems, updatedRegistry,
  type SurfaceRegistry,
} from './public-surface.ts'

const FILE = 'packages/web/web/src/types.ts'

/** The single difference between two module texts. */
function only(upstream: string | undefined, fork: string | undefined) {
  const differences = compareModule(FILE, upstream, fork)
  expect(differences).toHaveLength(1)
  return differences[0]!
}

describe('exported declarations', () => {
  it('ignores comments, whitespace, separators, `async`, private class members and function bodies', () => {
    const upstream = 'export class A { /** doc */ run(x: string): Promise<number> { return Promise.resolve(1) } private seen = 1 }\nexport function f(a: number) { return a }\nexport interface I { a: string }'
    const fork = 'export class A {\n  // VibeDev fork: note\n  async run(x: string): Promise<number> { return 2 }\n  private seen = 2\n  #hidden = 3\n}\nexport function f(a: number) { return a + 1 }\nexport interface I {\n  a: string;\n}'
    expect(compareModule(FILE, upstream, fork)).toEqual([])
  })

  it('treats unannotated exported values as values, but keeps declared types and function signatures', () => {
    const declarations = exportedDeclarations(FILE, "export const VALUE = 'a'\nexport const typed: string = 'a'\nexport const run = (x: number): string => String(x)")
    expect([...declarations.keys()].sort()).toEqual(['run', 'typed'])
    expect(compareModule(FILE, "export const VALUE = 'a'", "export const VALUE = 'b'")).toEqual([])
  })
})

describe('classification', () => {
  it('accepts a new export and an added optional interface member as additions', () => {
    expect(only(undefined, 'export interface R { url: string }')).toMatchObject({ status: 'added', classification: 'addition', upstream: 'none' })
    expect(only('export interface R { url: string }', 'export interface R { url: string; title?: string }'))
      .toMatchObject({ status: 'changed', classification: 'addition' })
  })

  it('asks for review when an interface member becomes nullable, is added as required, or disappears', () => {
    expect(only('export interface R { url: string }', 'export interface R { url: string | null }').classification).toBe('review')
    expect(only('export interface R { url: string }', 'export interface R { url: string; extra: number }').classification).toBe('review')
    expect(only('export interface R { url: string; title?: string }', 'export interface R { url: string }').classification).toBe('review')
    expect(only('export interface R<T> { url: T }', 'export interface R<T, U> { url: T }').classification).toBe('review')
  })

  it('accepts added class members and re-exported names, and reviews changed signatures and unions', () => {
    expect(only('export class S { get(id: string): number }', 'export class S { get(id: string): number; lookup(id: string): string }').classification).toBe('addition')
    expect(only("export type { A } from './a.ts'", "export type { A, B } from './a.ts'").classification).toBe('addition')
    expect(only("export type { A, B } from './a.ts'", "export type { A } from './a.ts'").classification).toBe('review')
    expect(only('export function f(a: string): void {}', 'export function f(a: string, b: number): void {}').classification).toBe('review')
    expect(only("export type Reason = 'a' | 'b'", "export type Reason = 'a' | 'b' | 'c'").classification).toBe('review')
  })

  it('treats a module augmentation interface like an interface', () => {
    const upstream = "declare module '@deepseek-ai/cordis' { interface Context { web: Web } }"
    expect(only(upstream, "declare module '@deepseek-ai/cordis' { interface Context { web: Web; brand?: Brand } }"))
      .toMatchObject({ key: `${FILE}#declare module '@deepseek-ai/cordis' Context`, classification: 'addition' })
    expect(only(upstream, "declare module '@deepseek-ai/cordis' { interface Context { web: Web; brand: Brand } }").classification).toBe('review')
  })

  it('reviews a removed export', () => {
    expect(only('export interface R { url: string }', '')).toMatchObject({ status: 'removed', classification: 'review', fork: 'none' })
  })
})

describe('registry', () => {
  const upstream = "export type Reason = 'a' | 'b'"
  const fork = "export type Reason = 'a' | 'b' | 'c'"
  const differences = compareModule(FILE, upstream, fork)
  const key = `${FILE}#Reason`

  it('records new differences as unreviewed, and fails until they are classified', () => {
    const recorded = updatedRegistry(differences, { upstream: 'u1', reviewed: {} })
    const [difference] = differences
    expect(recorded.reviewed[key]).toEqual({ kind: 'unreviewed', reason: '', fork: difference!.fork, upstream: difference!.upstream })
    expect(difference!.fork).not.toBe(difference!.upstream)
    expect(registryProblems(differences, recorded)).toEqual([`${key}: recorded but unreviewed; set kind and reason`])
    const classified: SurfaceRegistry = { upstream: 'u1', reviewed: { [key]: { ...recorded.reviewed[key]!, kind: 'incompatible', reason: 'FORK-DELTA row' } } }
    expect(registryProblems(differences, classified)).toEqual([])
    expect(updatedRegistry(differences, classified)).toEqual(classified)
  })

  it('reopens a review when either side changes, and reports stale entries', () => {
    const recorded = updatedRegistry(differences, { upstream: 'u1', reviewed: {} })
    const classified: SurfaceRegistry = { upstream: 'u1', reviewed: { [key]: { ...recorded.reviewed[key]!, kind: 'incompatible', reason: 'why' } } }
    const changed = compareModule(FILE, upstream, "export type Reason = 'a' | 'b' | 'c' | 'd'")
    expect(registryProblems(changed, classified)).toEqual([`${key}: changed since its review; run with --write, then review it again`])
    expect(updatedRegistry(changed, classified).reviewed[key]).toMatchObject({ kind: 'unreviewed', reason: 'why' })
    expect(registryProblems([], classified)).toEqual([`${key}: recorded but no longer differs (or is now a compatible addition); run with --write to drop it`])
  })
})

describe('sources compared', () => {
  it('covers upstream package and vendor sources, not VibeDev packages, tests or declaration files', () => {
    expect(isUpstreamSource('packages/web/web/src/types.ts')).toBe(true)
    expect(isUpstreamSource('packages/client/ui-primitives/src/WebBlock.tsx')).toBe(true)
    expect(isUpstreamSource('vendor/cordis/src/context.ts')).toBe(true)
    expect(isUpstreamSource('packages/vibedev/client-brand/src/client/Brand.tsx')).toBe(false)
    expect(isUpstreamSource('packages/web/web/tests/web.spec.ts')).toBe(false)
    expect(isUpstreamSource('packages/web/web/src/runtime.spec.ts')).toBe(false)
    expect(isUpstreamSource('packages/web/web/src/types.d.ts')).toBe(false)
    expect(isUpstreamSource('packages/web/web/README.md')).toBe(false)
  })
})
