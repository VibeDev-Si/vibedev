/** The VibeDev defaults bundle stops DeepSeek data uploads and replaces the harness identity line. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as yaml from 'js-yaml'
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { evaluate } from '@deepseek-ai/cordis-plugin-loader'
import {
  composeEntries, initProfile, loadProfileDirectory, PROFILE_PATCH_FILENAME, readProfilePatches, repeatsComposedRows,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'

const root = fileURLToPath(new URL('..', import.meta.url))
const basePatch = resolve(root, '../../bundle/base/cordis.patch.yml')
/** The dsh family version every packed member shares. */
const rootVersion = (JSON.parse(readFileSync(resolve(root, '../../../package.json'), 'utf8')) as { version: string }).version
/** FK Claude, built in on the desktop. */
const FK_CLAUDE = '@vibedev-si/dsh-cc'
/** The plugin FK Claude is a fork of; both register the provider `claude-code`. */
const OH_MY_CLAUDE = 'dsh-oh-my-claude'
/** When the FK Claude row stays off: where remote access does, and while the profile runs the plugin it was forked from. */
const FK_CLAUDE_OFF = "(ctx.get('profileContext')?.name !== 'desktop'"
  + " && !(ctx.get('profileContext')?.startedBundles ?? []).includes('@vibedev-si/dsh-cc'))"
  + " || (ctx.get('profileContext')?.startedBundles ?? []).includes('dsh-oh-my-claude')"
/** VibeDev remote access, built in on the desktop. */
const REMOTE_ACCESS = '@vibedev-si/dsh-vibedev-remote-access'
/**
 * When the remote-access row stays off: outside the Desktop profile (dsh-web-app's condition for Desktop-only rows),
 * unless the profile selected the plugin's own bundle, which a copy installed by hand is.
 */
const REMOTE_ACCESS_OFF = "ctx.get('profileContext')?.name !== 'desktop'"
  + " && !(ctx.get('profileContext')?.startedBundles ?? []).includes('@vibedev-si/dsh-vibedev-remote-access')"

interface Manifest {
  name?: string
  private?: boolean
  version?: string
  dsh?: { bundle?: { patch?: string } }
  exports?: Record<string, unknown>
  dependencies?: Record<string, string>
}

interface Row {
  id?: string
  name?: string
  config?: Record<string, unknown>
}

/** Rows anywhere in a parsed entry list, including inside insert lists. */
function rows(entries: unknown): Row[] {
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry: { insert?: unknown } & Row) => entry.insert === undefined ? [entry] : rows(entry.insert))
}

/** Top-level patch entries that change an existing row, as opposed to insert lists. */
function targeted(entries: unknown): Row[] {
  return Array.isArray(entries) ? entries.filter((entry: { insert?: unknown }) => entry.insert === undefined) as Row[] : []
}

/** Rows this patch adds through insert lists. */
function inserted(entries: unknown): Row[] {
  return Array.isArray(entries)
    ? entries.flatMap((entry: { insert?: unknown }) => entry.insert === undefined ? [] : rows(entry.insert))
    : []
}

const loadPatch = (path: string): unknown => parseEntryYaml(readFileSync(path, 'utf8'))

describe('VibeDev defaults bundle', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as Manifest

  it('ships with the dsh family version and declares its patch', () => {
    expect(manifest.name).toBe('@vibedev/dsh-defaults')
    expect(manifest.private).toBeUndefined()
    expect(manifest.version).toBe(rootVersion)
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.exports?.['./cordis.patch.yml']).toBe('./cordis.patch.yml')
  })

  it('disables every DeepSeek upload and states the VibeDev identity', () => {
    expect(targeted(loadPatch(resolve(root, 'cordis.patch.yml'))).slice(0, 4)).toEqual([
      { id: 'session-log-deepseek', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { id: 'session-telemetry-otel', disabled: true },
      { id: 'system-prompt', config: {
        includeHarnessIdentity: false,
        personaPrefix: 'You are an AI agent running in VibeDev.',
      } },
    ])
  })

  it('keeps the DeepSeek account as DeepSeek Harness ships it, makes the VibeDev account plugin the main one and builds in Messages, the guide, remote access and FK Claude', () => {
    const parsed = loadPatch(resolve(root, 'cordis.patch.yml'))
    // The DeepSeek account and its models are the second account: their rows are left alone.
    expect(targeted(parsed).map(row => row.id)).not.toContain('deepseek-account')
    expect(targeted(parsed).map(row => row.id)).not.toContain('llm-deepseek-account')
    expect(targeted(parsed).slice(4, 6)).toEqual([
      { id: 'llm-deepseek', disabled: true },
      { id: 'agent-default-model', config: { provider: 'vibedev-gateway', model: 'deepseek-v4.1-flash' } },
    ])
    expect(inserted(parsed)).toEqual([
      { id: 'dsh-vibedev', name: '@vibedev-si/dsh-vibedev', config: { primary: true, gatewayOrigin: 'https://api.vibedev.studio', apiKeyEnv: '' } },
      // Messages under its own row id (its settings namespace) without config: the desktop bridge or the plugin's
      // production defaults supply the chat. A row without `disabled` mounts, so it is on until a person turns it off.
      { id: 'vibedev-messages', name: '@vibedev-si/dsh-vibedev-messages' },
      // The guide under the row id that keeps its progress, with the empty config its own patch sets.
      { id: 'dsh-vibedev-super', name: '@vibedev-si/dsh-vibedev-super', config: {} },
      // Remote access in tunnel mode on the production endpoints, as its own patch inserts it, in the Desktop profile and
      // in a profile that selected the plugin's bundle itself.
      {
        id: 'vibedev-remote-access', name: REMOTE_ACCESS, disabled: { __jsExpr: REMOTE_ACCESS_OFF },
        config: {
          mode: 'tunnel', portalUrl: 'https://remote.vibedev.studio', hostSuffix: 'h.vibedev.studio', deviceApproval: 'ask',
          tunnel: { relayUrl: 'wss://remote.vibedev.studio/v2/tunnel/host', authority: 'https://vibedev.studio' },
        },
      },
      // FK Claude with the empty config its own patch sets, under remote access's condition and out of the way of the
      // plugin it was forked from.
      { id: 'dsh-cc', name: FK_CLAUDE, disabled: { __jsExpr: FK_CLAUDE_OFF }, config: {} },
      // The translation service under its own row id, without config: Bing, the translator's default.
      { id: 'translator', name: '@deepseek-ai/dsh-experimental-translator' },
    ])
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(['@deepseek-ai/dsh-experimental-translator', FK_CLAUDE, '@vibedev-si/dsh-vibedev',
      '@vibedev-si/dsh-vibedev-messages', REMOTE_ACCESS, '@vibedev-si/dsh-vibedev-super'])
  })

  it('activates America directly without an obsolete candidate overlay or a shared key', () => {
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.exports?.['./us-candidate.patch.yml']).toBeUndefined()
    expect(existsSync(resolve(root, 'us-candidate.patch.yml'))).toBe(false)
    const production = readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')
    expect(production).toContain('gatewayOrigin: https://api.vibedev.studio')
    expect(production).toContain("apiKeyEnv: ''")
    expect(production).not.toContain('us-candidate.patch')
  })

  it.each([FK_CLAUDE, '@vibedev-si/dsh-vibedev', '@vibedev-si/dsh-vibedev-messages', REMOTE_ACCESS, '@vibedev-si/dsh-vibedev-super'])(
    'ships %s with the app at the same exact version, so it shows as built in and is never installed twice',
    (name) => {
      const spec = manifest.dependencies?.[name]
      // The npm version: a Git or archive URL does not install anonymously from a private repository, and a local
      // machine path must not become a shipped component pin.
      const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
      expect(spec).toMatch(exactVersion)
      expect(exactVersion.test('file:C:/local/component.tgz')).toBe(false)
      const cli = JSON.parse(readFileSync(resolve(root, '../../../apps/cli/package.json'), 'utf8')) as Manifest
      expect(cli.dependencies?.[name]).toBe(spec)
    },
  )

  it('names as application-owned, and exempts from the release age, only plugins the installation ships', () => {
    // app-boot refuses to start when the Desktop Host names an application-owned plugin the installation lacks, and an
    // exemption for a package nothing installs would outlive the reason it was granted for.
    const repository = resolve(root, '../../..')
    const cli = JSON.parse(readFileSync(resolve(repository, 'apps/cli/package.json'), 'utf8')) as Manifest
    const shipped = Object.keys(cli.dependencies ?? {}).filter(name => name.startsWith('@vibedev-si/'))
    expect(shipped).toEqual([FK_CLAUDE, '@vibedev-si/dsh-vibedev', '@vibedev-si/dsh-vibedev-messages', REMOTE_ACCESS, '@vibedev-si/dsh-vibedev-super'])
    const host = readFileSync(resolve(repository, 'apps/desktop-host/src/index.ts'), 'utf8')
    // The list may span lines and end in a trailing comma.
    const names = (list: string | undefined): string[] | undefined => list?.split(',').map(name => name.trim().replace(/^'|'$/g, ''))
      .filter(name => name !== '')
    // Every plugin the installation ships is a built-in one: the shipped copy is the floor and it is never switched off.
    expect(names(/installationPlugins: \[([^\]]*)\]/.exec(host)?.[1])).toEqual(shipped)
    const scoped = (text: string): string[] => [...text.matchAll(/'(@vibedev-si\/[a-z0-9-]+)'/g)].map(match => match[1] as string)
    const runtimeProject = readFileSync(resolve(repository, 'apps/desktop/src/project-manager.ts'), 'utf8')
    expect(scoped(/RELEASE_AGE_EXCLUDE = (.*)/.exec(runtimeProject)?.[1] ?? '')).toEqual(shipped)
    // The development workspace exempts each at exactly the version the installation pins, as upstream does; the runtime
    // project exempts the names, so the Plugins page can update a built-in plugin to a release made that day.
    const workspace = yaml.load(readFileSync(resolve(repository, 'pnpm-workspace.yaml'), 'utf8')) as { minimumReleaseAgeExclude?: string[] }
    expect((workspace.minimumReleaseAgeExclude ?? []).filter(name => name.startsWith('@vibedev-si/')))
      .toEqual(shipped.map(name => `${name}@${cli.dependencies?.[name] ?? '?'}`))
  })

  it('searches through the VibeDev plugin instead of DeepSeek, keeping the upstream fetch provider', () => {
    const parsed = loadPatch(resolve(root, 'cordis.patch.yml'))
    const upstream = rows(loadPatch(basePatch)).find(row => row.id === 'web')?.config
    expect(targeted(parsed).slice(7)).toEqual([
      { id: 'web-search-deepseek', disabled: true },
      { id: 'web', config: { ...upstream, searchProvider: 'vibedev-gateway' } },
    ])
  })

  it('falls back to the gateway DeepSeek V4.1 Flash for automatic auxiliary requests before the primary model', () => {
    const parsed = loadPatch(resolve(root, 'cordis.patch.yml'))
    expect(targeted(parsed).find(entry => entry.id === 'auxiliary-model')?.config).toEqual({
      candidates: [
        { provider: 'deepseek-account', model: 'deepseek-flash' },
        { provider: 'deepseek-official', model: 'deepseek-flash' },
        { provider: 'vibedev-gateway', model: 'deepseek-v4.1-flash' },
      ],
    })
  })

  it('changes only rows that dsh-base defines and inserts only new ones, so no patch is dropped with a warning', () => {
    const defined = new Set(rows(loadPatch(basePatch)).map(row => row.id))
    const parsed = loadPatch(resolve(root, 'cordis.patch.yml'))
    expect(targeted(parsed).map(row => row.id).filter(id => !defined.has(id))).toEqual([])
    expect(inserted(parsed).map(row => row.id).filter(id => defined.has(id))).toEqual([])
  })

  describe('translation service on by default', () => {
    const cotBundle = resolve(root, '../../experimental/cot-translation-bundle/cordis.patch.yml')
    /** The rows a profile runs: dsh-base, these defaults, then optional bundles and the person's own patch. */
    const compose = (...layers: unknown[]) => applyEntryPatches([], layers.flatMap(layer => layer as PatchOptions[]), () => {}).data
    const translators = (entries: Array<{ id?: string; name?: string }>) => entries.filter(entry => entry.id === 'translator'
      || entry.name === '@deepseek-ai/dsh-experimental-translator')

    it('runs one translator row in a new profile', () => {
      const entries = compose(loadPatch(basePatch), loadPatch(resolve(root, 'cordis.patch.yml')))
      expect(translators(entries)).toEqual([{ id: 'translator', name: '@deepseek-ai/dsh-experimental-translator' }])
      expect(entries.map(entry => entry.id)).not.toContain('cot-translation')
    })

    it('runs one translator row beside the optional reasoning-translation interface', () => {
      const cot = loadPatch(cotBundle)
      expect(rows(cot).map(row => row.id)).toEqual(['cot-translation'])
      const entries = compose(loadPatch(basePatch), loadPatch(resolve(root, 'cordis.patch.yml')), cot)
      expect(translators(entries)).toHaveLength(1)
      expect(entries.filter(entry => entry.id === 'cot-translation')).toHaveLength(1)
    })

    it('keeps a person\'s own choice: switched off, or another provider', () => {
      const own = (patch: string) => parseEntryYaml(patch)
      const off = compose(loadPatch(basePatch), loadPatch(resolve(root, 'cordis.patch.yml')), loadPatch(cotBundle), own('- id: translator\n  disabled: true\n'))
      expect(translators(off)).toEqual([{ id: 'translator', name: '@deepseek-ai/dsh-experimental-translator', disabled: true }])
      const google = compose(loadPatch(basePatch), loadPatch(resolve(root, 'cordis.patch.yml')), own('- id: translator\n  config:\n    provider: google\n'))
      expect(translators(google)).toEqual([{ id: 'translator', name: '@deepseek-ai/dsh-experimental-translator', config: { provider: 'google' } }])
    })

    it('ships the translator from the installation, like the other default rows', () => {
      const cli = JSON.parse(readFileSync(resolve(root, '../../../apps/cli/package.json'), 'utf8')) as Manifest
      expect(cli.dependencies?.['@deepseek-ai/dsh-experimental-translator']).toBe('workspace:*')
      expect(manifest.dependencies?.['@deepseek-ai/dsh-experimental-translator']).toBe('workspace:*')
    })
  })

  describe.each([
    { title: 'remote access', plugin: REMOTE_ACCESS, id: 'vibedev-remote-access', off: REMOTE_ACCESS_OFF },
    { title: 'FK Claude', plugin: FK_CLAUDE, id: 'dsh-cc', off: FK_CLAUDE_OFF },
  ])('$title, built in on the desktop only', ({ plugin, id, off }) => {
    const defaultsPatch = resolve(root, 'cordis.patch.yml')
    const installAnchor = resolve(root, '../../../apps/cli/package.json')
    /** The bundles of the Web profile template, which new Desktop profiles select too. */
    const shipped = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@vibedev/dsh-defaults', '@vibedev/dsh-web-defaults']
    /** This bundle's row of the plugin. */
    const ours = (): Record<string, unknown> => ({ ...inserted(loadPatch(defaultsPatch)).find(row => row.id === id) })
    /** The patch of the package itself, as the pinned release ships it: what a copy installed by hand inserts. */
    const own = (): PatchOptions[] => {
      const packageJson = createRequire(resolve(root, 'package.json')).resolve(`${plugin}/package.json`)
      return loadPatch(join(dirname(packageJson), 'cordis.patch.yml')) as PatchOptions[]
    }
    /** The profile facts the activation condition reads; `undefined` is a composition without a profile. */
    type Started = Pick<ProfileContext, 'name' | 'startedBundles'> | undefined
    /** Whether the Loader leaves `row` off: it evaluates a `!!js` value against its context, as here. */
    const disabledIn = (row: { disabled?: unknown } | undefined, context: Started): boolean => {
      const value = row?.disabled
      if (value === null || typeof value !== 'object' || !('__jsExpr' in value)) return value === true
      const scope = { get: (key: string): unknown => key === 'profileContext' ? context : undefined }
      return Boolean(evaluate(scope, (value as { __jsExpr: string }).__jsExpr))
    }
    /**
     * The rows of the plugin, and of `beside`, that a profile selecting `bundles` composes, and its context, as the launcher
     * states them. `beside` is a plugin the person installed into the profile, with the row its own patch inserts.
     */
    function composed(
      name: string, bundles: readonly string[], installationPlugins: readonly string[],
      beside?: { readonly name: string; readonly row: string },
    ) {
      const home = mkdtempSync(join(tmpdir(), 'vibedev-built-in-'))
      onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
      const dir = join(home, 'profiles', name)
      initProfile(dir, bundles)
      if (beside !== undefined) {
        const installed = join(dir, 'node_modules', beside.name)
        mkdirSync(installed, { recursive: true })
        writeFileSync(join(installed, 'package.json'), JSON.stringify({
          name: beside.name, version: '1.8.1', dsh: { bundle: { patch: './cordis.patch.yml' } },
        }))
        writeFileSync(join(installed, 'cordis.patch.yml'), `- insert:\n    - id: ${beside.row}\n      name: ${beside.name}\n      config: {}\n`)
      }
      const profile = loadProfileDirectory('dsh', dir, installAnchor)
      expect(profile.skippedBundles).toEqual([])
      const context: ProfileContext = {
        name, dir, patchPath: join(dir, PROFILE_PATCH_FILENAME), installAnchor, cwd: home, home,
        startedBundles: profile.layers.map(layer => layer.packageName), installationPlugins, overlayPaths: [],
        telemetryDisabledEnv: '1',
      }
      const rows = composeEntries([readProfilePatches('dsh', context, profile)])
        .filter(row => row.id === id || row.name === plugin || row.name === beside?.name)
      return { rows, context }
    }

    it('runs in the Desktop profile, whether or not it selected the plugin\'s bundle', () => {
      expect(ours().disabled).toEqual({ __jsExpr: off })
      expect(disabledIn(ours(), { name: 'desktop', startedBundles: shipped })).toBe(false)
      expect(disabledIn(ours(), { name: 'desktop', startedBundles: [...shipped, plugin] })).toBe(false)
    })

    it('stays off in a web or any other profile that did not select the plugin\'s bundle, as on the cloud', () => {
      // The cloud's web profile runs remote access in login mode under its own row, `vibedev-edge-auth`.
      for (const name of ['web', 'acp', 'headless', 'sdk', 'tui']) {
        expect(disabledIn(ours(), { name, startedBundles: shipped }), name).toBe(true)
      }
      expect(disabledIn(ours(), undefined)).toBe(true)
    })

    it('runs in a web or any other profile that selected the plugin\'s bundle itself, as a copy installed by hand does', () => {
      for (const name of ['web', 'acp', 'headless', 'sdk', 'tui']) {
        expect(disabledIn(ours(), { name, startedBundles: [...shipped, plugin] }), name).toBe(false)
      }
    })

    it('repeats every field the row of the package sets, so app-boot treats a copy installed by hand as redundant', () => {
      // If a release of the plugin changes its row (another id, field or value), its layer applies again and a profile
      // that installed it by hand composes a second row under one id, which the Plugins page and Settings cannot address.
      const [row, ...others] = rows(own())
      const theirs: Record<string, unknown> = { ...row }
      expect(others).toEqual([])
      for (const key of Object.keys(theirs)) expect(ours()[key], key).toEqual(theirs[key])
      // Only the activation condition is added.
      expect(Object.keys(ours()).filter(key => !(key in theirs))).toEqual(['disabled'])
      const earlier = [loadPatch(basePatch), loadPatch(defaultsPatch)].flatMap(layer => layer as PatchOptions[])
      expect(repeatsComposedRows(own(), earlier)).toBe(true)
    })

    it.each([[[plugin]], [[]]])(
      'composes one running row in a Desktop profile, with or without a copy installed by hand (installation plugins %j)',
      (installationPlugins) => {
        for (const bundles of [shipped, [...shipped, plugin]]) {
          const { rows: found, context } = composed('desktop', bundles, installationPlugins)
          expect(found, bundles.join(', ')).toEqual([ours()])
          expect(disabledIn(found[0], context)).toBe(false)
        }
      },
    )

    it('composes the row in a web profile, where it stays off', () => {
      const { rows: found, context } = composed('web', shipped, [])
      expect(found).toEqual([ours()])
      expect(disabledIn(found[0], context)).toBe(true)
    })

    it('composes one running row in a web profile that installed the plugin by hand', () => {
      // `dsh plugin --profile web add <the plugin>`, on a server its owner reaches remotely: the bundle's own layer drops
      // out as repeating this row, which then runs in its place.
      const { rows: found, context } = composed('web', [...shipped, plugin], [])
      expect(context.startedBundles).toContain(plugin)
      expect(found).toEqual([ours()])
      expect(disabledIn(found[0], context)).toBe(false)
    })

    it('leaves the provider to dsh-oh-my-claude only when it is FK Claude, which registers the same one', () => {
      // The LLM registry refuses a second `claude-code`, so with both on, one of the two would fail at every start.
      const bundles = [...shipped, OH_MY_CLAUDE]
      const { rows: found, context } = composed('desktop', bundles, [plugin], { name: OH_MY_CLAUDE, row: 'oh-my-claude' })
      expect(context.startedBundles).toContain(OH_MY_CLAUDE)
      const theirs = { id: 'oh-my-claude', name: OH_MY_CLAUDE, config: {} }
      expect(found).toEqual([ours(), theirs])
      expect(found.filter(row => !disabledIn(row, context)).map(row => row.name))
        .toEqual(plugin === FK_CLAUDE ? [OH_MY_CLAUDE] : [plugin, OH_MY_CLAUDE])
      // Also where the person installed FK Claude by hand beside it, in any profile.
      for (const name of ['desktop', 'web']) {
        expect(disabledIn(ours(), { name, startedBundles: [...bundles, plugin] }), name).toBe(plugin === FK_CLAUDE)
      }
    })
  })
})
