/** VibeDev fork: remove values that earlier releases saved into the profile patch and the shipped defaults cannot use. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isNode, isScalar, isSeq, parseDocument, visit, type Document, type YAMLSeq } from 'yaml'

/** The profile's own patch layer. */
const PATCH_FILE = 'cordis.patch.yml'
/** Profile-local record of the one-time removals that already ran. */
const RECORD_FILE = 'vibedev-migrations.json'

/** One config field removed from the profile patch rows that configure one Loader entry. */
interface ConfigFieldRemoval {
  /** Loader entry id the rows configure. */
  readonly entry: string
  /** Plugin of the entry; a row asserting another plugin name does not apply to the entry and stays. */
  readonly plugin: string
  /** Config field to remove. */
  readonly field: string
  /** Whether the field's YAML node holds a value to remove. */
  readonly removes: (value: unknown) => boolean
  /** Name of a removal that runs once per profile and is then recorded; a removal without one runs at every start. */
  readonly once?: string
}

const REMOVALS: readonly ConfigFieldRemoval[] = [
  // The earlier Models page saved the account catalog here; the route stops at load while the field remains.
  { entry: 'llm-deepseek-account', plugin: '@deepseek-ai/dsh-llm-deepseek-account', field: 'models', removes: () => true },
  // An empty list saved while Discover had no default source replaces the VibeDev index; one saved later is a choice.
  {
    entry: 'plugin-market', plugin: '@deepseek-ai/dsh-plugin-market', field: 'indexes', once: 'plugin-market-empty-indexes',
    removes: value => isSeq(value) && value.items.length === 0,
  },
]

/** Outcome of {@link migrateProfilePatch}. */
export type ProfilePatchMigration = (
  | { readonly changed: false }
  | {
    readonly changed: true
    /** Path of the previous patch text. */
    readonly backup: string
    /** What was removed, each as `<entry id> config.<field>`, in a fixed order. */
    readonly removed: readonly string[]
  }
) & {
  /**
   * Why the record of one-time removals could not be read or written. Patch edits stand either way; an unreadable
   * record skips the one-time removals, and one that was not written lets them run again at the next start.
   */
  readonly recordProblem?: string
}

/** The exact diagnostic of a failure, including a non-Error rejection. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A record this module wrote: the names of the one-time removals that ran. */
function isRecord(value: unknown): value is { version: 1; done: string[] } {
  return typeof value === 'object' && value !== null && 'version' in value && value.version === 1
    && 'done' in value && Array.isArray(value.done) && value.done.every((name: unknown) => typeof name === 'string')
}

/** The one-time removals recorded as done (none without a record), or why the record cannot be used. */
async function readRecord(path: string): Promise<{ readonly done: readonly string[] } | { readonly problem: string }> {
  let raw: unknown
  try { raw = JSON.parse(await readFile(path, 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { done: [] }
    return { problem: `${path} cannot be read: ${messageOf(error)}` }
  }
  return isRecord(raw) ? { done: raw.done } : { problem: `${path} is not a record this version writes` }
}

/** Whether a YAML node or anything inside it carries an anchor, which an alias elsewhere may name. */
function holdsAnchor(node: unknown): boolean {
  if (!isNode(node)) return false
  let anchored = false
  visit(node, (_key, child) => {
    if (isNode(child) && child.anchor !== undefined) {
      anchored = true
      return visit.BREAK
    }
    return undefined
  })
  return anchored
}

/**
 * Whether every alias names an anchor set before it. The parser reports no error for one that does not and only fails
 * when a value is read through it; dsh 0.2.3's stricter loader refuses such a patch.
 */
function aliasesResolve(document: Document): boolean {
  try {
    document.toJS()
    return true
  } catch {
    return false
  }
}

/** Delete one row, keeping the comment written above it: on the following row, above an emptied list, or at the end. */
function deleteRow(document: Document, rows: YAMLSeq, index: number): void {
  const row = rows.items[index]
  const comment = isNode(row) ? row.commentBefore : undefined
  rows.delete(index)
  if (!comment) return
  const next = rows.items[index]
  if (isNode(next)) next.commentBefore = next.commentBefore ? `${comment}\n${next.commentBefore}` : comment
  else if (rows.items.length === 0) rows.commentBefore = comment
  else document.comment = document.comment ? `${comment}\n${document.comment}` : comment
}

/**
 * Apply `removals` to the patch under the profile writer lock.
 * @returns the outcome, or undefined when the patch does not parse as a YAML sequence, which nothing edits.
 */
async function editPatch(
  profileDir: string, removals: readonly ConfigFieldRemoval[], now: () => number,
): Promise<ProfilePatchMigration | undefined> {
  const path = join(profileDir, PATCH_FILE)
  return withFileLock(join(profileDir, 'package.json'), async (): Promise<ProfilePatchMigration | undefined> => {
    const before = await readFile(path, 'utf8')
    const document = parseDocument(before, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    })
    const rows = document.contents
    if (document.errors.length > 0 || !isSeq(rows) || !aliasesResolve(document)) return undefined
    const removed = new Set<ConfigFieldRemoval>()
    for (let index = rows.items.length - 1; index >= 0; index--) {
      const row = rows.items[index]
      if (!isMap(row) || row.has('insert')) continue
      const removal = removals.find(candidate => candidate.entry === document.getIn([index, 'id']))
      const name = document.getIn([index, 'name'])
      if (removal === undefined || (name !== undefined && name !== removal.plugin)) continue
      const config = row.get('config', true)
      const pair = isMap(config) ? config.items.find(item => isScalar(item.key) && item.key.value === removal.field) : undefined
      if (!isMap(config) || pair === undefined || !removal.removes(pair.value)) continue
      const emptiesConfig = config.items.length === 1
      const emptiesRow = emptiesConfig && row.items.length === 1 + Number(row.has('id')) + Number(row.has('name'))
      const dropped = emptiesRow ? [row] : emptiesConfig ? [config] : [pair.key, pair.value]
      if (dropped.some(holdsAnchor)) continue
      config.delete(removal.field)
      if (emptiesConfig) row.delete('config')
      if (emptiesRow) deleteRow(document, rows, index)
      removed.add(removal)
    }
    if (removed.size === 0) return { changed: false }
    const backup = `${path}.bak-${now()}`
    await writeFile(backup, before, { mode: 0o600, flag: 'wx' })
    await writeFileAtomic(path, String(document), { mode: 0o600 })
    return {
      changed: true, backup,
      removed: removals.filter(removal => removed.has(removal)).map(removal => `${removal.entry} config.${removal.field}`),
    }
  })
}

/**
 * Remove values that earlier releases saved into the profile patch and the shipped defaults cannot use:
 * `config.models` of the `llm-deepseek-account` rows at every start (the earlier Models page saved the account
 * catalog there, and the account route stops at load while the field remains), and, once per profile,
 * `config.indexes` of the `plugin-market` rows when it is an empty list (saved while Discover had no default source,
 * it would replace the VibeDev index; an empty list saved after that run is the person's choice and stays). Only
 * top-level override rows of those ids change, and only when they assert no other plugin name; insert rows, `!!js`
 * values, a non-empty or non-list `indexes`, other fields, other rows and comments stay as written. A row left with
 * only its id and name is removed, as the Config Editor does. A value that is, or sits in, the node an anchor names
 * stays, so no alias is left unresolved. The previous text is kept beside the patch as
 * `cordis.patch.yml.bak-<epoch ms>`, and edits hold the profile writer lock on `package.json`.
 *
 * A one-time removal is recorded in `vibedev-migrations.json` in the profile directory, creating the directory for a
 * profile not made yet, once it ran on a patch list or on a profile without a patch, whether or not it removed
 * anything; a patch that does not parse as a YAML sequence, or holds an alias without its anchor, is left untouched and
 * records nothing. A record that cannot
 * be read skips the one-time removals and is left as it is.
 * @param profileDir - Profile directory holding `cordis.patch.yml` and `package.json`.
 * @param now - Clock that names the backup.
 * @returns Whether the patch changed and, when it did, the backup path and what was removed; a record that could not
 *   be read or written is reported, not thrown.
 */
export async function migrateProfilePatch(profileDir: string, now: () => number = Date.now): Promise<ProfilePatchMigration> {
  const recordPath = join(profileDir, RECORD_FILE)
  const record = await readRecord(recordPath)
  // Without a readable record a one-time removal may have run, and an empty list may be the person's choice by now.
  const removals = REMOVALS.filter(removal => removal.once === undefined || ('done' in record && !record.done.includes(removal.once)))
  const pending = removals.flatMap(removal => removal.once === undefined ? [] : [removal.once])
  let text: string | undefined
  try { text = await readFile(join(profileDir, PATCH_FILE), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Most profiles configure none of these entries; they skip the writer lock.
  const outcome = text !== undefined && removals.some(removal => text.includes(removal.entry))
    ? await editPatch(profileDir, removals, now)
    : { changed: false as const }
  if (outcome === undefined) return { changed: false, ...'problem' in record ? { recordProblem: record.problem } : {} }
  if ('problem' in record) return { ...outcome, recordProblem: record.problem }
  if (pending.length === 0) return outcome
  try {
    await mkdir(profileDir, { recursive: true, mode: 0o700 })
    await writeFileAtomic(recordPath, `${JSON.stringify({ version: 1, done: [...record.done, ...pending] }, undefined, 2)}\n`, { mode: 0o600 })
  } catch (error) {
    return { ...outcome, recordProblem: `${recordPath} was not written: ${messageOf(error)}` }
  }
  return outcome
}
