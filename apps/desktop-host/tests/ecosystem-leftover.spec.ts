import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { BundleInfo, ChangeResult, PluginInfo } from '@deepseek-ai/dsh-plugin-manager/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeEcosystemLeftover, RETIRED_ECOSYSTEM } from '../src/ecosystem-leftover.ts'

/** A listed bundle with the fields the cleanup reads; the rest are placeholders. */
function bundle(fields: Partial<BundleInfo> = {}): BundleInfo {
  return {
    name: RETIRED_ECOSYSTEM, version: '0.2.0', installed: true, enabled: false, availability: 'profile', official: false,
    optional: false, removable: true, rows: [{ rowId: 'vibedev-center', moduleName: RETIRED_ECOSYSTEM }],
    ...fields,
  } as BundleInfo
}

const removed: ChangeResult = { changed: true, application: 'applied', stage: 'remove', target: RETIRED_ECOSYSTEM }
const RECORD = 'vibedev-migrations.json'

describe('removeEcosystemLeftover', () => {
  let ctx: Context
  let dir: string
  let listBundles: ReturnType<typeof vi.fn<() => Promise<BundleInfo[]>>>
  let listPlugins: ReturnType<typeof vi.fn<() => Promise<PluginInfo[]>>>
  let removeBundle: ReturnType<typeof vi.fn<(name: string) => Promise<ChangeResult>>>

  /** Mount a plugin manager double, once per test, and make it list `bundles` from now on. */
  function manage(bundles: BundleInfo[]): void {
    listBundles.mockResolvedValue(bundles)
    const name: string = 'pluginManager'
    if (ctx.get(name) === undefined) ctx.provide(name, { listBundles, listPlugins, removeBundle })
  }

  /** Write the profile manifest, declaring the ecosystem unless told otherwise. */
  async function profile(declares = true): Promise<void> {
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'profile', dependencies: { 'dsh-film': '0.9.1', ...declares ? { [RETIRED_ECOSYSTEM]: '0.2.0' } : {} },
    }))
  }

  /** The one-time passes the profile records as done. */
  async function done(): Promise<string[] | undefined> {
    try { return (JSON.parse(await readFile(join(dir, RECORD), 'utf8')) as { done: string[] }).done }
    catch (_error) { return undefined }
  }

  beforeEach(async () => {
    ctx = new Context()
    dir = await mkdtemp(join(tmpdir(), 'ecosystem-leftover-'))
    await profile()
    listBundles = vi.fn<() => Promise<BundleInfo[]>>()
    listPlugins = vi.fn<() => Promise<PluginInfo[]>>().mockResolvedValue([])
    removeBundle = vi.fn<(name: string) => Promise<ChangeResult>>().mockResolvedValue(removed)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  it('uninstalls a copy the profile holds but does not run, as an update of the built-in ecosystem left it', async () => {
    manage([bundle({ name: 'dsh-film', enabled: true }), bundle()])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'removed' })
    expect(removeBundle).toHaveBeenCalledExactlyOnceWith(RETIRED_ECOSYSTEM)
    expect(await done()).toEqual(['ecosystem-leftover'])
  })

  it('runs once per profile: a copy a person installs later and switches off is theirs to keep', async () => {
    manage([bundle()])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'removed' })
    // Later the person installs the ecosystem again and leaves it off, or a recovery start deselects every plugin.
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'settled' })
    expect(removeBundle).toHaveBeenCalledTimes(1)
    expect(listBundles).toHaveBeenCalledTimes(1)
  })

  it('settles without asking the plugin manager when the profile declares no copy', async () => {
    await profile(false)
    manage([bundle()])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'absent' })
    expect(listBundles).not.toHaveBeenCalled()
    expect(await done()).toEqual(['ecosystem-leftover'])
  })

  it('keeps a copy the profile runs: that is the plugin a person installed and uses', async () => {
    manage([bundle({ enabled: true })])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'kept' })
    expect(removeBundle).not.toHaveBeenCalled()
    expect(await done()).toEqual(['ecosystem-leftover'])
  })

  it('keeps a copy that a row outside its own bundle runs, although the bundle is not selected', async () => {
    // A profile patch written by hand can mount the module under another row id; removal would pull it from under it.
    listPlugins.mockResolvedValue([{ entryId: 'include:my-center', moduleName: RETIRED_ECOSYSTEM, enabled: true, fiberPhase: 'active', patchId: 'my-center' } as never])
    manage([bundle()])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'kept' })
    expect(removeBundle).not.toHaveBeenCalled()
  })

  it('finishes a removal that was cut off: a copy that is declared but whose files are gone', async () => {
    manage([bundle({ availability: 'missing' })])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'removed' })
    expect(removeBundle).toHaveBeenCalledExactlyOnceWith(RETIRED_ECOSYSTEM)
  })

  it('leaves alone a name the installation offers or that is only offered, and settles', async () => {
    manage([bundle({ availability: 'installation' })])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'absent' })
    expect(await done()).toEqual(['ecosystem-leftover'])
    await rm(join(dir, RECORD))
    manage([bundle({ installed: false })])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'absent' })
    await rm(join(dir, RECORD))
    manage([bundle({ name: 'dsh-film', enabled: true })])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'absent' })
    expect(removeBundle).not.toHaveBeenCalled()
  })

  it('does nothing and records nothing in a Host without plugin management', async () => {
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'absent' })
    expect(await done()).toBeUndefined()
  })

  it('reports a removal the plugin manager refused, once, and never rejects', async () => {
    manage([bundle()])
    removeBundle.mockResolvedValueOnce({
      changed: false, application: 'failed', stage: 'remove', target: RETIRED_ECOSYSTEM,
      error: { code: 'operation-error', diagnostic: 'pnpm: EPERM' },
    })
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'failed', reason: 'pnpm: EPERM' })
    // The copy stays listed, where Uninstall removes it; a start does not run pnpm for it again.
    expect(await done()).toEqual(['ecosystem-leftover'])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'settled' })
  })

  it('tries again at the next start after a pass that was cut off or could not read the profile', async () => {
    manage([bundle()])
    // The Host stopped while pnpm ran.
    removeBundle.mockResolvedValueOnce({ changed: false, application: 'cancelled', stage: 'remove', target: RETIRED_ECOSYSTEM })
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'failed', reason: 'cancelled' })
    expect(await done()).toBeUndefined()
    removeBundle.mockRejectedValueOnce(new Error('plugin manager disposed'))
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'failed', reason: 'plugin manager disposed' })
    listBundles.mockRejectedValueOnce(new Error('profile unreadable'))
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'failed', reason: 'profile unreadable' })
    expect(await done()).toBeUndefined()
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'removed' })
    expect(await done()).toEqual(['ecosystem-leftover'])
  })

  it('adds its name to the record the desktop shell keeps, and skips a record it cannot read', async () => {
    await writeFile(join(dir, RECORD), JSON.stringify({ version: 1, done: ['plugin-market-empty-indexes'] }))
    manage([bundle()])
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'removed' })
    expect(await done()).toEqual(['plugin-market-empty-indexes', 'ecosystem-leftover'])
    // Without a readable record the pass may have run already, and a copy present now may be the person's.
    await writeFile(join(dir, RECORD), '{ not json')
    await expect(removeEcosystemLeftover(ctx, dir)).resolves.toEqual({ outcome: 'settled' })
    expect(removeBundle).toHaveBeenCalledTimes(1)
    expect(await readFile(join(dir, RECORD), 'utf8')).toBe('{ not json')
  })
})
