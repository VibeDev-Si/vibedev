/** The VibeDev Web defaults bundle removes DeepSeek analytics and brand, adds the VibeDev brand and Discover, and moves the Web port. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { ContactConfig } from '@deepseek-ai/dsh-client-ui-settings-account/src/contact-config.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const webAppDir = resolve(root, '../../bundle/web-app')
const webAppPatch = resolve(webAppDir, 'cordis.patch.yml')
const creatorPatch = resolve(webAppDir, 'presets/cordis.patch.yml')
const chatPatch = resolve(webAppDir, 'presets/chat.patch.yml')
/** Upstream's optional custom plugin markets bundle, which mounts the same Discover rows. */
const marketBundlePatch = resolve(root, '../../experimental/plugin-market-bundle/cordis.patch.yml')
/** The dsh family version every packed member shares. */
const rootVersion = (JSON.parse(readFileSync(resolve(root, '../../../package.json'), 'utf8')) as { version: string }).version

interface Manifest {
  name?: string
  private?: boolean
  version?: string
  dependencies?: Record<string, string>
  dsh?: { bundle?: { patch?: string | string[] } }
}

interface Row {
  id?: string
  name?: string
  disabled?: unknown
  config?: Record<string, unknown>
  insert?: Row[]
}

/** Rows anywhere in a parsed entry list, including inside insert lists. */
function rows(entries: unknown): Row[] {
  if (!Array.isArray(entries)) return []
  return (entries as Row[]).flatMap(entry => entry.insert === undefined ? [entry] : rows(entry.insert))
}

function load(path: string): unknown {
  return parseEntryYaml(readFileSync(path, 'utf8'))
}

/** Every patch file of the dsh-web-app bundle, in its declared order. */
function webAppPatches(): string[] {
  const declared = (JSON.parse(readFileSync(resolve(webAppDir, 'package.json'), 'utf8')) as Manifest).dsh?.bundle?.patch
  return (typeof declared === 'string' ? [declared] : declared ?? []).map(file => resolve(webAppDir, file))
}

const DISCOVER_INDEX = 'https://download.vibedev.studio/plugin-index/index.json'

describe('VibeDev Web defaults bundle', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as Manifest
  const parsed = load(resolve(root, 'cordis.patch.yml')) as Row[]
  const targeted = parsed.filter(entry => entry.insert === undefined)
  const inserted = parsed.flatMap(entry => entry.insert ?? [])

  it('keeps the remote Bash producer available on Windows without granting a shell to Chat', () => {
    const web = applyEntryPatches([], [...webAppPatches().map(path => load(path)), parsed].flatMap(layer =>
      layer as PatchOptions[]), () => {}).data as Row[]
    const preset = (id: string) => web.find(row => row.id === `preset-${id}`)?.config?.plugins as Row[]
    for (const id of ['standard', 'ptc', 'cordis']) {
      const tools = preset(id)
      expect(tools.find(row => row.id === 'tool-bash')).toEqual({ id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' })
      expect(tools.find(row => row.id === 'tool-pwsh')?.disabled).toEqual({ __jsExpr: "process.platform !== 'win32'" })
    }
    expect(preset('minimal').find(row => row.id === 'remote-bash')?.config)
      .toEqual({ remoteOnly: true, enableRunInBackground: false })
    expect(preset('chat').some(row => row.name?.startsWith('@deepseek-ai/dsh-tool-bash'))).toBe(false)
  })

  it('ships with the dsh family version and declares its patch', () => {
    expect(manifest.name).toBe('@vibedev/dsh-web-defaults')
    expect(manifest.private).toBeUndefined()
    expect(manifest.version).toBe(rootVersion)
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
  })

  it('disables DeepSeek analytics, the session-log upload toggle, the official brand, and DeepSeek account notices', () => {
    expect(targeted.filter(row => row.disabled === true).map(row => row.id)).toEqual([
      'desktop-product-telemetry', 'product-analytics', 'ui-settings-session-log', 'ui-brand-official',
      // DeepSeek's notice channel carries its own product announcements and reports what a person does with them.
      'ui-account-notifications',
    ])
  })

  // Session control was off by product requirement until 2026-12-12; since then VibeDev ships it on.
  it('turns session control on in the composition, whatever the dsh-web-app default', () => {
    const compose = (...layers: unknown[]) => applyEntryPatches([], layers.flatMap(layer => layer as PatchOptions[]), () => {}).data
    const sessionControl = (entries: Array<{ id?: string; disabled?: boolean }>) => entries.filter(entry => entry.id === 'tool-session-control')
    const webApp = webAppPatches().map(path => load(path))
    expect(sessionControl(compose(...webApp, parsed) as Array<{ id?: string; disabled?: boolean }>))
      .toEqual([expect.objectContaining({ id: 'tool-session-control', disabled: false })])
    // An upstream default that switched it on stays on with this layer.
    const enabled = webApp.map((layer): unknown => JSON.parse(JSON.stringify(layer, (key, value: unknown) =>
      key === 'disabled' && value === true ? undefined : value)))
    expect(sessionControl(compose(...enabled, parsed) as Array<{ id?: string; disabled?: boolean }>))
      .toEqual([expect.objectContaining({ id: 'tool-session-control', disabled: false })])
  })

  it('inserts the VibeDev brand, the webRuntime compatibility row and Discover', () => {
    expect(inserted).toEqual([
      { id: 'vibedev-brand', name: '@vibedev/dsh-client-brand' },
      // This package itself: provides `webRuntime` for plugins written before dsh-v0.2.1-alpha.2.
      { id: 'vibedev-web-runtime', name: '@vibedev/dsh-web-defaults' },
      // Discover reads VibeDev's reviewed index unless the profile saves its own sources.
      {
        id: 'plugin-market', name: '@deepseek-ai/dsh-plugin-market',
        disabled: { __jsExpr: "!ctx.get('profileContext')" }, config: { indexes: [DISCOVER_INDEX] },
      },
      { id: 'ui-plugin-market', name: '@deepseek-ai/dsh-client-ui-plugin-market' },
    ])
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([
      '@deepseek-ai/dsh-client-ui-plugin-market', '@deepseek-ai/dsh-plugin-market',
      '@vibedev/dsh-client-brand',
    ])
    expect(manifest.dependencies?.['@deepseek-ai/dsh-plugin-market']).toBe('workspace:*')
    expect(manifest.dependencies?.['@deepseek-ai/dsh-client-ui-plugin-market']).toBe('workspace:*')
  })

  it('inserts every Discover row of the custom plugin markets bundle with each field it sets, so app-boot treats that bundle as redundant', () => {
    // app-boot skips a bundle whose patches only insert rows that add nothing to the rows before them: the same id and
    // plugin, and an equal value for every field the row sets. If upstream's bundle sets another field or value, or
    // gains a row or patch, its layer applies again and Discover is composed twice.
    const bundle = load(marketBundlePatch) as Row[]
    expect(bundle.every(patch => patch.id === undefined && Array.isArray(patch.insert))).toBe(true)
    const ours = new Map(inserted.map(row => [row.id, row]))
    for (const row of rows(bundle)) {
      // Includes the activation condition: without a profile there is no plugin manager.
      for (const key of Object.keys(row) as (keyof Row)[]) expect(ours.get(row.id)?.[key], `${String(row.id)} ${key}`).toEqual(row[key])
    }
    expect(rows(bundle).map(row => row.id)).toEqual(['plugin-market', 'ui-plugin-market'])
  })

  it('ships no VibeDev Ecosystem: no row, and neither this bundle nor the CLI install anchor depends on it', () => {
    // The ecosystem is retired. A profile that installed it itself keeps it as an ordinary plugin with its own row; the
    // application neither inserts a row for it nor brings the package.
    const ECOSYSTEM = '@vibedev-si/dsh-ecosystem'
    const cli = JSON.parse(readFileSync(resolve(root, '../../../apps/cli/package.json'), 'utf8')) as Manifest
    expect(rows(parsed).filter(row => row.id === 'vibedev-center' || row.name === ECOSYSTEM)).toEqual([])
    expect(manifest.dependencies?.[ECOSYSTEM]).toBeUndefined()
    expect(cli.dependencies?.[ECOSYSTEM]).toBeUndefined()
  })

  it('restates the upstream webserver config (TLS included) with only the fallback port changed', () => {
    const upstream = rows(load(webAppPatch)).find(row => row.id === 'webserver')?.config
    const ours = targeted.find(row => row.id === 'webserver')?.config
    expect(ours).toEqual({ ...upstream, port: { __jsExpr: 'ctx.webStartup.port ?? 3180' } })
  })

  it('restates the Creator preset with its plugin_market tool row switched off and the product named VibeDev', () => {
    const upstream = rows(load(creatorPatch)).find(row => row.id === 'preset-cordis')?.config as { plugins: Row[] }
    const ours = targeted.find(row => row.id === 'preset-cordis')
    // No `name`: the row stays dsh-web-app's `@deepseek-ai/dsh-agent-preset` declaration.
    expect(ours?.name).toBeUndefined()
    expect(upstream.plugins.find(row => row.id === 'tool-plugin-market')?.disabled).toEqual({ __jsExpr: "!ctx.get('profileContext')" })
    // The persona names the application the person customizes. Upstream names its own exactly once; if it rewords
    // that sentence, this fails and the restatement is read again.
    const persona = upstream.plugins.find(row => row.id === 'persona')?.config as { prefix: string }
    expect(persona.prefix.split('DeepSeek Harness')).toHaveLength(2)
    expect(ours?.config).toEqual({
      ...upstream,
      plugins: upstream.plugins.map((row) => {
        if (row.id === 'tool-plugin-market') return { ...row, disabled: true }
        if (row.id === 'persona') return { ...row, config: { ...row.config, prefix: persona.prefix.replace('DeepSeek Harness', 'VibeDev') } }
        return row
      }),
    })
    const oursPersona = (ours?.config as { plugins: Row[] }).plugins.find(row => row.id === 'persona')?.config as { prefix: string }
    expect(oursPersona.prefix).toBe('You are a coding agent powered by the {{model}} model. You help the user customize VibeDev itself.')
  })

  it('restates the Chat preset with a persona that names VibeDev and the chosen model instead of DeepSeek', () => {
    const upstream = rows(load(chatPatch)).find(row => row.id === 'preset-chat')?.config as { plugins: Row[] }
    const ours = targeted.find(row => row.id === 'preset-chat')
    // No `name`: the row stays dsh-web-app's `@deepseek-ai/dsh-agent-preset` declaration.
    expect(ours?.name).toBeUndefined()
    // Upstream's complete persona is DeepSeek's own introduction; if it is reworded, this fails and the restatement is
    // read again.
    const persona = upstream.plugins.find(row => row.id === 'persona')?.config as { prefix: string; complete: boolean }
    expect(persona).toMatchObject({ prefix: '该助手为DeepSeek，由深度求索公司创造。', complete: true })
    const prefix = '该助手是 VibeDev 中的 AI 助手，由 {{model}} 模型驱动。'
    expect(ours?.config).toEqual({
      ...upstream,
      plugins: upstream.plugins.map(row => row.id === 'persona' ? { ...row, config: { ...row.config, prefix } } : row),
    })
    // Templates are strict: the only variable is one the system prompt defines.
    expect([...prefix.matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1])).toEqual(['model'])
  })

  it('restates the web persona with the VibeDev identity and adds how VibeDev installs plugins', () => {
    const upstream = rows(load(webAppPatch)).find(row => row.id === 'system-prompt')?.config as { personaSuffix: string; personaPrefix: string }
    const ours = targeted.find(row => row.id === 'system-prompt')?.config as Record<string, string | boolean>
    expect(ours.includeHarnessIdentity).toBe(false)
    expect(ours.personaPrefix).toBe('You are a coding agent running in VibeDev, powered by the {{model}} model.')
    expect(upstream.personaPrefix).toContain('{{model}}')
    // Upstream has no persona suffix since dsh-v0.2.1-alpha.2 (the working_directory tool reports the
    // directory); if it grows one again, ours must lead with it.
    if (upstream.personaSuffix !== undefined) expect(String(ours.personaSuffix).startsWith(upstream.personaSuffix)).toBe(true)
    expect(ours.personaSuffix).toContain('vibedev-app plugin --profile desktop add <package>')
    expect(ours.personaSuffix).toContain('never run that for VibeDev')
    // Templates are strict: the only variables are the ones the system prompt defines ({{cwd}} is gone).
    expect([...(String(ours.personaPrefix) + String(ours.personaSuffix)).matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1])).toEqual(['model'])
  })

  it('makes the DeepSeek account the second account: a foot entry, without its product onboarding or DeepSeek\'s questionnaire', () => {
    const row = targeted.find(entry => entry.id === 'ui-settings-account')
    expect(row).toEqual({
      id: 'ui-settings-account', config: { secondary: true, onboarding: false, contactFormUrl: 'https://vibedev.studio/' },
    })
    // The plugin's own schema accepts the address in place of its default, DeepSeek's Feishu form.
    expect(ContactConfig(row?.config as Partial<ContactConfig>).contactFormUrl).toBe('https://vibedev.studio/')
    expect(new URL(ContactConfig({}).contactFormUrl).hostname).toMatch(/\.feishu\.cn$/u)
  })

  it('only targets rows that dsh-web-app defines, so no patch is dropped with a warning', () => {
    const defined = new Set(webAppPatches().flatMap(path => rows(load(path)).map(row => row.id)))
    expect(defined.has('preset-cordis')).toBe(true)
    expect(targeted.map(row => row.id).filter(id => !defined.has(id))).toEqual([])
    expect(inserted.map(row => row.id).filter(id => defined.has(id))).toEqual([])
  })
})
