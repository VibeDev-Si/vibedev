/** VibeDev fork: remove the DeepSeek account model list that the earlier Models page saved into the profile patch. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument } from 'yaml'

/** Loader entry id of the DeepSeek account route. */
const ACCOUNT_ENTRY = 'llm-deepseek-account'

/** Outcome of {@link removeLegacyAccountModels}. */
export type LegacyAccountModelsCleanup =
  | { readonly changed: false }
  | { readonly changed: true; readonly backup: string }

/**
 * Remove `config.models` from the profile patch rows that configure the DeepSeek account route.
 * The route lists its models from the account service and stops at load when its entry still
 * configures `models`, which the earlier Models page saved as a complete catalog. Other fields,
 * rows, comments and `!!js` values stay as written; a row left with only its id and name is
 * removed, as the Config Editor does. The previous text is kept beside the patch as
 * `cordis.patch.yml.bak-<epoch ms>`. A missing patch, one without such a row, and one that does
 * not parse as a YAML sequence stay untouched. Edits hold the profile writer lock on `package.json`.
 * @param profileDir - Profile directory holding `cordis.patch.yml` and `package.json`.
 * @param now - Clock that names the backup.
 * @returns Whether the patch changed and, when it did, the backup path.
 */
export async function removeLegacyAccountModels(profileDir: string, now: () => number = Date.now): Promise<LegacyAccountModelsCleanup> {
  const path = join(profileDir, 'cordis.patch.yml')
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { changed: false }
    throw error
  }
  // Most profiles never configured the account route; they skip the writer lock.
  if (!text.includes(ACCOUNT_ENTRY)) return { changed: false }
  return withFileLock(join(profileDir, 'package.json'), async (): Promise<LegacyAccountModelsCleanup> => {
    const before = await readFile(path, 'utf8')
    const document = parseDocument(before, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    })
    if (document.errors.length > 0 || !isSeq(document.contents)) return { changed: false }
    let changed = false
    for (let index = document.contents.items.length - 1; index >= 0; index--) {
      const row = document.contents.items[index]
      if (!isMap(row) || document.getIn([index, 'id']) !== ACCOUNT_ENTRY || row.has('insert')) continue
      const config = document.getIn([index, 'config'], true)
      if (!isMap(config) || !config.has('models')) continue
      config.delete('models')
      changed = true
      if (config.items.length === 0) row.delete('config')
      if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) document.delete(index)
    }
    if (!changed) return { changed: false }
    const backup = `${path}.bak-${now()}`
    await writeFile(backup, before, { mode: 0o600, flag: 'wx' })
    await writeFileAtomic(path, String(document), { mode: 0o600 })
    return { changed: true, backup }
  })
}
