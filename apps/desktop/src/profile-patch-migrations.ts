/** VibeDev fork: remove values that earlier releases saved into the profile patch and the shipped defaults cannot use. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isNode, isScalar, isSeq, parseDocument, visit, type Document, type YAMLSeq } from 'yaml'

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
}

const REMOVALS: readonly ConfigFieldRemoval[] = [
  // The earlier Models page saved the account catalog here; the route stops at load while the field remains.
  { entry: 'llm-deepseek-account', plugin: '@deepseek-ai/dsh-llm-deepseek-account', field: 'models', removes: () => true },
  // An empty list saved while Discover had no default source replaces the VibeDev index, leaving no source.
  {
    entry: 'plugin-market', plugin: '@deepseek-ai/dsh-plugin-market', field: 'indexes',
    removes: value => isSeq(value) && value.items.length === 0,
  },
]

/** Outcome of {@link migrateProfilePatch}. */
export type ProfilePatchMigration =
  | { readonly changed: false }
  | {
    readonly changed: true
    /** Path of the previous patch text. */
    readonly backup: string
    /** What was removed, each as `<entry id> config.<field>`, in a fixed order. */
    readonly removed: readonly string[]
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
 * Remove values that earlier releases saved into the profile patch and the shipped defaults cannot use:
 * `config.models` of the `llm-deepseek-account` rows (the earlier Models page saved the account catalog there,
 * and the account route stops at load while the field remains), and `config.indexes` of the `plugin-market`
 * rows when it is an empty list (saved while Discover had no default source, it would replace the VibeDev index
 * and leave Discover without a source). Only top-level override rows of those ids change, and only when they
 * assert no other plugin name; insert rows, `!!js` values, a non-empty or non-list `indexes`, other fields,
 * other rows and comments stay as written. A row left with only its id and name is removed, as the Config Editor
 * does. A value that is, or sits in, the node an anchor names stays, so no alias is left unresolved.
 * The previous text is kept beside the patch as `cordis.patch.yml.bak-<epoch ms>`. A missing patch, one that does
 * not parse as a YAML sequence, and one with nothing to remove stay untouched. Edits hold the profile writer lock
 * on `package.json`; running again changes nothing.
 * @param profileDir - Profile directory holding `cordis.patch.yml` and `package.json`.
 * @param now - Clock that names the backup.
 * @returns Whether the patch changed and, when it did, the backup path and what was removed.
 */
export async function migrateProfilePatch(profileDir: string, now: () => number = Date.now): Promise<ProfilePatchMigration> {
  const path = join(profileDir, 'cordis.patch.yml')
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { changed: false }
    throw error
  }
  // Most profiles configure none of these entries; they skip the writer lock.
  if (!REMOVALS.some(removal => text.includes(removal.entry))) return { changed: false }
  return withFileLock(join(profileDir, 'package.json'), async (): Promise<ProfilePatchMigration> => {
    const before = await readFile(path, 'utf8')
    const document = parseDocument(before, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    })
    const rows = document.contents
    if (document.errors.length > 0 || !isSeq(rows)) return { changed: false }
    const removed = new Set<ConfigFieldRemoval>()
    for (let index = rows.items.length - 1; index >= 0; index--) {
      const row = rows.items[index]
      if (!isMap(row) || row.has('insert')) continue
      const removal = REMOVALS.find(candidate => candidate.entry === document.getIn([index, 'id']))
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
      removed: REMOVALS.filter(removal => removed.has(removal)).map(removal => `${removal.entry} config.${removal.field}`),
    }
  })
}
