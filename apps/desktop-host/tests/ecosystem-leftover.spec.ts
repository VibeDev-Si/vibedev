import { Context } from '@deepseek-ai/cordis'
import type { BundleInfo, ChangeResult } from '@deepseek-ai/dsh-plugin-manager/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeEcosystemLeftover, RETIRED_ECOSYSTEM } from '../src/ecosystem-leftover.ts'

/** A listed bundle with the fields the cleanup reads; the rest are placeholders. */
function bundle(fields: Partial<BundleInfo>): BundleInfo {
  return {
    name: RETIRED_ECOSYSTEM, version: '0.2.0', installed: true, enabled: false, availability: 'profile', official: false,
    optional: false, removable: true, rows: [{ rowId: 'vibedev-center', moduleName: RETIRED_ECOSYSTEM }],
    ...fields,
  } as BundleInfo
}

const removed: ChangeResult = { changed: true, application: 'applied', stage: 'remove', target: RETIRED_ECOSYSTEM }

describe('removeEcosystemLeftover', () => {
  let ctx: Context
  let listBundles: ReturnType<typeof vi.fn<() => Promise<BundleInfo[]>>>
  let removeBundle: ReturnType<typeof vi.fn<(name: string) => Promise<ChangeResult>>>

  /** Mount a plugin manager double, once per test, and make it list `bundles` from now on. */
  function manage(bundles: BundleInfo[]): void {
    listBundles.mockResolvedValue(bundles)
    const name: string = 'pluginManager'
    if (ctx.get(name) === undefined) ctx.provide(name, { listBundles, removeBundle })
  }

  beforeEach(() => {
    ctx = new Context()
    listBundles = vi.fn<() => Promise<BundleInfo[]>>()
    removeBundle = vi.fn<(name: string) => Promise<ChangeResult>>().mockResolvedValue(removed)
  })

  afterEach(async () => { await ctx.fiber.dispose() })

  it('uninstalls a copy the profile holds but does not run, as an update of the built-in ecosystem left it', async () => {
    manage([bundle({ name: 'dsh-film', enabled: true }), bundle({})])
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'removed' })
    expect(removeBundle).toHaveBeenCalledExactlyOnceWith(RETIRED_ECOSYSTEM)
  })

  it('keeps a copy the profile runs: that is the plugin a person installed and uses', async () => {
    manage([bundle({ enabled: true })])
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'kept' })
    expect(removeBundle).not.toHaveBeenCalled()
  })

  it('does nothing when the profile holds no copy, or the name is only offered and not installed', async () => {
    manage([bundle({ name: 'dsh-film', enabled: true })])
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'absent' })
    manage([bundle({ installed: false })])
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'absent' })
    // A copy that comes with an installation is not the profile's to remove.
    manage([bundle({ availability: 'installation' })])
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'absent' })
    expect(removeBundle).not.toHaveBeenCalled()
  })

  it('does nothing in a Host without plugin management', async () => {
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'absent' })
    expect(listBundles).not.toHaveBeenCalled()
  })

  it('reports a removal that did not happen, and never rejects', async () => {
    manage([bundle({})])
    removeBundle.mockResolvedValueOnce({
      changed: false, application: 'failed', stage: 'remove', target: RETIRED_ECOSYSTEM,
      error: { code: 'operation-error', diagnostic: 'pnpm: EPERM' },
    })
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'failed', reason: 'pnpm: EPERM' })
    removeBundle.mockRejectedValueOnce(new Error('plugin manager disposed'))
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'failed', reason: 'plugin manager disposed' })
    listBundles.mockRejectedValueOnce(new Error('profile unreadable'))
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'failed', reason: 'profile unreadable' })
    // A cancelled removal left the copy where it was.
    removeBundle.mockResolvedValueOnce({ changed: false, application: 'cancelled', stage: 'remove', target: RETIRED_ECOSYSTEM })
    await expect(removeEcosystemLeftover(ctx)).resolves.toEqual({ outcome: 'failed', reason: 'cancelled' })
  })
})
