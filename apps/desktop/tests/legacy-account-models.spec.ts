import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { removeLegacyAccountModels } from '../src/legacy-account-models.ts'

const roots: string[] = []
function profile(patch?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'desktop-legacy-account-models-'))
  roots.push(root)
  writeFileSync(join(root, 'package.json'), '{}\n')
  if (patch !== undefined) writeFileSync(join(root, 'cordis.patch.yml'), patch)
  return root
}
const patchOf = (root: string): string => readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const backups = (root: string): string[] => readdirSync(root).filter(name => name.startsWith('cordis.patch.yml.bak-'))

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// The shape the earlier Models page saved, followed by an unrelated row.
const SAVED = `# Your patch layer for this dsh profile.
- id: ui-theme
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
    indexes: []
`

it('removes a saved account model list together with the row it leaves empty, keeping a backup', async () => {
  const root = profile(SAVED)
  const result = await removeLegacyAccountModels(root, () => 1234)
  expect(result).toEqual({ changed: true, backup: join(root, 'cordis.patch.yml.bak-1234') })
  expect(readFileSync(join(root, 'cordis.patch.yml.bak-1234'), 'utf8')).toBe(SAVED)
  expect(patchOf(root)).toBe(`# Your patch layer for this dsh profile.
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: system
- id: plugin-market
  name: "@deepseek-ai/dsh-plugin-market"
  config:
    indexes: []
`)
  expect(existsSync(join(root, 'package.json.lock'))).toBe(false)
  await expect(removeLegacyAccountModels(root, () => 5678)).resolves.toEqual({ changed: false })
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
  await expect(removeLegacyAccountModels(root, () => 1)).resolves.toMatchObject({ changed: true })
  expect(patchOf(root)).toBe(`- id: llm-deepseek-account
  disabled: true
  config:
    modelsTimeoutMs: 7000
    baseURL: !!js process.env.ACCOUNT_URL
`)
})

it('leaves patches without a saved account model list untouched', async () => {
  const cases = [
    undefined,
    '[]\n',
    '- id: ui-theme\n  config:\n    preference: dark\n',
    '- id: llm-deepseek-account\n  config:\n    modelOverrides:\n      deepseek-flash:\n        contextWindow: 9\n',
    '- insert:\n    - id: llm-deepseek-account\n      config:\n        models: []\n',
    '- id: llm-deepseek-account\n  insert:\n    - id: child\n  config:\n    models: []\n',
    '- id: llm-deepseek-account\n  config: !!js ({ models: [] })\n',
    'id: llm-deepseek-account\nconfig:\n  models: []\n',
    '- id: llm-deepseek-account\n  config:\n    models: [\n',
  ]
  for (const patch of cases) {
    const root = profile(patch)
    await expect(removeLegacyAccountModels(root)).resolves.toEqual({ changed: false })
    if (patch === undefined) expect(existsSync(join(root, 'cordis.patch.yml'))).toBe(false)
    else expect(patchOf(root)).toBe(patch)
    expect(backups(root)).toEqual([])
  }
})

it('reports a missing profile directory as unchanged', async () => {
  await expect(removeLegacyAccountModels(join(tmpdir(), `desktop-legacy-account-models-missing-${process.pid}`))).resolves.toEqual({ changed: false })
})
