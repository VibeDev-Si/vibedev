/** A launcher's application-owned plugins, and the shipped rows that run them, cannot be switched off or removed. */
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

const OWNED = '@vibedev-si/dsh-vibedev'
const DEFAULTS = 'shipped-defaults'

/** A plugin package that inserts its own row, like the account plugin's bundle patch. */
function writeOwned(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: OWNED, version, type: 'module', main: './index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(dir, 'index.mjs'), 'export const name = "owned"\nexport function apply(ctx) { ctx.provide("ownedProbe", true) }\n')
  writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'owned', name: OWNED }] }]))
}

/**
 * An installation that ships the owned plugin and a defaults bundle inserting its row beside an ordinary one, both
 * selected in the profile; `owned` says whether the launcher declares the plugin application-owned, `local`
 * puts a profile copy of it beside the shipped one, `bundles` replaces the profile's selection, and `patch` is the
 * profile patch an earlier version left behind.
 */
async function fixture(options: { owned: boolean; switchable?: boolean; local?: string; bundles?: string[]; patch?: unknown[] }) {
  const home = await realpath(mkdtempSync(join(tmpdir(), 'plugin-manager-locked-')))
  let owner: Context | undefined
  onTestFinished(async () => { await owner?.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'test')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: 'installation', dependencies: { [OWNED]: '1.0.0', [DEFAULTS]: '1.0.0' } }))
  writeOwned(join(home, 'node_modules', OWNED), '1.0.0')
  const defaults = join(home, 'node_modules', DEFAULTS)
  mkdirSync(defaults, { recursive: true })
  writeFileSync(join(defaults, 'package.json'), JSON.stringify({ name: DEFAULTS, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(defaults, 'plugin.mjs'), 'export function apply(ctx) { ctx.provide("otherProbe", true) }\n')
  writeFileSync(join(defaults, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'owned', name: OWNED }, { id: 'other', name: './plugin.mjs' }] }]))
  initProfile(dir, options.bundles ?? ['core', DEFAULTS])
  if (options.patch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify(options.patch))
  const core = join(dir, 'node_modules', 'core')
  mkdirSync(core, { recursive: true })
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(core, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'manager', name: 'cordis:manager' }] }]))
  const manifest = readProfileManifest('test', dir)
  if (options.local !== undefined) {
    writeOwned(join(dir, 'node_modules', OWNED), options.local)
    manifest.dependencies = { [OWNED]: options.local }
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', startedBundles: loadProfileDirectory('test', dir, anchor).layers.map(layer => layer.packageName),
    dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: anchor, cwd: home, home,
    ...options.owned ? { installationPlugins: [OWNED] } : {}, overlays: [], telemetryDisabledEnv: undefined,
    ...options.switchable === true ? { switchableInstallationPlugins: [OWNED] } : {},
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
  const files = () => [readFileSync(join(dir, 'package.json'), 'utf8'), readFileSync(profile.patchPath, 'utf8')]
  return { manager: ctx.pluginManager, dir, files }
}

it('marks the application-owned bundle, the shipped bundle running it, and its rows application-owned', async () => {
  const { manager } = await fixture({ owned: true })
  const bundles = await manager.listBundles()
  expect(bundles.find(row => row.name === OWNED)).toMatchObject({ readOnlyReason: 'management-required', applicationOwned: true, removable: false })
  expect(bundles.find(row => row.name === DEFAULTS)).toMatchObject({ readOnlyReason: 'management-required', applicationOwned: true, removable: false })
  // Plugin management's own bundle keeps only its own reason.
  const core = bundles.find(row => row.name === 'core')
  expect(core).toMatchObject({ readOnlyReason: 'management-required' })
  expect(core?.applicationOwned).toBeUndefined()
  const plugins = await manager.listPlugins()
  // The running row keeps its patch target and, as the official SDK requires of a row with one, no read-only reason.
  const owned = plugins.find(row => row.moduleName === OWNED)
  expect(owned).toMatchObject({ patchId: 'owned', applicationOwned: true, enabled: true })
  expect(owned?.readOnlyReason).toBeUndefined()
  // The shipped bundle's other rows stay switchable.
  const other = plugins.find(row => row.patchId === 'other')
  expect(other).toMatchObject({ enabled: true })
  expect(other?.readOnlyReason).toBeUndefined()
  expect(other?.applicationOwned).toBeUndefined()
})

it('refuses to switch off or remove what runs an application-owned plugin and leaves the profile as it was', async () => {
  const { manager, files } = await fixture({ owned: true })
  const before = files()
  const owned = (await manager.listPlugins()).find(row => row.moduleName === OWNED)!
  const refused = { changed: false, application: 'failed', error: { code: 'management-required' } }
  expect(await manager.setPluginEnabled(owned.entryId, false)).toMatchObject(refused)
  expect(await manager.setBundleEnabled(OWNED, false)).toMatchObject(refused)
  expect(await manager.setBundleEnabled(DEFAULTS, false)).toMatchObject(refused)
  expect(await manager.removeBundle(OWNED)).toMatchObject({ ...refused, stage: 'remove' })
  expect(await manager.removeBundle(DEFAULTS)).toMatchObject({ ...refused, stage: 'remove' })
  // Switching on what already runs is allowed and changes nothing.
  expect(await manager.setPluginEnabled(owned.entryId, true)).toMatchObject({ changed: false, application: 'applied' })
  expect(await manager.setBundleEnabled(DEFAULTS, true)).toMatchObject({ changed: false, application: 'applied' })
  expect(files()).toEqual(before)
  expect((await manager.listPlugins()).find(row => row.moduleName === OWNED)?.enabled).toBe(true)
  // An ordinary row of the same shipped bundle still switches off.
  const other = (await manager.listPlugins()).find(row => row.patchId === 'other')!
  expect(await manager.setPluginEnabled(other.entryId, false)).toMatchObject({ changed: true, application: 'applied' })
})

it('offers removing only a profile copy, which restores the shipped version at the next start', async () => {
  const { manager, dir } = await fixture({ owned: true, local: '1.1.0' })
  expect((await manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    readOnlyReason: 'management-required', applicationOwned: true, removable: true, installed: true, version: '1.1.0',
    application: { shipped: '1.0.0', local: '1.1.0', selected: 'profile' },
  })
  expect(await manager.setBundleEnabled(OWNED, false)).toMatchObject({ application: 'failed', error: { code: 'management-required' } })
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async () => {
    rmSync(join(dir, 'node_modules', OWNED), { recursive: true, force: true })
    const manifest = readProfileManifest('test', dir)
    manifest.dependencies = {}
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: 'removed', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { pnpm.mockRestore() })
  expect(await manager.removeBundle(OWNED)).toMatchObject({ application: 'restart-required', stage: 'remove', changed: true })
  expect(pnpm).toHaveBeenCalledWith(expect.anything(), ['remove', OWNED], expect.anything())
  expect((await manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    readOnlyReason: 'management-required', applicationOwned: true, removable: false, installed: false, application: { selected: 'installation' },
  })
  expect(await manager.removeBundle(OWNED)).toMatchObject({ application: 'failed', error: { code: 'management-required' } })
})

it('still installs an exact newer release of an application-owned plugin as its update', async () => {
  const { manager, dir } = await fixture({ owned: true })
  const view = vi.spyOn(operations, 'viewProfilePackage').mockResolvedValue({
    exitCode: 0, stdout: JSON.stringify({ name: OWNED, version: '1.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }), stderr: '', timedOut: false,
  })
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async () => {
    writeOwned(join(dir, 'node_modules', OWNED), '1.1.0')
    const manifest = readProfileManifest('test', dir)
    manifest.dependencies = { ...manifest.dependencies, [OWNED]: '1.1.0' }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: 'installed', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { view.mockRestore(); pnpm.mockRestore() })
  expect(await manager.inspect(`${OWNED}@1.1.0`)).toMatchObject({ status: 'accepted', name: OWNED, version: '1.1.0' })
  expect(await manager.installBundle(`${OWNED}@1.1.0`, { saveExact: true })).toMatchObject({
    application: 'restart-required', bundle: OWNED, version: '1.1.0', changed: true,
  })
  expect((await manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    readOnlyReason: 'management-required', applicationOwned: true, removable: true, application: { local: '1.1.0', selected: 'profile' },
  })
})

it('switches back on an application-owned row an earlier profile left off, and never off again', async () => {
  const { manager, files } = await fixture({ owned: true, patch: [{ id: 'owned', disabled: true }] })
  const off = (await manager.listPlugins()).find(row => row.moduleName === OWNED)!
  // Reported as it is: off, locked, and still addressable, so without a read-only reason.
  expect(off).toMatchObject({ enabled: false, applicationOwned: true, patchId: 'owned' })
  expect(off.readOnlyReason).toBeUndefined()
  const before = files()
  const refused = { changed: false, application: 'failed', error: { code: 'management-required' } }
  expect(await manager.setPluginEnabled(off.entryId, false)).toMatchObject(refused)
  expect(files()).toEqual(before)
  expect(await manager.setPluginEnabled(off.entryId, true)).toMatchObject({ changed: true, application: 'applied' })
  const on = (await manager.listPlugins()).find(row => row.moduleName === OWNED)!
  expect(on).toMatchObject({ enabled: true, applicationOwned: true, patchId: 'owned' })
  expect(on.readOnlyReason).toBeUndefined()
  expect(await manager.setPluginEnabled(off.entryId, false)).toMatchObject(refused)
})

it('reports an application-owned row the profile patch cannot address and refuses to switch it either way', async () => {
  // A profile patch that inserts the same id again leaves no single row to edit.
  const { manager } = await fixture({ owned: true, patch: [{ insert: [{ id: 'owned', name: OWNED, disabled: true }] }] })
  const off = (await manager.listPlugins()).find(row => row.moduleName === OWNED)!
  expect(off).toMatchObject({ enabled: false, readOnlyReason: 'management-required', applicationOwned: true })
  expect(off.patchId).toBeUndefined()
  expect(await manager.setPluginEnabled(off.entryId, false)).toMatchObject({ changed: false, application: 'failed', error: { code: 'management-required' } })
  expect(await manager.setPluginEnabled(off.entryId, true)).toMatchObject({ changed: false, application: 'failed', error: { code: 'unaddressable' } })
})

it('selects again a shipped bundle running an application-owned plugin that an earlier profile deselected', async () => {
  const { manager } = await fixture({ owned: true, bundles: ['core'] })
  expect((await manager.listBundles()).find(row => row.name === DEFAULTS)).toMatchObject({
    enabled: false, readOnlyReason: 'management-required', applicationOwned: true, removable: false,
  })
  expect((await manager.listPlugins()).some(row => row.moduleName === OWNED)).toBe(false)
  expect(await manager.setBundleEnabled(DEFAULTS, false)).toMatchObject({ changed: false, application: 'failed', error: { code: 'management-required' } })
  expect(await manager.setBundleEnabled(DEFAULTS, true)).toMatchObject({ changed: true, application: 'applied' })
  expect((await manager.listBundles()).find(row => row.name === DEFAULTS)?.enabled).toBe(true)
  expect((await manager.listPlugins()).find(row => row.moduleName === OWNED)).toMatchObject({ enabled: true, applicationOwned: true })
})

it('locks no bundle whose patch it cannot read and keeps the read diagnostic', async () => {
  const { manager, dir } = await fixture({ owned: true })
  const broken = join(dir, 'node_modules', 'broken')
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, 'package.json'), JSON.stringify({ name: 'broken', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(broken, 'cordis.patch.yml'), '- insert: [unclosed\n')
  const manifest = readProfileManifest('test', dir)
  manifest.dependencies = { ...manifest.dependencies, broken: '1.0.0' }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const bundle = (await manager.listBundles()).find(row => row.name === 'broken')
  expect(bundle).toMatchObject({ removable: true, error: { code: 'operation-error' } })
  expect(bundle?.readOnlyReason).toBeUndefined()
  expect(bundle?.applicationOwned).toBeUndefined()
})

it('lets a person switch off and on again an application-owned plugin the launcher declares switchable', async () => {
  // VibeDev fork: as the Desktop Host declares VibeDev Messages; the bundles stay built in and cannot be removed.
  const { manager, dir } = await fixture({ owned: true, switchable: true })
  const bundles = await manager.listBundles()
  expect(bundles.find(row => row.name === OWNED)).toMatchObject({ readOnlyReason: 'management-required', applicationOwned: true, removable: false })
  expect(bundles.find(row => row.name === DEFAULTS)).toMatchObject({ readOnlyReason: 'management-required', applicationOwned: true })
  const owned = (await manager.listPlugins()).find(row => row.moduleName === OWNED)!
  expect(owned).toMatchObject({ patchId: 'owned', enabled: true })
  expect(owned.readOnlyReason).toBeUndefined()
  expect(owned.applicationOwned).toBeUndefined()
  expect(await manager.setPluginEnabled(owned.entryId, false)).toMatchObject({ changed: true, application: 'applied' })
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toContain('disabled: true')
  const off = (await manager.listPlugins()).find(row => row.moduleName === OWNED)!
  expect(off.enabled).toBe(false)
  expect(await manager.setPluginEnabled(off.entryId, true)).toMatchObject({ changed: true, application: 'applied' })
  expect((await manager.listPlugins()).find(row => row.moduleName === OWNED)?.enabled).toBe(true)
  expect(await manager.setBundleEnabled(DEFAULTS, false)).toMatchObject({ application: 'failed', error: { code: 'management-required' } })
})

it('locks nothing when the launcher declares no application-owned plugin', async () => {
  const { manager } = await fixture({ owned: false })
  const bundles = await manager.listBundles()
  expect(bundles.find(row => row.name === DEFAULTS)?.readOnlyReason).toBeUndefined()
  expect(bundles.find(row => row.name === DEFAULTS)?.applicationOwned).toBeUndefined()
  // VibeDev fork: the shipped plugin's own bundle only repeats the row the defaults run, so it reads as switched on and
  // built in (see provided-optional-bundle.spec.ts); its row below stays switchable.
  expect(bundles.find(row => row.name === OWNED)).toMatchObject({ enabled: true, readOnlyReason: 'management-required', applicationOwned: true })
  const owned = (await manager.listPlugins()).find(row => row.moduleName === OWNED)!
  expect(owned.readOnlyReason).toBeUndefined()
  expect(owned.applicationOwned).toBeUndefined()
  expect(await manager.setPluginEnabled(owned.entryId, false)).toMatchObject({ changed: true, application: 'applied' })
  expect(await manager.setBundleEnabled(DEFAULTS, false)).toMatchObject({ changed: true, application: 'applied' })
})
