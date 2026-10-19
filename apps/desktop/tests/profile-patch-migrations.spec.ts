import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateProfilePatch } from '../src/profile-patch-migrations.ts'

const roots: string[] = []
function profile(patch?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'desktop-profile-patch-migrations-'))
  roots.push(root)
  writeFileSync(join(root, 'package.json'), '{}\n')
  if (patch !== undefined) writeFileSync(join(root, 'cordis.patch.yml'), patch)
  return root
}
const patchOf = (root: string): string => readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const backups = (root: string): string[] => readdirSync(root).filter(name => name.startsWith('cordis.patch.yml.bak-'))

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** The header every profile patch starts with (app-boot's template). */
const HEADER = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
`

it('reports a missing profile directory or patch as unchanged', async () => {
  await expect(migrateProfilePatch(join(tmpdir(), `desktop-profile-patch-migrations-missing-${process.pid}`))).resolves.toEqual({ changed: false })
  const root = profile()
  await expect(migrateProfilePatch(root)).resolves.toEqual({ changed: false })
  expect(existsSync(join(root, 'cordis.patch.yml'))).toBe(false)
})

describe('the DeepSeek account model list', () => {
  // What the earlier Models page saved, followed by an unrelated row.
  const SAVED = `${HEADER}- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: system
- id: llm-deepseek-account
  name: "@deepseek-ai/dsh-llm-deepseek-account"
  config:
    models:
      - id: deepseek-flash
        name: deepseek-flash
        contextWindow: 1000000
        inputModalities:
          - text
          - image
      - id: deepseek-v4-pro
        name: deepseek-v4-pro
        contextWindow: 1000000
- id: plugin-market
  name: "@deepseek-ai/dsh-plugin-market"
  config:
    indexes:
      - https://market.example/index.json
`

  it('is removed together with the row it leaves empty, keeping a backup', async () => {
    const root = profile(SAVED)
    const result = await migrateProfilePatch(root, () => 1234)
    expect(result).toEqual({ changed: true, backup: join(root, 'cordis.patch.yml.bak-1234'), removed: ['llm-deepseek-account config.models'] })
    expect(readFileSync(join(root, 'cordis.patch.yml.bak-1234'), 'utf8')).toBe(SAVED)
    expect(patchOf(root)).toBe(`${HEADER}- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: system
- id: plugin-market
  name: "@deepseek-ai/dsh-plugin-market"
  config:
    indexes:
      - https://market.example/index.json
`)
    expect(existsSync(join(root, 'package.json.lock'))).toBe(false)
    await expect(migrateProfilePatch(root, () => 5678)).resolves.toEqual({ changed: false })
    expect(backups(root)).toEqual(['cordis.patch.yml.bak-1234'])
  })

  it('keeps the other account settings, disabled rows and expression values', async () => {
    const root = profile(`- id: llm-deepseek-account
  disabled: true
  config:
    modelsTimeoutMs: 7000
    baseURL: !!js process.env.ACCOUNT_URL
    models:
      - id: deepseek-flash
`)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toMatchObject({ changed: true })
    expect(patchOf(root)).toBe(`- id: llm-deepseek-account
  disabled: true
  config:
    modelsTimeoutMs: 7000
    baseURL: !!js process.env.ACCOUNT_URL
`)
  })
})

describe('an empty plugin market source list', () => {
  // What Discover's source editor saved after its last source was removed, while Discover had no default source.
  const CLEARED = `${HEADER}- id: plugin-market
  name: "@deepseek-ai/dsh-plugin-market"
  config:
    indexes: []
`

  it('is removed together with the row it leaves empty, keeping the header comment and a backup', async () => {
    const root = profile(CLEARED)
    await expect(migrateProfilePatch(root, () => 42)).resolves.toEqual({
      changed: true, backup: join(root, 'cordis.patch.yml.bak-42'), removed: ['plugin-market config.indexes'],
    })
    expect(patchOf(root)).toBe(`${HEADER}[]\n`)
    expect(readFileSync(join(root, 'cordis.patch.yml.bak-42'), 'utf8')).toBe(CLEARED)
    await expect(migrateProfilePatch(root, () => 43)).resolves.toEqual({ changed: false })
    expect(backups(root)).toEqual(['cordis.patch.yml.bak-42'])
  })

  it.each([
    ['flow spacing and a comment', '[ ] # cleared'],
    ['an explicit tag', '!!seq []'],
  ])('is recognized with %s', async (_case, value) => {
    const root = profile(`- id: plugin-market\n  config:\n    indexes: ${value}\n`)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toMatchObject({ changed: true, removed: ['plugin-market config.indexes'] })
    expect(patchOf(root)).toBe('[]\n')
  })

  it('leaves the row\'s other settings, and the rows around it, in place', async () => {
    const root = profile(`- id: ui-theme
  config:
    preference: dark
# Discover stays off on this machine.
- id: plugin-market
  disabled: true
  config:
    indexes: []
- id: plugin-market
  config:
    fetchTimeoutMs: 5000
    indexes: []
    cacheTtlMs: 0
`)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toMatchObject({ changed: true, removed: ['plugin-market config.indexes'] })
    expect(patchOf(root)).toBe(`- id: ui-theme
  config:
    preference: dark
# Discover stays off on this machine.
- id: plugin-market
  disabled: true
- id: plugin-market
  config:
    fetchTimeoutMs: 5000
    cacheTtlMs: 0
`)
  })

  it('moves the comment of a removed row onto the row that follows it', async () => {
    const root = profile(`${HEADER}- id: plugin-market
  config:
    indexes: []
# Theme
- id: ui-theme
  config:
    preference: dark
`)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toMatchObject({ changed: true })
    expect(patchOf(root)).toBe(`${HEADER}# Theme
- id: ui-theme
  config:
    preference: dark
`)
  })

  it('keeps the comment of a removed last row after the remaining rows', async () => {
    const root = profile(`- id: ui-theme
  config:
    preference: dark
# Market
- id: plugin-market
  config:
    indexes: []
`)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toMatchObject({ changed: true })
    expect(patchOf(root)).toBe(`- id: ui-theme
  config:
    preference: dark

# Market
`)
  })

  it('removes both saved values in one edit with one backup', async () => {
    const root = profile(`- id: llm-deepseek-account
  config:
    models: []
- id: plugin-market
  config:
    indexes: []
`)
    await expect(migrateProfilePatch(root, () => 7)).resolves.toEqual({
      changed: true, backup: join(root, 'cordis.patch.yml.bak-7'),
      removed: ['llm-deepseek-account config.models', 'plugin-market config.indexes'],
    })
    expect(patchOf(root)).toBe('[]\n')
    expect(backups(root)).toEqual(['cordis.patch.yml.bak-7'])
  })
})

it('leaves patches without a value to remove untouched', async () => {
  const cases = [
    '[]\n',
    HEADER + '[]\n',
    '- id: ui-theme\n  config:\n    preference: dark\n',
    // Sources the person chose, including the VibeDev index itself, stay.
    '- id: plugin-market\n  config:\n    indexes:\n      - https://download.vibedev.studio/plugin-index/index.json\n',
    '- id: plugin-market\n  config:\n    indexes: [https://market.example/index.json]\n',
    // Not an empty list.
    '- id: plugin-market\n  config:\n    indexes:\n',
    '- id: plugin-market\n  config:\n    indexes: ~\n',
    '- id: plugin-market\n  config:\n    indexes: "[]"\n',
    '- id: plugin-market\n  config:\n    indexes: {}\n',
    '- id: plugin-market\n  config:\n    indexes: !!js "[]"\n',
    '- id: plugin-market\n  config: !!js ({ indexes: [] })\n',
    '- id: plugin-market\n  config: {}\n',
    '- id: plugin-market\n  disabled: true\n',
    // An anchored node may be named by an alias elsewhere; an alias is not written as a list.
    '- id: plugin-market\n  config:\n    indexes: &none []\n- id: other\n  config:\n    list: *none\n',
    '- id: other\n  config:\n    list: &none []\n- id: plugin-market\n  config:\n    indexes: *none\n',
    '- id: plugin-market\n  config: &market\n    indexes: []\n',
    '- &market\n  id: plugin-market\n  config:\n    indexes: []\n',
    '- id: plugin-market\n  config:\n    &field indexes: []\n    cacheTtlMs: 0\n',
    // Rows the Loader does not apply to the entry: insertions and other plugins.
    '- insert:\n    - id: plugin-market\n      config:\n        indexes: []\n',
    '- id: plugin-market\n  insert:\n    - id: child\n  config:\n    indexes: []\n',
    '- id: plugin-market\n  name: other-market\n  config:\n    indexes: []\n',
    '- id: llm-deepseek-account\n  config:\n    modelOverrides:\n      deepseek-flash:\n        contextWindow: 9\n',
    '- insert:\n    - id: llm-deepseek-account\n      config:\n        models: []\n',
    '- id: llm-deepseek-account\n  config: !!js ({ models: [] })\n',
    // Not a patch list.
    'id: plugin-market\nconfig:\n  indexes: []\n',
    '- id: plugin-market\n  config:\n    indexes: [\n',
  ]
  for (const patch of cases) {
    const root = profile(patch)
    await expect(migrateProfilePatch(root), patch).resolves.toEqual({ changed: false })
    expect(patchOf(root)).toBe(patch)
    expect(backups(root)).toEqual([])
  }
})
