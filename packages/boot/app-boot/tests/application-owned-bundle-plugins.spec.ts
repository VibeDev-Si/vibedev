/**
 * VibeDev fork: the row a bundle inserts for an application-owned plugin (a launcher's `installationPlugins`) runs the
 * copy `applicationCopyOf` selects, the shipped one or a strictly newer compatible profile copy, even though the bundle
 * declares the plugin as its own dependency, which binds the row to the bundle's copy for every other package.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ModuleLoader } from '@deepseek-ai/cordis-plugin-loader'
import { afterEach, describe, expect, it } from 'vitest'
import { installRuntimeInterception, type RuntimeInterception } from '../src/profile-resolution/resolver.ts'
import { createRuntimeResolution, loadProfileDirectory, type ProfileLayer, type RuntimeResolution } from '../src/profile.ts'

const PLUGIN = '@vibedev-si/dsh-vibedev'
const DEFAULTS = '@vibedev/dsh-defaults'
const roots: string[] = []
const registrations: RuntimeInterception[] = []

afterEach(() => {
  for (const registration of registrations.splice(0).reverse()) registration.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function file(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

/** Write a dual-format package whose exports carry `marker`, versioned `<marker>.0.0`, and return its directory. */
function pkg(dir: string, name: string, marker: number, manifest: Record<string, unknown> = {}): string {
  file(join(dir, 'package.json'), JSON.stringify({
    name, version: `${String(marker)}.0.0`, type: 'module',
    exports: { '.': { import: './index.js', require: './index.cjs' } },
    ...manifest,
  }))
  file(join(dir, 'index.js'), `export const marker = ${String(marker)}\n`)
  file(join(dir, 'index.cjs'), `module.exports = { marker: ${String(marker)} }\n`)
  return dir
}

/** Resolve an ESM request the way the Loader resolves a plugin row. */
function resolveFrom(specifier: string, parentURL: string): string {
  const loader = ModuleLoader.fromInternal()
  if (loader === undefined) throw new Error('the test needs the Node module loader')
  return loader.version === 'v2'
    ? loader.resolveSync(parentURL, { specifier, attributes: {} }).url
    : loader.resolveSync(specifier, parentURL, {}).url
}

/**
 * A Desktop-shaped installation: the dsh anchor depends on the defaults bundle and pins the account plugin, shipped at
 * 1.0.0; the defaults bundle depends on that plugin and on `storage` and inserts a row of each, as
 * `@vibedev/dsh-defaults` does. Beside it a profile that selects the defaults bundle. `root` stands for the Harness
 * home; the installation lies outside the profiles tree.
 */
function desktop() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-owned-bundle-plugins-')))
  roots.push(root)
  const installDir = join(root, 'runtime')
  pkg(installDir, '@deepseek-ai/dsh', 0, { dependencies: { [DEFAULTS]: '*', [PLUGIN]: '1.0.0' } })
  const installAnchor = join(installDir, 'package.json')
  const defaultsDir = pkg(join(installDir, 'node_modules', DEFAULTS), DEFAULTS, 1, {
    dependencies: { [PLUGIN]: '1.0.0', storage: '*' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  file(join(defaultsDir, 'cordis.patch.yml'), `- insert:\n    - id: dsh-vibedev\n      name: '${PLUGIN}'\n    - id: storage\n      name: storage\n`)
  const shipped = pkg(join(installDir, 'node_modules', PLUGIN), PLUGIN, 1)
  const installedStorage = pkg(join(installDir, 'node_modules', 'storage'), 'storage', 1)
  const profileDir = join(root, 'profiles', 'desktop')
  const writeProfile = (dependencies: Record<string, string>): void => {
    file(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop', private: true, dependencies, dsh: { profile: { bundles: [DEFAULTS] } },
    }))
  }
  writeProfile({})
  /**
   * The Desktop Host's resolution (`installationPlugins` declared), or a plain launcher's without it, over the bundles
   * the profile selects or the given layers.
   */
  const compute = async (options: { owned?: boolean; layers?: ProfileLayer[] } = {}) => {
    const profile = loadProfileDirectory('dsh', profileDir, installAnchor)
    return await createRuntimeResolution({
      installAnchor, home: root, profile: options.layers === undefined ? profile : { ...profile, layers: options.layers },
      ...options.owned === false ? {} : { installationPlugins: [PLUGIN] },
    })
  }
  /** Install a copy of the plugin into the profile, declared as its own dependency, as the Plugins page's update does. */
  const profileCopy = (marker: number, manifest: Record<string, unknown> = {}): string => {
    writeProfile({ [PLUGIN]: `${String(marker)}.0.0` })
    return pkg(join(profileDir, 'node_modules', PLUGIN), PLUGIN, marker, manifest)
  }
  return {
    installAnchor, defaultsDir, shipped, installedStorage, profileDir, compute, profileCopy,
    /** The URL the root config tree requests its rows from. */
    tree: pathToFileURL(profileDir).href + '/',
  }
}

function install(resolution: RuntimeResolution): RuntimeInterception {
  const registration = installRuntimeInterception(resolution)
  registrations.push(registration)
  return registration
}

/** The package directory and the module file a row of the config tree loads under the installed resolution. */
function row(registration: RuntimeInterception, tree: string, name: string): { packageDir: string | undefined; module: string } {
  return { packageDir: registration.packageDir(name, tree), module: fileURLToPath(resolveFrom(name, tree)) }
}

describe('the row a bundle inserts for an application-owned plugin (VibeDev fork)', { concurrent: false }, () => {
  it('leaves the built-in plugin unbound while the bundle\'s other rows stay bound to it', async () => {
    const d = desktop()
    const owned = await d.compute()
    expect(owned.bundlePlugins).toEqual([{ name: 'storage', bundleDir: d.defaultsDir }])
    expect(owned.bundlePluginWarnings).toEqual([])
    // A launcher that declares no installationPlugins binds both, as upstream does.
    expect((await d.compute({ owned: false })).bundlePlugins.map(plugin => plugin.name)).toEqual([PLUGIN, 'storage'])
  })

  it('runs a newer compatible profile copy for the row, where a launcher without ownership runs the bundle\'s copy', async () => {
    const d = desktop()
    const local = d.profileCopy(2, { peerDependencies: { '@deepseek-ai/dsh': '*' } })
    const resolution = await d.compute()
    expect(resolution.entries.find(entry => entry.name === PLUGIN)?.applicationOwned).toBeUndefined()
    const registration = install(resolution)
    expect(row(registration, d.tree, PLUGIN)).toEqual({ packageDir: local, module: join(local, 'index.js') })
    await expect(ModuleLoader.fromInternal()?.import(PLUGIN, d.tree, {})).resolves.toMatchObject({ marker: 2 })
    // The bundle's other row keeps upstream's binding.
    expect(row(registration, d.tree, 'storage')).toEqual({ packageDir: d.installedStorage, module: join(d.installedStorage, 'index.js') })
    // Without installationPlugins the bundle's dependency decides, so the profile copy no longer replaces the row.
    registration.replace(await d.compute({ owned: false }))
    expect(row(registration, d.tree, PLUGIN)).toEqual({ packageDir: d.shipped, module: join(d.shipped, 'index.js') })
  })

  it('runs the shipped copy for the row when the profile holds none', async () => {
    const d = desktop()
    const resolution = await d.compute()
    expect(resolution.entries.find(entry => entry.name === PLUGIN)?.applicationOwned).toBe(true)
    const registration = install(resolution)
    expect(row(registration, d.tree, PLUGIN)).toEqual({ packageDir: d.shipped, module: join(d.shipped, 'index.js') })
    await expect(ModuleLoader.fromInternal()?.import(PLUGIN, d.tree, {})).resolves.toMatchObject({ marker: 1 })
  })

  it.each<[string, number, Record<string, unknown>]>([
    ['older', 0, {}],
    ['equal', 1, {}],
    ['newer but incompatible with the running dsh', 3, { peerDependencies: { '@deepseek-ai/dsh': '>=999.0.0' } }],
  ])('keeps the shipped copy for the row over a profile copy that is %s', async (_title, marker, manifest) => {
    const d = desktop()
    d.profileCopy(marker, manifest)
    const registration = install(await d.compute())
    expect(row(registration, d.tree, PLUGIN)).toEqual({ packageDir: d.shipped, module: join(d.shipped, 'index.js') })
  })

  it('ignores the copy a third-party bundle that inserts the plugin\'s row carries for itself', async () => {
    const d = desktop()
    const third = pkg(join(d.profileDir, 'node_modules', 'third-bundle'), 'third-bundle', 5, { dependencies: { [PLUGIN]: '4.0.0' } })
    pkg(join(third, 'node_modules', PLUGIN), PLUGIN, 4)
    const thirdLayer: ProfileLayer = {
      packageName: 'third-bundle', packageDir: third, patchPaths: [], patches: [{ insert: [{ id: 'third', name: PLUGIN }] }],
    }
    const layers = [thirdLayer, ...loadProfileDirectory('dsh', d.profileDir, d.installAnchor).layers]
    const owned = await d.compute({ layers })
    expect(owned.bundlePlugins.map(plugin => plugin.name)).toEqual(['storage'])
    expect(row(install(owned), d.tree, PLUGIN).packageDir).toBe(d.shipped)
    // Without ownership the bundle listed first decides, as upstream does. Ownership is fixed for a process, so this is
    // another process's resolution.
    registrations.pop()?.dispose()
    expect(row(install(await d.compute({ owned: false, layers })), d.tree, PLUGIN).packageDir).toBe(join(third, 'node_modules', PLUGIN))
  })

  it('decides the copy once per process: a refresh keeps the shipped row after an update lands', async () => {
    const d = desktop()
    const resolution = await d.compute()
    const registration = install(resolution)
    expect(row(registration, d.tree, PLUGIN).packageDir).toBe(d.shipped)
    // The Plugins page installs an update while the process runs.
    const local = d.profileCopy(2)
    const successor = await resolution.computeLatestResolution()
    expect(successor.bundlePlugins.map(plugin => plugin.name)).toEqual(['storage'])
    expect(successor.entries.find(entry => entry.name === PLUGIN)?.applicationOwned).toBe(true)
    expect(() => { registration.replace(successor) }).not.toThrow()
    expect(row(registration, d.tree, PLUGIN).packageDir).toBe(d.shipped)
    // The next process starts on the update.
    registrations.pop()?.dispose()
    expect(row(install(await d.compute()), d.tree, PLUGIN).packageDir).toBe(local)
  })
})
