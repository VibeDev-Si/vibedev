/** VibeDev fork: an official optional bundle whose rows the application already runs reads as switched on and built in. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import Hmr from '@deepseek-ai/dsh-hmr'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import PluginManager from '../src/index.ts'
import * as operations from '../src/operations.ts'
import * as githubConnection from '../src/github-connection.ts'

/** An official optional bundle name, as listed by `OPTIONAL_BUNDLES`. */
const MARKET = '@deepseek-ai/dsh-experimental-plugin-market-bundle'
const DEFAULTS = 'shipped-defaults'
/** Plugin packages both bundles name by package, as `@vibedev/dsh-web-defaults` and the official bundle do. */
const SERVICE = 'market-service'
const PAGE = 'market-page'

/** Write a bundle package whose patch inserts `rows`. */
function writeBundle(dir: string, name: string, rows: readonly Record<string, unknown>[]): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify([{ insert: rows }]))
}

/** Write an installed plugin package with an empty `apply`. */
function writePlugin(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: './index.mjs' }))
  writeFileSync(join(dir, 'index.mjs'), 'export function apply() {}\n')
}

/**
 * An installation shipping the optional market bundle and a defaults bundle that already inserts the market's rows with
 * its own configuration; `marketRows` replaces the market bundle's rows and `selected` the profile's bundles.
 */
async function fixture(options: { marketRows?: Record<string, unknown>[]; selected?: string[] } = {}) {
  const home = await realpath(mkdtempSync(join(tmpdir(), 'plugin-manager-provided-')))
  let owner: Context | undefined
  onTestFinished(async () => { await owner?.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'test')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: 'installation', dependencies: {
    [DEFAULTS]: '1.0.0', [MARKET]: '1.0.0', [SERVICE]: '1.0.0', [PAGE]: '1.0.0',
  } }))
  writePlugin(join(home, 'node_modules', SERVICE), SERVICE)
  writePlugin(join(home, 'node_modules', PAGE), PAGE)
  writeBundle(join(home, 'node_modules', DEFAULTS), DEFAULTS, [
    { id: 'market', name: SERVICE, config: { indexes: ['https://index.example/index.json'] } },
    { id: 'market-ui', name: PAGE },
  ])
  writeBundle(join(home, 'node_modules', MARKET), MARKET, options.marketRows ?? [
    { id: 'market', name: SERVICE },
    { id: 'market-ui', name: PAGE },
  ])
  initProfile(dir, options.selected ?? ['core', DEFAULTS])
  const core = join(dir, 'node_modules', 'core')
  mkdirSync(core, { recursive: true })
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(core, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'manager', name: 'cordis:manager' }] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', startedBundles: loadProfileDirectory('test', dir, anchor).layers.map(layer => layer.packageName),
    dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: anchor, cwd: home, home,
    overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (ctx) => {
    owner = ctx
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    ctx.provide('profileContext', profile)
    ctx.loader.builtins.manager = PluginManager
  })
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await ctx.hmr.runExclusive(async () => {})
  const registry = vi.spyOn(operations, 'readProfileRegistry').mockResolvedValue('https://registry.npmjs.org/')
  const connection = vi.spyOn(githubConnection, 'checkGithubConnection').mockResolvedValue(undefined)
  onTestFinished(() => { registry.mockRestore(); connection.mockRestore() })
  const files = () => [readFileSync(join(dir, 'package.json'), 'utf8')]
  return { manager: ctx.pluginManager, dir, files }
}

it('shows an optional bundle whose rows the selected bundles already run as switched on and built in', async () => {
  const { manager, dir } = await fixture()
  expect((await manager.listBundles()).find(row => row.name === MARKET)).toMatchObject({
    optional: true, enabled: true, readOnlyReason: 'management-required', applicationOwned: true, removable: false,
  })
  // Only the display changes: the profile still does not select the bundle.
  expect(readProfileManifest('test', dir).dsh?.profile?.bundles).toEqual(['core', DEFAULTS])
})

it('refuses to switch such a bundle off and leaves the profile as it was', async () => {
  const { manager, files } = await fixture()
  const before = files()
  expect(await manager.setBundleEnabled(MARKET, false)).toMatchObject({
    changed: false, application: 'failed', error: { code: 'management-required' },
  })
  expect(files()).toEqual(before)
})

it('keeps the same reading when the profile also selects the bundle after the one that runs its rows', async () => {
  const { manager } = await fixture({ selected: ['core', DEFAULTS, MARKET] })
  expect((await manager.listBundles()).find(row => row.name === MARKET)).toMatchObject({
    enabled: true, readOnlyReason: 'management-required', applicationOwned: true, removable: false,
  })
  expect(await manager.setBundleEnabled(MARKET, false)).toMatchObject({ application: 'failed', error: { code: 'management-required' } })
})

it('leaves an optional bundle switchable when a row it inserts sets a value the running rows do not hold', async () => {
  const { manager } = await fixture({ marketRows: [
    { id: 'market', name: SERVICE, config: { indexes: [] } },
    { id: 'market-ui', name: PAGE },
  ] })
  const market = (await manager.listBundles()).find(row => row.name === MARKET)
  expect(market).toMatchObject({ optional: true, enabled: false })
  expect(market?.readOnlyReason).toBeUndefined()
  expect(market?.applicationOwned).toBeUndefined()
})
