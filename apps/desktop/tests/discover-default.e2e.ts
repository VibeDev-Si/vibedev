/**
 * Discover is on by default in the Desktop profile and reads the VibeDev plugin index. Built-artifact regression: run
 * after `pnpm run build:artifacts`; the fixture boots each profile through the built `@deepseek-ai/dsh/profile-boot`
 * launcher as the Desktop Host does. A test bundle replaces the shipped index URL with a local server's, below the
 * profile patch as the shipped default sits.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { composeEntries, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { migrateProfilePatch } from '../src/profile-patch-migrations.ts'
import { createPluginProfile } from '../src/project-manager.ts'

const repository = fileURLToPath(new URL('../../../', import.meta.url))
const installAnchor = join(repository, 'apps/cli/package.json')
const fixture = fileURLToPath(new URL('./fixtures/discover-default-composition.mjs', import.meta.url))
const built = ['apps/cli/lib/profile-boot.js', 'packages/boot/app-boot/lib/index.js']
  .every(path => existsSync(join(repository, path)))
const MARKET_BUNDLE = '@deepseek-ai/dsh-experimental-plugin-market-bundle'
const TEST_BUNDLE = 'vibedev-discover-test-index'
const INSTALLATION_PLUGINS = ['@vibedev-si/dsh-vibedev', '@vibedev-si/dsh-vibedev-messages']
const SWITCHABLE_INSTALLATION_PLUGINS = ['@vibedev-si/dsh-vibedev-messages']

/** A format-1 index with two plugins. */
const INDEX = {
  format: 1,
  title: { en: 'Fixture index', zh: '测试索引' },
  plugins: ['@vibedev-test/discover-alpha', 'vibedev-test-discover-beta'].map(name => ({
    name,
    description: { en: `${name} for the Discover test` },
    versions: [{ version: '1.0.0', publishTimestamp: 1_792_000_000, source: { type: 'npm' } }],
  })),
}

interface Proof {
  loaderEntries: Record<string, number>
  composedRows: Record<string, number>
  activeEntries: string[]
  indexes: { url: string; title?: unknown; error?: string }[]
  index: { title: unknown; plugins: string[]; total: number }
  listed: { moduleName: string; patchId?: string; readOnlyReason?: string; enabled: boolean; fiberPhase: string | null }[]
  saved: string[]
  savedPatch: boolean
  /** Tools of every declared preset, by preset id. */
  presetTools: Record<string, { registered: string[]; requested: string[] }>
  brokenPresets: Record<string, string>
  refused: string[]
}

describe.skipIf(!built)('Discover in the Desktop profile', { retry: 0, timeout: 240_000 }, () => {
  const server = createServer((request, response) => {
    if (request.url !== '/index.json') {
      response.statusCode = 404
      response.end()
      return
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(INDEX))
  })
  let temporary: string
  let indexUrl: string

  beforeAll(async () => {
    temporary = await mkdtemp(join(tmpdir(), 'vibedev-discover-default-'))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { resolve() })
    })
    indexUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/index.json`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true })
  })

  const home = (): string => join(temporary, 'home')

  /** A Desktop profile with `bundles` selected after the shipped ones, then the bundle that points Discover here. */
  async function desktopProfile(name: string, bundles: readonly string[]): Promise<string> {
    const dir = join(home(), 'profiles', name)
    createPluginProfile(dir)
    const bundleDir = join(dir, 'node_modules', TEST_BUNDLE)
    await mkdir(bundleDir, { recursive: true })
    await writeFile(join(bundleDir, 'package.json'), JSON.stringify({
      name: TEST_BUNDLE, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(bundleDir, 'cordis.patch.yml'), `- id: plugin-market\n  config:\n    indexes:\n      - ${indexUrl}\n`)
    const manifestPath = join(dir, 'package.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    manifest.dsh.profile.bundles.push(...bundles, TEST_BUNDLE)
    await writeFile(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
    return dir
  }

  /** The `plugin-market` rows the profile composes, as the Host composes them at startup. */
  function marketRows(dir: string): unknown[] {
    const context: ProfileContext = {
      name: 'desktop', dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor, cwd: temporary, home: home(),
      startedBundles: [], installationPlugins: INSTALLATION_PLUGINS, switchableInstallationPlugins: SWITCHABLE_INSTALLATION_PLUGINS,
      overlays: [], telemetryDisabledEnv: '1',
    }
    return composeEntries([readProfilePatches('dsh', context)]).filter(row => row.id === 'plugin-market')
  }

  async function boot(dir: string): Promise<Proof> {
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DSH_')))
    const { stdout } = await promisify(execFile)(process.execPath, [fixture, dir, repository, indexUrl.replace('index.json', 'second.json')], {
      cwd: temporary, timeout: 180_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
      env: { ...environment, DSH_HOME: home(), DSH_TELEMETRY_DISABLED: '1' },
    })
    const line = stdout.split(/\r?\n/u).find(text => text.startsWith('DISCOVER_PROOF '))
    if (line === undefined) throw new Error(`the fixture printed no proof:\n${stdout.slice(-4000)}`)
    return JSON.parse(line.slice('DISCOVER_PROOF '.length)) as Proof
  }

  function expectDiscover(proof: Proof): void {
    expect(proof.loaderEntries).toEqual({ 'plugin-market': 1, 'ui-plugin-market': 1 })
    expect(proof.composedRows).toEqual({ 'plugin-market': 1, 'ui-plugin-market': 1 })
    expect(proof.activeEntries).toEqual(['plugin-market', 'ui-plugin-market'])
    expect(proof.indexes).toEqual([{ url: indexUrl }])
    expect(proof.index).toEqual({ title: INDEX.title, plugins: INDEX.plugins.map(plugin => plugin.name), total: 2 })
    // One addressable row each: the plugin list can switch it, and Settings saved the sources into the profile patch.
    expect(proof.listed).toEqual([
      { moduleName: '@deepseek-ai/dsh-client-ui-plugin-market', patchId: 'ui-plugin-market', enabled: true, fiberPhase: 'active' },
      { moduleName: '@deepseek-ai/dsh-plugin-market', patchId: 'plugin-market', enabled: true, fiberPhase: 'active' },
    ])
    expect(proof.saved).toEqual([indexUrl, indexUrl.replace('index.json', 'second.json')])
    expect(proof.savedPatch).toBe(true)
    // The service is mounted, yet no preset, Creator included, offers the model the plugin_market tool.
    expect(proof.brokenPresets).toEqual({})
    expect(Object.keys(proof.presetTools)).toEqual(expect.arrayContaining(['standard', 'ptc', 'minimal']))
    expect(Object.keys(proof.presetTools)).toHaveLength(4)
    for (const tools of Object.values(proof.presetTools)) {
      expect(tools.registered.length).toBeGreaterThan(0)
      expect(tools.registered).not.toContain('plugin_market')
      expect(tools.requested).not.toContain('plugin_market')
    }
    expect(proof.presetTools.cordis?.registered).toContain('plugin_manager')
    expect(proof.presetTools.ptc?.requested).toEqual(['run_code'])
    // The test bundle replaced the shipped source, so the VibeDev index itself was never requested.
    expect(proof.refused).not.toContain('https://download.vibedev.studio')
  }

  it('reads the index of a fresh profile', async () => {
    const dir = await desktopProfile('fresh', [])
    expect(marketRows(dir)).toEqual([expect.objectContaining({ config: { indexes: [indexUrl] } })])
    expectDiscover(await boot(dir))
  })

  it('reads it in a profile that switched on the custom plugin markets bundle and saved no source, after the startup migration', async () => {
    const dir = await desktopProfile('experimental', [MARKET_BUNDLE])
    await writeFile(join(dir, 'cordis.patch.yml'), [
      '- id: plugin-market',
      '  name: "@deepseek-ai/dsh-plugin-market"',
      '  config:',
      '    indexes: []',
      '',
    ].join('\n'))
    // The saved empty list replaces the shipped sources until the migration removes it.
    expect(marketRows(dir)).toEqual([expect.objectContaining({ config: { indexes: [] } })])
    await expect(migrateProfilePatch(dir)).resolves.toMatchObject({ changed: true, removed: ['plugin-market config.indexes'] })
    expect(marketRows(dir)).toEqual([expect.objectContaining({ config: { indexes: [indexUrl] } })])
    expectDiscover(await boot(dir))
  })
})
