/**
 * VibeDev fork: uninstall, once per profile, the copy of the retired VibeDev Ecosystem that an earlier release left
 * there.
 *
 * VibeDev shipped the ecosystem as a plugin it owned until dsh 0.2.2-rc.2. An update of that built-in plugin installed
 * the newer release into the profile beside the shipped copy, as a dependency the profile declares but does not
 * select. Now that the application ships no ecosystem, that copy would be listed on the Plugins page as an installed
 * plugin that is switched off. The first start that can examine the profile removes it the way the page's Uninstall
 * does, and records that it did. A copy that runs stays, and so does every copy a person installs afterwards: a plugin
 * they switch off, or one a recovery start deselects, is not a leftover.
 * @module
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PluginManager } from '@deepseek-ai/dsh-plugin-manager'

/** Package name of the retired ecosystem. */
export const RETIRED_ECOSYSTEM = '@vibedev-si/dsh-ecosystem'

/** The profile's record of one-time passes, which the desktop shell's patch migrations also write. */
const RECORD_FILE = 'vibedev-migrations.json'
/** This pass's name in the record. */
const PASS = 'ecosystem-leftover'

/**
 * What {@link removeEcosystemLeftover} did: found the pass already recorded, found no copy to remove, kept a copy in
 * use, uninstalled a copy, or could not uninstall one, with the plugin manager's own words.
 */
export type EcosystemLeftover =
  | { readonly outcome: 'settled' | 'absent' | 'kept' | 'removed' }
  | { readonly outcome: 'failed'; readonly reason: string }

/** The names the record lists as done, `undefined` without a record, or `'unreadable'` for a file not to rewrite. */
async function recorded(profileDir: string): Promise<readonly string[] | undefined | 'unreadable'> {
  let text: string
  try {
    text = await readFile(join(profileDir, RECORD_FILE), 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'unreadable'
  }
  let record: { version?: unknown; done?: unknown }
  try {
    record = JSON.parse(text) as { version?: unknown; done?: unknown }
  } catch (_notJson) {
    // Not JSON: not a record this version writes.
    return 'unreadable'
  }
  if (record.version === 1 && Array.isArray(record.done) && record.done.every(name => typeof name === 'string')) {
    return record.done
  }
  return 'unreadable'
}

/** Record the pass as done, keeping the names already there. A write that fails lets the pass run again. */
async function settle(profileDir: string, done: readonly string[] | undefined): Promise<void> {
  const path = join(profileDir, RECORD_FILE)
  const next = `${path}.${String(process.pid)}.tmp`
  try {
    await writeFile(next, `${JSON.stringify({ version: 1, done: [...done ?? [], PASS] }, undefined, 2)}\n`, { mode: 0o600 })
  } catch (_writeFailed) {
    // The next start examines the profile again.
    return
  }
  try {
    await rename(next, path)
  } catch (_renameFailed) {
    // The next start examines the profile again.
  }
}

/** Whether the profile's manifest declares the package; `undefined` when the manifest cannot be read. */
async function declares(profileDir: string): Promise<boolean | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> }
    return manifest.dependencies?.[RETIRED_ECOSYSTEM] !== undefined
  } catch (_error) {
    return undefined
  }
}

/** Whether a Loader entry runs the package, whatever row mounts it. */
async function runs(manager: PluginManager): Promise<boolean> {
  return (await manager.listPlugins()).some(entry => entry.moduleName === RETIRED_ECOSYSTEM || entry.moduleName.startsWith(`${RETIRED_ECOSYSTEM}/`))
}

/**
 * Uninstall the ecosystem copy the profile holds but does not run, once per profile.
 * @param ctx The started Host; without plugin management there is no profile to clean.
 * @param profileDir The profile directory, which holds the record of the pass.
 * @returns What was done. A failure is reported, not thrown. A pass the plugin manager answered is recorded and not
 * repeated, even when the removal failed: the copy stays listed, where Uninstall removes it. A pass that was cut off,
 * or that could not read the profile, runs again at the next start.
 */
export async function removeEcosystemLeftover(ctx: Context, profileDir: string): Promise<EcosystemLeftover> {
  const manager = ctx.get('pluginManager')
  if (manager === undefined) return { outcome: 'absent' }
  const done = await recorded(profileDir)
  // Without a readable record the pass may have run already, and a copy present now may be the person's.
  if (done === 'unreadable' || done?.includes(PASS) === true) return { outcome: 'settled' }
  const finish = async (leftover: EcosystemLeftover): Promise<EcosystemLeftover> => {
    await settle(profileDir, done)
    return leftover
  }
  // Almost no profile declares the package; those are settled without reading the inventory.
  if (await declares(profileDir) === false) return finish({ outcome: 'absent' })
  try {
    const bundle = (await manager.listBundles()).find(item => item.name === RETIRED_ECOSYSTEM)
    // A name the installation offers is not the profile's copy. A declared copy whose files are gone is a removal that
    // was cut off, and is finished here.
    if (bundle === undefined || !bundle.installed || bundle.availability === 'installation') return await finish({ outcome: 'absent' })
    if (bundle.enabled || await runs(manager)) return await finish({ outcome: 'kept' })
    const result = await manager.removeBundle(RETIRED_ECOSYSTEM)
    // The Host stopped while pnpm ran: nothing is recorded, so the next start finishes the removal.
    if (result.application === 'cancelled') return { outcome: 'failed', reason: 'cancelled' }
    if (result.application === 'failed') {
      return await finish({ outcome: 'failed', reason: result.error?.diagnostic ?? result.error?.code ?? 'failed' })
    }
    return await finish({ outcome: 'removed' })
  } catch (error) {
    return { outcome: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}
