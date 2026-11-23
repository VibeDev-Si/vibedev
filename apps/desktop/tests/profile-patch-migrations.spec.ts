import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { migrateProfilePatch } from '../src/profile-patch-migrations.ts'

// Real writes, unless a case makes one fail.
vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) }
})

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
const RECORD = 'vibedev-migrations.json'
const recordOf = (root: string): unknown => existsSync(join(root, RECORD)) ? JSON.parse(readFileSync(join(root, RECORD), 'utf8')) : undefined
/** The record once the empty source list removal ran. */
const RAN = { version: 1, done: ['plugin-market-empty-indexes'] }

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** The header every profile patch starts with (app-boot's template). */
const HEADER = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
`

it('records the one-time removal for a profile without a patch, creating a directory not made yet', async () => {
  const parent = profile()
  const missing = join(parent, 'not-made-yet')
  await expect(migrateProfilePatch(missing)).resolves.toEqual({ changed: false })
  expect(readdirSync(missing)).toEqual([RECORD])
  expect(recordOf(missing)).toEqual(RAN)
  await expect(migrateProfilePatch(parent)).resolves.toEqual({ changed: false })
  expect(existsSync(join(parent, 'cordis.patch.yml'))).toBe(false)
  expect(recordOf(parent)).toEqual(RAN)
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
    expect(recordOf(root)).toEqual(RAN)
    await expect(migrateProfilePatch(root, () => 43)).resolves.toEqual({ changed: false })
    expect(backups(root)).toEqual(['cordis.patch.yml.bak-42'])
  })

  it('is removed once per profile: an empty list saved after that run stays', async () => {
    const root = profile(CLEARED)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toMatchObject({ changed: true })
    // Discover's source editor writes the person's empty list again; the account model list is still always removed.
    const saved = `${CLEARED}- id: llm-deepseek-account\n  config:\n    models: []\n`
    writeFileSync(join(root, 'cordis.patch.yml'), saved)
    await expect(migrateProfilePatch(root, () => 2)).resolves.toEqual({
      changed: true, backup: join(root, 'cordis.patch.yml.bak-2'), removed: ['llm-deepseek-account config.models'],
    })
    expect(patchOf(root)).toBe(CLEARED)
    await expect(migrateProfilePatch(root, () => 3)).resolves.toEqual({ changed: false })
    expect(patchOf(root)).toBe(CLEARED)
    expect(recordOf(root)).toEqual(RAN)
  })

  it('is recorded as done on a profile without such a row', async () => {
    const root = profile(`${HEADER}- id: ui-theme\n  config:\n    preference: dark\n`)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toEqual({ changed: false })
    expect(recordOf(root)).toEqual(RAN)
    expect(backups(root)).toEqual([])
    writeFileSync(join(root, 'cordis.patch.yml'), CLEARED)
    await expect(migrateProfilePatch(root, () => 2)).resolves.toEqual({ changed: false })
    expect(patchOf(root)).toBe(CLEARED)
  })

  it('keeps the patch edit and reports a record it could not write, then runs again at the next start', async () => {
    const real = vi.mocked(writeFileAtomic).getMockImplementation()!
    vi.mocked(writeFileAtomic).mockImplementation(async (path, data, options) => {
      if (path.endsWith(RECORD)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      await real(path, data, options)
    })
    onTestFinished(() => { vi.mocked(writeFileAtomic).mockImplementation(real) })
    const root = profile(CLEARED)
    const result = await migrateProfilePatch(root, () => 9)
    expect(result).toMatchObject({ changed: true, removed: ['plugin-market config.indexes'] })
    expect(result.recordProblem).toBe(`${join(root, RECORD)} was not written: EACCES: permission denied`)
    expect(patchOf(root)).toBe(`${HEADER}[]\n`)
    expect(recordOf(root)).toBeUndefined()
    vi.mocked(writeFileAtomic).mockImplementation(real)
    writeFileSync(join(root, 'cordis.patch.yml'), CLEARED)
    await expect(migrateProfilePatch(root, () => 10)).resolves.toMatchObject({ changed: true, removed: ['plugin-market config.indexes'] })
    expect(recordOf(root)).toEqual(RAN)
  })

  it('is skipped while the record cannot be read, which stays as it is', async () => {
    for (const record of ['{', '{"version":2,"done":[]}\n', '{"version":1,"done":[1]}\n']) {
      const root = profile(`${CLEARED}- id: llm-deepseek-account\n  config:\n    models: []\n`)
      writeFileSync(join(root, RECORD), record)
      const result = await migrateProfilePatch(root, () => 1)
      expect(result).toMatchObject({ changed: true, removed: ['llm-deepseek-account config.models'] })
      expect(result.recordProblem).toContain(join(root, RECORD))
      expect(patchOf(root)).toBe(CLEARED)
      expect(readFileSync(join(root, RECORD), 'utf8')).toBe(record)
    }
  })

  it('records nothing while the patch does not parse as a patch list', async () => {
    for (const patch of ['id: plugin-market\nconfig:\n  indexes: []\n', '- id: plugin-market\n  config:\n    indexes: [\n']) {
      const root = profile(patch)
      await expect(migrateProfilePatch(root)).resolves.toEqual({ changed: false })
      expect(recordOf(root)).toBeUndefined()
    }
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

// Review of #43: dsh 0.2.3 loads profile patches with a stricter YAML reader (an unknown tag or an alias without its
// anchor fails the load, and `<<` no longer merges). Whatever the Host then does with such a patch, this migration
// neither fails nor makes it worse.
describe('patches the stricter YAML loading of dsh 0.2.3 refuses or reads differently', () => {
  it('leaves a patch with an alias to a missing anchor exactly as written, records nothing and does not throw', async () => {
    const patch = '- id: plugin-market\n  config:\n    indexes: []\n- id: ui-theme\n  config: *missing\n'
    const root = profile(patch)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toEqual({ changed: false })
    expect(patchOf(root)).toBe(patch)
    expect(backups(root)).toEqual([])
    expect(recordOf(root)).toBeUndefined()
  })

  it('keeps a value with an unknown tag verbatim while it removes what it removes elsewhere', async () => {
    const patch = '- id: plugin-market\n  config:\n    indexes: []\n- id: ui-theme\n  config:\n    preference: !custom dark\n'
    const root = profile(patch)
    const result = await migrateProfilePatch(root, () => 1)
    expect(patchOf(root)).toContain('preference: !custom dark')
    expect(result.changed ? patchOf(root) : patch).not.toContain('indexes: []')
  })

  it('reads a merge key as written: it neither follows nor drops it, and never removes a row an alias refers to', async () => {
    const patch = [
      '- &market',
      '  id: plugin-market',
      '  config:',
      '    indexes: []',
      '- id: ui-theme',
      '  config:',
      '    <<: *market',
      '    preference: system',
      '',
    ].join('\n')
    const root = profile(patch)
    await expect(migrateProfilePatch(root, () => 1)).resolves.toMatchObject({ changed: false })
    expect(patchOf(root)).toBe(patch)
  })
})
