/** Updating an application-owned package in the profile, and returning to the shipped copy. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import Hmr from '@deepseek-ai/dsh-hmr'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import PluginManager, { type PluginInstallRequestId } from '../src/index.ts'
import * as operations from '../src/operations.ts'
import * as githubConnection from '../src/github-connection.ts'

const OWNED = '@vibedev-si/dsh-ecosystem'

function writePackage(dir: string, version: string, peers?: Record<string, string>): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: OWNED, version, dsh: { bundle: { patch: './cordis.patch.yml' } }, ...peers === undefined ? {} : { peerDependencies: peers },
  }))
  writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify([{ insert: [] }]))
}

/** A profile whose installation ships the owned package at 0.1.12; `local` puts the profile's own copy beside it. */
async function fixture(local?: { version: string; selected?: boolean; peers?: Record<string, string> }) {
  const home = await realpath(mkdtempSync(join(tmpdir(), 'plugin-manager-owned-')))
  let owner: Context | undefined
  onTestFinished(async () => { await owner?.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'test')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: 'installation', dependencies: { [OWNED]: '0.1.12' } }))
  writePackage(join(home, 'node_modules', OWNED), '0.1.12')
  initProfile(dir, ['core'])
  const core = join(dir, 'node_modules', 'core')
  mkdirSync(core, { recursive: true })
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(core, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'manager', name: 'cordis:manager' }] }]))
  const manifest = readProfileManifest('test', dir)
  if (local !== undefined) {
    writePackage(join(dir, 'node_modules', OWNED), local.version, local.peers)
    manifest.dependencies = { [OWNED]: local.version }
    if (local.selected === true) manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: ['core', OWNED] } }
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', startedBundles: loadProfileDirectory('test', dir, anchor).layers.map(layer => layer.packageName),
    dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: anchor, cwd: home, home,
    installationPlugins: [OWNED], overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (ctx) => {
    owner = ctx
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    ctx.provide('profileContext', profile)
    ctx.loader.builtins.manager = PluginManager
  })
  const registry = vi.spyOn(operations, 'readProfileRegistry').mockResolvedValue('https://registry.npmjs.org/')
  const connection = vi.spyOn(githubConnection, 'checkGithubConnection').mockResolvedValue(undefined)
  onTestFinished(() => { registry.mockRestore(); connection.mockRestore() })
  return { manager: ctx.pluginManager, dir, ctx }
}

it('reports the shipped copy as the floor and a newer compatible profile copy as the one selected', async () => {
  const shipped = await fixture()
  expect((await shipped.manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    availability: 'installation', installed: false, removable: false, version: '0.1.12',
    application: { shipped: '0.1.12', selected: 'installation' },
  })
  const updated = await fixture({ version: '0.1.13' })
  expect((await updated.manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    installed: true, removable: true, version: '0.1.13', application: { shipped: '0.1.12', local: '0.1.13', selected: 'profile' },
    // Still built in: only its profile copy is removable.
    readOnlyReason: 'management-required', applicationOwned: true,
  })
  const leftover = await fixture({ version: '0.1.8' })
  expect((await leftover.manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    installed: true, removable: true, version: '0.1.12',
    application: { shipped: '0.1.12', local: '0.1.8', selected: 'installation', reason: 'not-newer' },
  })
})

it('shows the document of the copy the profile runs, not the shipped copy\'s', async () => {
  const readme = (dir: string, markdown: string): void => { writeFileSync(join(dir, 'README.md'), markdown) }
  const shippedDir = (profileDir: string): string => join(profileDir, '..', '..', 'node_modules', OWNED)
  // A selected profile update reads like the version the page reports, not like the installer's copy.
  const updated = await fixture({ version: '0.1.13' })
  readme(shippedDir(updated.dir), '# Shipped 0.1.12\n')
  readme(join(updated.dir, 'node_modules', OWNED), '# Updated 0.1.13\n')
  expect(await updated.manager.readBundleDetail(OWNED, 'en')).toEqual({ status: 'found', origin: 'readme', path: 'README.md', markdown: '# Updated 0.1.13\n' })
  // A copy the profile does not run (not newer than the shipped one) leaves the shipped document in place.
  const leftover = await fixture({ version: '0.1.8' })
  readme(shippedDir(leftover.dir), '# Shipped 0.1.12\n')
  readme(join(leftover.dir, 'node_modules', OWNED), '# Leftover 0.1.8\n')
  expect(await leftover.manager.readBundleDetail(OWNED, 'en')).toMatchObject({ markdown: '# Shipped 0.1.12\n' })
  const shipped = await fixture()
  readme(shippedDir(shipped.dir), '# Shipped 0.1.12\n')
  expect(await shipped.manager.readBundleDetail(OWNED, 'en')).toMatchObject({ markdown: '# Shipped 0.1.12\n' })
})

it('inspects only an exact version above the shipped one as an update of an application-owned package', async () => {
  const { manager, dir } = await fixture()
  const view = vi.spyOn(operations, 'viewProfilePackage').mockResolvedValue({
    exitCode: 0, stdout: JSON.stringify({ name: OWNED, version: '0.1.13', dsh: { bundle: { patch: './cordis.patch.yml' } } }), stderr: '', timedOut: false,
  })
  onTestFinished(() => { view.mockRestore() })
  for (const spec of [OWNED, `${OWNED}@0.1.12`, `${OWNED}@0.1.8`, `${OWNED}@^0.1.13`, `${OWNED}@latest`]) {
    expect(await manager.inspect(spec)).toMatchObject({ status: 'refused', problem: 'already-installed' })
  }
  expect(view).not.toHaveBeenCalled()
  expect(await manager.inspect(`${OWNED}@0.1.13`)).toMatchObject({ status: 'accepted', name: OWNED, version: '0.1.13', bundle: true })
  expect(view).toHaveBeenCalledWith(dir, `${OWNED}@0.1.13`, expect.anything())
})

it('installs the update into the profile without selecting it and asks for a restart', async () => {
  const { manager, dir } = await fixture()
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async () => {
    writePackage(join(dir, 'node_modules', OWNED), '0.1.13')
    const manifest = readProfileManifest('test', dir)
    manifest.dependencies = { ...manifest.dependencies, [OWNED]: '0.1.13' }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: 'installed', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { pnpm.mockRestore() })
  expect(await manager.installBundle(`${OWNED}@0.1.13`, { saveExact: true })).toMatchObject({
    application: 'restart-required', bundle: OWNED, version: '0.1.13', changed: true,
  })
  expect(readProfileManifest('test', dir).dsh?.profile?.bundles).not.toContain(OWNED)
  expect((await manager.listBundles()).find(row => row.name === OWNED)?.application).toMatchObject({ local: '0.1.13', selected: 'profile' })
})

it('with HMR, installs a further update over an earlier profile copy instead of refusing it as already installed', async () => {
  // The application keeps running its own copy until the next start, so removing the profile copy first is not needed.
  const { manager, dir, ctx } = await fixture({ version: '0.1.13' })
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await ctx.hmr.runExclusive(async () => {})
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async () => {
    writePackage(join(dir, 'node_modules', OWNED), '0.1.14')
    const manifest = readProfileManifest('test', dir)
    manifest.dependencies = { ...manifest.dependencies, [OWNED]: '0.1.14' }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: 'installed', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { pnpm.mockRestore() })
  expect(await manager.installBundle(`${OWNED}@0.1.14`, { saveExact: true })).toMatchObject({
    application: 'restart-required', bundle: OWNED, version: '0.1.14', changed: true,
  })
  expect(pnpm).toHaveBeenCalledOnce()
  // Anything other than an exact newer release of an application-owned package keeps the HMR refusal.
  for (const spec of [OWNED, `${OWNED}@0.1.12`, `${OWNED}@^0.1.15`]) {
    expect(await manager.installBundle(spec)).toMatchObject({ application: 'failed', changed: false, error: { code: 'already-installed' } })
  }
  expect(pnpm).toHaveBeenCalledOnce()
})

it('refuses an update that the running dsh rejects and puts the profile back', async () => {
  const { manager, dir } = await fixture()
  const before = readProfileManifest('test', dir)
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async () => {
    writePackage(join(dir, 'node_modules', OWNED), '0.1.13', { '@deepseek-ai/dsh': '>=999.0.0' })
    const manifest = readProfileManifest('test', dir)
    manifest.dependencies = { ...manifest.dependencies, [OWNED]: '0.1.13' }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: 'installed', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { pnpm.mockRestore() })
  expect(await manager.installBundle(`${OWNED}@0.1.13`)).toMatchObject({ application: 'failed', error: { code: 'incompatible-version' } })
  expect(readProfileManifest('test', dir).dependencies).toEqual(before.dependencies)
})

const BUNDLE = { bundle: { patch: './cordis.patch.yml' } }

/** A `pnpm view` stand-in for the owned package: 0.1.8 to 0.1.15 published, 0.1.15 refusing the running dsh. */
function ownedRegistry() {
  const view = vi.spyOn(operations, 'viewProfilePackage').mockImplementation(async (_dir, spec, options) => {
    const version = spec.slice(OWNED.length + 1)
    const answer = options.fields.includes('versions')
      ? { versions: ['0.1.8', '0.1.12', '0.1.13', '0.1.14', '0.1.15'], 'dist-tags': { latest: '0.1.15' } }
      : { name: OWNED, version, dsh: BUNDLE, ...version === '0.1.15' ? { peerDependencies: { '@deepseek-ai/dsh': '>=999.0.0' } } : {} }
    return { exitCode: 0, stdout: JSON.stringify(answer), stderr: '', timedOut: false }
  })
  onTestFinished(() => { view.mockRestore() })
  return view
}

/**
 * A pnpm stand-in whose `add` writes the named version of the owned package into the profile. A failing one has
 * already saved the dependency when it fails, as pnpm rewrites the manifest before it installs.
 */
function ownedPnpm(dir: string, fails = false) {
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_context, args) => {
    const version = String(args[1]).slice(OWNED.length + 1)
    const manifest = readProfileManifest('test', dir)
    manifest.dependencies = { ...manifest.dependencies, [OWNED]: version }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    if (fails) return { exitCode: 1, output: 'ERR_PNPM_FETCH_404  Not Found - 404', truncated: false, logPath: join(dir, 'pnpm.log'), kind: 'not-found' as const }
    writePackage(join(dir, 'node_modules', OWNED), version)
    return { exitCode: 0, output: 'installed', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { pnpm.mockRestore() })
  return pnpm
}

it('offers an application-owned package for updates, from the copy the next start selects', async () => {
  ownedRegistry()
  // Only the shipped copy: every published version above it is newer.
  const shipped = await fixture()
  expect((await shipped.manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({ update: 'registry' })
  expect(await shipped.manager.listVersions(OWNED)).toMatchObject({
    status: 'listed', installed: '0.1.12',
    versions: [{ version: '0.1.15', incompatible: { name: OWNED, version: '0.1.15' } }, { version: '0.1.14', bundle: true }, { version: '0.1.13', bundle: true }],
  })
  // A selected profile update: the list starts above the update, not above the shipped copy.
  const updated = await fixture({ version: '0.1.13' })
  expect(await updated.manager.listVersions(OWNED)).toMatchObject({
    status: 'listed', installed: '0.1.13', versions: [{ version: '0.1.15' }, { version: '0.1.14' }],
  })
  // A profile copy the application does not run leaves the shipped version as the one installed.
  const leftover = await fixture({ version: '0.1.8' })
  expect((await leftover.manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({ update: 'registry' })
  expect(await leftover.manager.listVersions(OWNED)).toMatchObject({
    status: 'listed', installed: '0.1.12', versions: [{ version: '0.1.15' }, { version: '0.1.14' }, { version: '0.1.13' }],
  })
  // A copy saved from a local archive is still the application's package: its updates come from the registry by name.
  const archived = await fixture({ version: '0.1.13' })
  const manifest = readProfileManifest('test', archived.dir)
  manifest.dependencies = { [OWNED]: `file:${join(archived.dir, 'owned-0.1.13.tgz')}` }
  writeFileSync(join(archived.dir, 'package.json'), JSON.stringify(manifest))
  expect((await archived.manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({ update: 'registry' })
  expect(await archived.manager.listVersions(OWNED)).toMatchObject({ status: 'listed', installed: '0.1.13', versions: [{ version: '0.1.15' }, { version: '0.1.14' }] })
})

it('does not offer an application-owned package whose selected copy declares no semver version', async () => {
  const view = ownedRegistry()
  const { manager, dir } = await fixture()
  writeFileSync(join(dir, '..', '..', 'node_modules', OWNED, 'package.json'), JSON.stringify({ name: OWNED, version: 'nightly', dsh: BUNDLE }))
  expect((await manager.listBundles()).find(row => row.name === OWNED)).not.toHaveProperty('update')
  expect(await manager.listVersions(OWNED)).toEqual({ status: 'refused', problem: 'not-updatable', reason: `${OWNED} declares no semver version`, attempts: [] })
  expect(view).not.toHaveBeenCalled()
})

/** Run the profile with HMR, as the desktop application does: an ordinary update then removes the installed version first. */
async function withHmr(ctx: Context): Promise<void> {
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await ctx.hmr.runExclusive(async () => {})
}

it('updates an application-owned package by installing its profile copy, removing nothing', async () => {
  const { manager, dir, ctx } = await fixture()
  await withHmr(ctx)
  ownedRegistry()
  const pnpm = ownedPnpm(dir)
  const steps: string[] = []
  ctx.on('plugin-manager/update-state', ({ step }) => { steps.push(step) })
  const requestId = 'c2b8f1a4-6f0e-4b52-9a51-0a8e5f0b7d12' as PluginInstallRequestId
  const updated = await manager.updateBundle(OWNED, '0.1.13', { requestId })
  expect(updated).toMatchObject({
    from: '0.1.12', to: '0.1.13', step: 'install', result: { application: 'restart-required', bundle: OWNED, version: '0.1.13', changed: true },
  })
  expect(updated.restore).toBeUndefined()
  expect(steps).toEqual(['checking', 'installing'])
  expect(pnpm.mock.calls.map(call => call[1])).toEqual([['add', `${OWNED}@0.1.13`, '--save-exact']])
  // The run is undone unless it installs exactly this package at this version.
  expect(pnpm.mock.calls[0]?.[2]).toMatchObject({ expected: { name: OWNED, version: '0.1.13' } })
  // The profile holds the copy without selecting it: the application's own layers run the package.
  expect(readProfileManifest('test', dir).dsh?.profile?.bundles).not.toContain(OWNED)
  expect((await manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    version: '0.1.13', application: { shipped: '0.1.12', local: '0.1.13', selected: 'profile' },
  })
  // A further update goes over the earlier profile copy the same way.
  pnpm.mockClear()
  expect(await manager.updateBundle(OWNED, '0.1.14')).toMatchObject({ from: '0.1.13', to: '0.1.14', step: 'install', result: { application: 'restart-required' } })
  expect(pnpm.mock.calls.map(call => call[1])).toEqual([['add', `${OWNED}@0.1.14`, '--save-exact']])
})

it('leaves the profile as it was when an application-owned update is refused or fails', async () => {
  const { manager, dir, ctx } = await fixture({ version: '0.1.13' })
  await withHmr(ctx)
  ownedRegistry()
  const pnpm = ownedPnpm(dir, true)
  const before = readProfileManifest('test', dir).dependencies
  // Not newer than the selected copy, and a version the running dsh rejects: nothing is asked of pnpm.
  expect(await manager.updateBundle(OWNED, '0.1.13')).toMatchObject({ step: 'check', result: { application: 'failed', changed: false, error: { code: 'invalid-spec' } } })
  expect(await manager.updateBundle(OWNED, '0.1.15')).toMatchObject({ step: 'check', result: { application: 'failed', error: { code: 'incompatible-version' } } })
  expect(pnpm).not.toHaveBeenCalled()
  // A failed installation reinstalls nothing, because nothing was removed, and the dependency pnpm had already saved
  // goes back: the earlier copy is still the one declared and selected.
  const failed = await manager.updateBundle(OWNED, '0.1.14')
  expect(failed).toMatchObject({ from: '0.1.13', to: '0.1.14', step: 'install', result: { application: 'failed', changed: false } })
  expect(failed.restore).toBeUndefined()
  expect(pnpm.mock.calls.map(call => call[1][0])).not.toContain('remove')
  expect(readProfileManifest('test', dir).dependencies).toEqual(before)
  expect((await manager.listBundles()).find(row => row.name === OWNED)?.application).toMatchObject({ local: '0.1.13', selected: 'profile' })
})

it('returns to the shipped copy by removing only the profile copy', async () => {
  const { manager, dir } = await fixture({ version: '0.1.13', selected: true })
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
  expect(readProfileManifest('test', dir).dsh?.profile?.bundles).toEqual(['core'])
  expect((await manager.listBundles()).find(row => row.name === OWNED)).toMatchObject({
    installed: false, removable: false, version: '0.1.12', readOnlyReason: 'management-required', applicationOwned: true,
    application: { selected: 'installation' },
  })
  // With nothing of its own left, there is nothing to remove: the shipped package itself stays.
  expect(await manager.removeBundle(OWNED)).toMatchObject({ application: 'failed', error: { code: 'management-required' } })
})
