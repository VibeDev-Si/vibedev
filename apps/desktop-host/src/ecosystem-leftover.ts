/**
 * VibeDev fork: uninstall the copy of the retired VibeDev Ecosystem that an earlier release left in the profile.
 *
 * VibeDev shipped the ecosystem as a plugin it owned until dsh 0.2.2-rc.2. An update of that built-in plugin installed
 * the newer release into the profile beside the shipped copy, as a dependency the profile declares but does not
 * select. Now that the application ships no ecosystem, that copy would be listed on the Plugins page as an installed
 * plugin that is switched off. It is removed the way the page's Uninstall removes it. A copy the profile runs is a
 * plugin a person installed and uses, and stays.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-plugin-manager'

/** Package name of the retired ecosystem. */
export const RETIRED_ECOSYSTEM = '@vibedev-si/dsh-ecosystem'

/**
 * What {@link removeEcosystemLeftover} found: no copy to remove, a copy in use that stays, a copy uninstalled, or an
 * uninstall that did not happen, with the plugin manager's own words.
 */
export type EcosystemLeftover =
  | { readonly outcome: 'absent' | 'kept' | 'removed' }
  | { readonly outcome: 'failed'; readonly reason: string }

/**
 * Uninstall the ecosystem copy the profile holds but does not run.
 * @param ctx The started Host; without plugin management there is no profile to clean.
 * @returns What was found. A failure is reported, not thrown: the copy stays and the next start tries again.
 */
export async function removeEcosystemLeftover(ctx: Context): Promise<EcosystemLeftover> {
  const manager = ctx.get('pluginManager')
  if (manager === undefined) return { outcome: 'absent' }
  try {
    const bundle = (await manager.listBundles()).find(item => item.name === RETIRED_ECOSYSTEM)
    // A name the installation offers, or one a profile only selects, is not a copy the profile holds.
    if (bundle === undefined || !bundle.installed || bundle.availability !== 'profile') return { outcome: 'absent' }
    if (bundle.enabled) return { outcome: 'kept' }
    const result = await manager.removeBundle(RETIRED_ECOSYSTEM)
    if (result.application !== 'failed' && result.application !== 'cancelled') return { outcome: 'removed' }
    return { outcome: 'failed', reason: result.error?.diagnostic ?? result.error?.code ?? result.application }
  } catch (error) {
    return { outcome: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}
