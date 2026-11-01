/**
 * VibeDev fork gate: exported declarations of upstream packages (`packages/*` outside `packages/vibedev`, and
 * `vendor/*`) that differ from the last merged upstream commit.
 *
 * Plugins compile against the official npm SDK, so a fork change to an exported declaration is either a compatible
 * addition (a new export, an added optional interface member, an added class member, a re-exported name) or a change
 * that a reviewer must classify. Compatible additions pass and are listed. Every other difference must be recorded in
 * `scripts/vibedev/public-surface.json` with a reviewed kind (`compatible`, `incompatible` or `internal`) and the
 * fingerprints of both sides it was reviewed at; a later change to either side asks for review again. Comparison is
 * syntax-level (comments and whitespace ignored); unannotated exported constants are values, recorded as FORK-DELTA
 * rows rather than checked here.
 *
 * ```sh
 * pnpm run vibedev:public-surface                     # check against the last upstream commit merged into HEAD
 * pnpm run vibedev:public-surface -- --write          # record new or changed differences as unreviewed, drop stale ones
 * pnpm run vibedev:public-surface -- --upstream <ref> # compare with that exact commit, such as one about to be merged
 * ```
 * @module
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

const REGISTRY_PATH = 'scripts/vibedev/public-surface.json'

/** One member of an interface, class, re-export list or augmentation interface. */
export interface SurfaceMember {
  /** Normalized member text. */
  readonly text: string
  /** Whether a consumer may omit it: an optional interface member, or any class member or re-exported name. */
  readonly omissible: boolean
}

/** One exported declaration, normalized. */
export interface SurfaceDeclaration {
  /** Normalized declaration text without bodies, private members or comments. */
  readonly text: string
  /** Header text (name, type parameters, heritage) of a member-bearing declaration. */
  readonly header?: string
  /** Members of an interface, class, re-export list or augmentation interface, by key. */
  readonly members?: ReadonlyMap<string, SurfaceMember>
}

/** How one declaration differs between the upstream commit and the fork. */
export interface SurfaceDifference {
  /** `<file>#<declaration>`. */
  readonly key: string
  /** `added`: fork only; `removed`: upstream only; `changed`: both, with different text. */
  readonly status: 'added' | 'removed' | 'changed'
  /** `addition` passes; `review` must be recorded in the registry. */
  readonly classification: 'addition' | 'review'
  /** Fingerprint of the fork text, or `none`. */
  readonly fork: string
  /** Fingerprint of the upstream text, or `none`. */
  readonly upstream: string
}

/** A reviewed difference in the registry. */
export interface ReviewedDifference {
  /** `unreviewed` fails the check until a reviewer classifies it. */
  readonly kind: 'compatible' | 'incompatible' | 'internal' | 'unreviewed'
  /** Why, with the FORK-DELTA row it belongs to. */
  readonly reason: string
  /** Fork fingerprint the review applies to. */
  readonly fork: string
  /** Upstream fingerprint the review applies to. */
  readonly upstream: string
}

/** The registry file: the upstream ref compared with, and the reviewed differences. */
export interface SurfaceRegistry {
  /**
   * Upstream ref, such as `upstream/master`. The comparison commit is its merge base with HEAD: the last upstream
   * commit merged into the fork. A ref instead of a commit, because maintained files must not name commits
   * (`verify-repository-references`).
   */
  readonly upstream: string
  readonly reviewed: Readonly<Record<string, ReviewedDifference>>
}

/**
 * Join a text's tokens with single spaces, dropping comments and whitespace.
 * @param text - source text.
 * @param jsx - whether the text is TSX.
 * @returns the normalized token text.
 */
export function normalizeTokens(text: string, jsx = false): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, jsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard, text)
  const tokens: string[] = []
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) tokens.push(scanner.getTokenText())
  return tokens.join(' ')
}

/**
 * The fingerprint the registry records for a declaration text.
 * @param text - normalized declaration text, or undefined when the side lacks the declaration.
 * @returns twelve hex characters of its SHA-256, or `none`.
 */
export function fingerprint(text: string | undefined): string {
  return text === undefined ? 'none' : createHash('sha256').update(text).digest('hex').slice(0, 12)
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some(modifier => modifier.kind === kind) ?? false)
}

function memberName(name: ts.PropertyName | undefined, source: ts.SourceFile): string | undefined {
  if (name === undefined) return undefined
  if (ts.isPrivateIdentifier(name)) return undefined
  return name.getText(source)
}

/**
 * Source text of a node up to its body, so implementations never count as declarations. An `async` modifier is
 * dropped: it changes the implementation, not the declared signature.
 */
function withoutBody(node: ts.Node & { readonly body?: ts.Node | undefined }, source: ts.SourceFile): string {
  const start = node.getStart(source)
  const end = node.body === undefined ? node.getEnd() : node.body.getStart(source)
  const asyncModifier = ts.canHaveModifiers(node)
    ? ts.getModifiers(node)?.find(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)
    : undefined
  if (asyncModifier === undefined) return source.text.slice(start, end)
  return source.text.slice(start, asyncModifier.getStart(source)) + source.text.slice(asyncModifier.getEnd(), end)
}

/** A class property's declaration: modifiers, name and type, without an initializer when the type is declared. */
function propertyText(node: ts.PropertyDeclaration, source: ts.SourceFile): string {
  if (node.type !== undefined) return source.text.slice(node.getStart(source), node.type.getEnd())
  return node.getText(source)
}

function headerText(node: ts.InterfaceDeclaration | ts.ClassDeclaration, source: ts.SourceFile, jsx: boolean): string {
  const parts = [
    ...(ts.getModifiers(node) ?? []).map(modifier => modifier.getText(source)),
    node.name?.getText(source) ?? 'default',
    ...(node.typeParameters ?? []).map(parameter => parameter.getText(source)),
    ...(node.heritageClauses ?? []).map(clause => clause.getText(source)),
  ]
  return normalizeTokens(parts.join(' '), jsx)
}

function addMember(members: Map<string, SurfaceMember>, key: string, text: string, omissible: boolean): void {
  // A member's source text includes its `;` or `,` separator only when another member or the author wrote one.
  const member = text.replace(/ [;,]$/u, '')
  const existing = members.get(key)
  members.set(key, existing === undefined ? { text: member, omissible } : { text: `${existing.text} ; ${member}`, omissible: existing.omissible && omissible })
}

function interfaceMembers(node: ts.InterfaceDeclaration, source: ts.SourceFile, jsx: boolean): Map<string, SurfaceMember> {
  const members = new Map<string, SurfaceMember>()
  for (const member of node.members) {
    const name = ts.isPropertySignature(member) || ts.isMethodSignature(member) ? memberName(member.name, source)
      : ts.isCallSignatureDeclaration(member) ? '(call)'
        : ts.isConstructSignatureDeclaration(member) ? '(new)'
          : ts.isIndexSignatureDeclaration(member) ? '[index]' : undefined
    if (name === undefined) continue
    const optional = (ts.isPropertySignature(member) || ts.isMethodSignature(member)) && member.questionToken !== undefined
    addMember(members, name, normalizeTokens(member.getText(source), jsx), optional)
  }
  return members
}

function classMembers(node: ts.ClassDeclaration, source: ts.SourceFile, jsx: boolean): Map<string, SurfaceMember> {
  const members = new Map<string, SurfaceMember>()
  for (const member of node.members) {
    if (hasModifier(member, ts.SyntaxKind.PrivateKeyword)) continue
    if (ts.isConstructorDeclaration(member)) {
      addMember(members, '(constructor)', normalizeTokens(withoutBody(member, source), jsx), true)
      continue
    }
    if (ts.isIndexSignatureDeclaration(member)) {
      addMember(members, '[index]', normalizeTokens(member.getText(source), jsx), true)
      continue
    }
    if (ts.isClassStaticBlockDeclaration(member) || ts.isSemicolonClassElement(member)) continue
    const name = memberName(member.name, source)
    if (name === undefined) continue
    const text = ts.isPropertyDeclaration(member) ? propertyText(member, source)
      : ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)
        ? withoutBody(member, source) : member.getText(source)
    addMember(members, name, normalizeTokens(text, jsx), true)
  }
  return members
}

function membersText(header: string, members: ReadonlyMap<string, SurfaceMember>): string {
  return [header, ...[...members].sort(([a], [b]) => a.localeCompare(b)).map(([key, member]) => `${key}: ${member.text}`)].join(' | ')
}

/**
 * Collect a module's exported declarations.
 * @param fileName - repository-relative path, used for the TSX variant.
 * @param text - module source.
 * @returns declarations by name: `default`, `export from '<module>'`, `declare module '<module>' <Interface>`, or the
 *   exported name.
 */
export function exportedDeclarations(fileName: string, text: string): Map<string, SurfaceDeclaration> {
  const jsx = fileName.endsWith('.tsx')
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, jsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const declarations = new Map<string, SurfaceDeclaration>()
  const put = (name: string, declaration: SurfaceDeclaration): void => {
    const existing = declarations.get(name)
    declarations.set(name, existing === undefined ? declaration : { text: `${existing.text} ; ${declaration.text}` })
  }
  const exported = (node: ts.Node): boolean => hasModifier(node, ts.SyntaxKind.ExportKeyword)
  const nameOf = (node: ts.ClassDeclaration | ts.FunctionDeclaration): string =>
    hasModifier(node, ts.SyntaxKind.DefaultKeyword) ? 'default' : node.name?.text ?? 'default'
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement) && exported(statement)) {
      const header = headerText(statement, source, jsx)
      const members = interfaceMembers(statement, source, jsx)
      put(statement.name.text, { text: membersText(header, members), header, members })
    } else if (ts.isClassDeclaration(statement) && exported(statement)) {
      const header = headerText(statement, source, jsx)
      const members = classMembers(statement, source, jsx)
      put(nameOf(statement), { text: membersText(header, members), header, members })
    } else if (ts.isTypeAliasDeclaration(statement) && exported(statement)) {
      put(statement.name.text, { text: normalizeTokens(statement.getText(source), jsx) })
    } else if (ts.isEnumDeclaration(statement) && exported(statement)) {
      put(statement.name.text, { text: normalizeTokens(statement.getText(source), jsx) })
    } else if (ts.isFunctionDeclaration(statement) && exported(statement)) {
      put(nameOf(statement), { text: normalizeTokens(withoutBody(statement, source), jsx) })
    } else if (ts.isVariableStatement(statement) && exported(statement)) {
      for (const variable of statement.declarationList.declarations) {
        if (!ts.isIdentifier(variable.name)) continue
        const initializer = variable.initializer
        const signature = variable.type !== undefined ? variable.type.getText(source)
          : initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
            ? withoutBody(initializer, source) : undefined
        // Unannotated values are recorded as FORK-DELTA rows; only declared types and function signatures count.
        if (signature !== undefined) put(variable.name.text, { text: normalizeTokens(signature, jsx) })
      }
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined
      && ts.isStringLiteral(statement.moduleSpecifier)) {
      const key = `export from '${statement.moduleSpecifier.text}'`
      const members = new Map<string, SurfaceMember>(declarations.get(key)?.members ?? [])
      const clause = statement.exportClause
      if (clause === undefined) addMember(members, '*', '*', true)
      else if (ts.isNamespaceExport(clause)) addMember(members, `* as ${clause.name.text}`, `* as ${clause.name.text}`, true)
      else for (const element of clause.elements) addMember(members, element.name.text, normalizeTokens(element.getText(source), jsx), true)
      declarations.set(key, { text: membersText(key, members), header: key, members })
    } else if (ts.isExportAssignment(statement)) {
      put('default', { text: normalizeTokens(statement.getText(source), jsx) })
    } else if (ts.isModuleDeclaration(statement) && ts.isStringLiteral(statement.name)
      && statement.body !== undefined && ts.isModuleBlock(statement.body)) {
      for (const inner of statement.body.statements) {
        if (!ts.isInterfaceDeclaration(inner)) continue
        const header = `declare module '${statement.name.text}' ${headerText(inner, source, jsx)}`
        const members = interfaceMembers(inner, source, jsx)
        const key = `declare module '${statement.name.text}' ${inner.name.text}`
        const merged = new Map<string, SurfaceMember>(declarations.get(key)?.members ?? [])
        for (const [name, member] of members) addMember(merged, name, member.text, member.omissible)
        declarations.set(key, { text: membersText(header, merged), header, members: merged })
      }
    }
  }
  return declarations
}

/**
 * Whether a changed declaration only adds: the same header, every upstream member unchanged, and each new member
 * omissible.
 * @param upstream - the upstream declaration.
 * @param fork - the fork declaration.
 * @returns whether the change is a compatible addition.
 */
export function isAddition(upstream: SurfaceDeclaration, fork: SurfaceDeclaration): boolean {
  if (upstream.members === undefined || fork.members === undefined || upstream.header !== fork.header) return false
  for (const [name, member] of upstream.members) if (fork.members.get(name)?.text !== member.text) return false
  for (const [name, member] of fork.members) if (!upstream.members.has(name) && !member.omissible) return false
  return true
}

/**
 * Compare one module between the upstream commit and the fork.
 * @param file - repository-relative path.
 * @param upstreamText - the module at the upstream commit, or undefined when absent there.
 * @param forkText - the module in the fork, or undefined when deleted.
 * @returns the differing declarations.
 */
export function compareModule(file: string, upstreamText: string | undefined, forkText: string | undefined): SurfaceDifference[] {
  const before = upstreamText === undefined ? new Map<string, SurfaceDeclaration>() : exportedDeclarations(file, upstreamText)
  const after = forkText === undefined ? new Map<string, SurfaceDeclaration>() : exportedDeclarations(file, forkText)
  const differences: SurfaceDifference[] = []
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const was = before.get(name)
    const now = after.get(name)
    if (was !== undefined && now !== undefined && was.text === now.text) continue
    const status = was === undefined ? 'added' : now === undefined ? 'removed' : 'changed'
    const classification = status === 'added' || (was !== undefined && now !== undefined && isAddition(was, now)) ? 'addition' : 'review'
    differences.push({ key: `${file}#${name}`, status, classification, fork: fingerprint(now?.text), upstream: fingerprint(was?.text) })
  }
  return differences
}

/**
 * Whether a path holds upstream-owned TypeScript source that the gate compares.
 * @param file - repository-relative path with forward slashes.
 * @returns true for non-test `.ts`/`.tsx`/`.mts` sources under `packages/<group>/<pkg>/src` or `vendor/<pkg>/src`.
 */
export function isUpstreamSource(file: string): boolean {
  if (!/^(packages\/[^/]+\/[^/]+|vendor\/[^/]+)\/src\/.+\.(ts|tsx|mts)$/u.test(file)) return false
  if (file.startsWith('packages/vibedev/') || file.endsWith('.d.ts')) return false
  return !/(\.(spec|test)\.|\/tests?\/|\/__tests__\/)/u.test(file)
}

function git(repoRoot: string, args: readonly string[], stderr: 'inherit' | 'ignore' = 'inherit'): string {
  return execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', stderr] })
}

function showAt(repoRoot: string, ref: string, file: string): string | undefined {
  try { return git(repoRoot, ['show', `${ref}:${file}`], 'ignore') }
  catch { return undefined } // The path is absent at that commit: the module is new in the fork.
}

/**
 * Compare the working tree with an upstream commit.
 * @param repoRoot - repository root.
 * @param upstream - upstream commit or ref.
 * @returns every differing exported declaration, sorted by key.
 */
export function scanPublicSurface(repoRoot: string, upstream: string): SurfaceDifference[] {
  const changed = git(repoRoot, ['diff', '--name-only', '--no-renames', upstream, '--', 'packages', 'vendor'])
    .split('\n').map(line => line.trim()).filter(isUpstreamSource)
  return changed.flatMap((file) => {
    const forkPath = resolve(repoRoot, file)
    return compareModule(file, showAt(repoRoot, upstream, file), existsSync(forkPath) ? readFileSync(forkPath, 'utf8') : undefined)
  }).sort((a, b) => a.key.localeCompare(b.key))
}

const KINDS = new Set(['compatible', 'incompatible', 'internal', 'unreviewed'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReviewed(value: unknown): value is ReviewedDifference {
  return isRecord(value) && typeof value.kind === 'string' && KINDS.has(value.kind) && typeof value.reason === 'string'
    && typeof value.fork === 'string' && typeof value.upstream === 'string'
}

/**
 * Read and validate the registry.
 * @param repoRoot - repository root.
 * @returns the recorded upstream commit and reviewed differences.
 */
export function readRegistry(repoRoot: string): SurfaceRegistry {
  const parsed: unknown = JSON.parse(readFileSync(resolve(repoRoot, REGISTRY_PATH), 'utf8'))
  if (!isRecord(parsed) || typeof parsed.upstream !== 'string' || !isRecord(parsed.reviewed)) {
    throw new Error(`${REGISTRY_PATH}: expected { upstream: string, reviewed: object }`)
  }
  const reviewed: Record<string, ReviewedDifference> = {}
  for (const [key, value] of Object.entries(parsed.reviewed)) {
    if (!isReviewed(value)) throw new Error(`${REGISTRY_PATH}: ${key} needs kind, reason, fork and upstream`)
    reviewed[key] = value
  }
  return { upstream: parsed.upstream, reviewed }
}

/**
 * Problems that fail the gate: a reviewable difference without a matching review, an unreviewed entry, or a stale one.
 * @param differences - the scan result.
 * @param registry - the recorded reviews.
 * @returns one message per problem.
 */
export function registryProblems(differences: readonly SurfaceDifference[], registry: SurfaceRegistry): string[] {
  const problems: string[] = []
  const review = new Map(differences.filter(difference => difference.classification === 'review').map(difference => [difference.key, difference]))
  for (const [key, difference] of review) {
    const entry = registry.reviewed[key]
    if (entry === undefined) problems.push(`${key}: ${difference.status} declaration is not recorded; run with --write, then classify it`)
    else if (entry.fork !== difference.fork || entry.upstream !== difference.upstream) problems.push(`${key}: changed since its review; run with --write, then review it again`)
    else if (entry.kind === 'unreviewed') problems.push(`${key}: recorded but unreviewed; set kind and reason`)
  }
  for (const key of Object.keys(registry.reviewed)) {
    if (!review.has(key)) problems.push(`${key}: recorded but no longer differs (or is now a compatible addition); run with --write to drop it`)
  }
  return problems
}

/**
 * The registry after a scan: matching reviews kept, changed ones reopened, new ones unreviewed, stale ones dropped. The
 * upstream ref is kept.
 * @param differences - the scan result.
 * @param registry - the current registry.
 * @returns the registry to write.
 */
export function updatedRegistry(differences: readonly SurfaceDifference[], registry: SurfaceRegistry): SurfaceRegistry {
  const reviewed: Record<string, ReviewedDifference> = {}
  for (const difference of differences) {
    if (difference.classification !== 'review') continue
    const entry = registry.reviewed[difference.key]
    const unchanged = entry !== undefined && entry.fork === difference.fork && entry.upstream === difference.upstream
    reviewed[difference.key] = unchanged
      ? entry
      : { kind: 'unreviewed', reason: entry?.reason ?? '', fork: difference.fork, upstream: difference.upstream }
  }
  return { upstream: registry.upstream, reviewed }
}

/**
 * The commit to compare with: an explicit ref as given, otherwise the merge base of HEAD and the registry's ref.
 * @param repoRoot - repository root.
 * @param registry - the registry naming the upstream ref.
 * @param explicit - `--upstream` value, when given.
 * @returns the full commit id.
 */
function comparisonCommit(repoRoot: string, registry: SurfaceRegistry, explicit: string | undefined): string {
  if (explicit !== undefined) return git(repoRoot, ['rev-parse', '--verify', `${explicit}^{commit}`]).trim()
  try {
    return git(repoRoot, ['merge-base', 'HEAD', registry.upstream], 'ignore').trim()
  } catch (cause: unknown) {
    throw new Error(`No merge base of HEAD and ${registry.upstream}: fetch deepseek-ai/deepseek-harness as remote "upstream" `
      + 'with full history, or pass --upstream <commit>.', { cause })
  }
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) {
  const repoRoot = resolve(import.meta.dirname, '..', '..')
  const args = process.argv.slice(2)
  const write = args.includes('--write')
  const index = args.indexOf('--upstream')
  const explicit = index === -1 ? undefined : args[index + 1]
  if (index !== -1 && (explicit === undefined || explicit === '' || explicit.startsWith('--'))) throw new Error('--upstream needs a commit or ref')
  const registry = readRegistry(repoRoot)
  const upstream = comparisonCommit(repoRoot, registry, explicit)
  const differences = scanPublicSurface(repoRoot, upstream)
  const additions = differences.filter(difference => difference.classification === 'addition')
  const reviews = differences.filter(difference => difference.classification === 'review')
  console.log(`vibedev:public-surface: ${differences.length} exported declaration(s) differ from upstream ${upstream.slice(0, 10)}: ${additions.length} compatible addition(s), ${reviews.length} reviewed difference(s).`)
  if (write) {
    const next = updatedRegistry(differences, registry)
    writeFileSync(resolve(repoRoot, REGISTRY_PATH), `${JSON.stringify(next, null, 2)}\n`)
    const open = Object.values(next.reviewed).filter(entry => entry.kind === 'unreviewed').length
    console.log(`vibedev:public-surface: wrote ${REGISTRY_PATH}; ${open} entr${open === 1 ? 'y needs' : 'ies need'} review.`)
  } else {
    const problems = registryProblems(differences, registry)
    for (const problem of problems) console.error(`  - ${problem}`)
    if (problems.length > 0) {
      console.error(`vibedev:public-surface: ${problems.length} problem(s). Classify differences in ${REGISTRY_PATH}; see FORK-DELTA.md#public-interfaces.`)
      process.exitCode = 1
    }
  }
}
