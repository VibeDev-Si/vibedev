// @vitest-environment jsdom
/** Reasoning levels of pi-ai models: echo, level rows, API values, refusals, and placement. */
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeepSeekModelDraft } from '../src/client/DeepSeekModelsEditor.tsx'
import { validateDeepSeekModels } from '../src/client/DeepSeekModelsEditor.tsx'
import { ModelListEditor } from '../src/client/ModelListEditor.tsx'
import { ModelReasoningEfforts, validateReasoningEfforts } from '../src/client/ModelReasoningEfforts.tsx'
import type { ModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: keyof typeof en): string => en[key]
/** The levels llm-pi-ai's schema lists today. */
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Render the controlled group over local state, reporting every write. */
function renderGroup(initial: DeepSeekModelDraft, options: { disabled?: boolean; levels?: readonly string[]; protocol?: string } = {}) {
  const writes: DeepSeekModelDraft[] = []
  function Harness() {
    const [model, setModel] = useState(initial)
    return (
      <ModelReasoningEfforts
        model={model} levels={options.levels ?? LEVELS} protocol={options.protocol}
        position={1} disabled={options.disabled ?? false} t={t}
        onChange={(next) => { writes.push(next); setModel(next) }}
      />
    )
  }
  render(<Harness />)
  return { writes, efforts: () => writes.at(-1)?.['reasoningEfforts'] }
}

const mode = () => screen.getByRole<HTMLSelectElement>('combobox', { name: `${en.modelReasoning} 1` })
const levels = () => screen.queryAllByRole<HTMLSelectElement>('combobox')
  .filter(select => select.getAttribute('aria-label')?.startsWith(`${en.modelReasoningLevel} `))
  .map(select => select.value)
const select = (row: number) => screen.getByRole<HTMLSelectElement>('combobox', { name: `${en.modelReasoningLevel} ${String(row)}` })
const value = (level: string) => screen.getByRole<HTMLInputElement>('textbox', { name: `${level} ${en.modelReasoningValue}` })
const remove = (level: string) => screen.getByRole<HTMLButtonElement>('button', { name: `${en.modelReasoningRemove} ${level}` })
const add = () => screen.getByRole<HTMLSelectElement>('combobox', { name: en.modelReasoningAdd })
const addLevel = (level: string) => fireEvent.change(add(), { target: { value: level } })
const entriesOf = (efforts: unknown) => Object.entries(efforts as object)

describe('ModelReasoningEfforts', () => {
  it.each([
    ['absent', { id: 'chat' }],
    ['false', { id: 'chat', reasoningEfforts: false }],
  ])('shows a model whose field is %s without writing', (label, model) => {
    const { writes } = renderGroup(model)
    expect(mode().value).toBe(label === 'false' ? 'off' : 'default')
    expect(levels()).toEqual([])
    expect(writes).toEqual([])
  })

  it('echoes stored levels in their stored order with their API values', () => {
    renderGroup({ id: 'gateway', reasoningEfforts: { off: null, max: 'ultra', high: 'high' } })
    expect(mode().value).toBe('custom')
    expect(screen.getByRole('button', { name: en.modelReasoningHelp })).toBeTruthy()
    expect(levels()).toEqual(['off', 'max', 'high'])
    expect(value('off').value).toBe('')
    expect(value('off').placeholder).toBe(en.modelReasoningOffValuePlaceholder)
    expect(value('off').disabled).toBe(false)
    expect(value('max').value).toBe('ultra')
    expect(value('high').value).toBe('high')
    // Each select offers its own level and the levels no other row uses.
    expect([...select(3).options].map(option => option.value)).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh'])
    expect(screen.queryByText(en.modelReasoningValueRequired)).toBeNull()
  })

  it('enters custom mode with an empty map while keeping other fields', () => {
    const { writes } = renderGroup({ id: 'chat', contextWindow: 131072, compat: { supportsDeveloperRole: false } })
    fireEvent.change(mode(), { target: { value: 'custom' } })
    expect(writes.at(-1)).toEqual({
      id: 'chat', contextWindow: 131072, compat: { supportsDeveloperRole: false }, reasoningEfforts: {},
    })
    expect(levels()).toEqual([])
    addLevel('high')
    expect(writes.at(-1)).toEqual({
      id: 'chat', contextWindow: 131072, compat: { supportsDeveloperRole: false }, reasoningEfforts: { high: 'high' },
    })
  })

  it('distinguishes default, explicit off, and custom modes', () => {
    const { writes } = renderGroup({ id: 'chat', reasoningEfforts: { off: 'none', high: 'deep' } })
    expect(mode().value).toBe('custom')
    fireEvent.change(mode(), { target: { value: 'off' } })
    expect(writes[0]).toEqual({ id: 'chat', reasoningEfforts: false })
    expect(mode().value).toBe('off')
    fireEvent.change(mode(), { target: { value: 'custom' } })
    expect(writes[1]).toEqual({ id: 'chat', reasoningEfforts: {} })
    fireEvent.change(mode(), { target: { value: 'default' } })
    expect(writes[2]).toEqual({ id: 'chat' })
  })

  it('appends only the unused levels the user chooses and preserves existing values', () => {
    const { efforts } = renderGroup({ id: 'chat', reasoningEfforts: { low: 'low', max: 'max' } })
    expect([...add().options].map(option => option.value)).toEqual(['', 'off', 'minimal', 'medium', 'high', 'xhigh'])
    addLevel('off')
    expect(levels()).toEqual(['low', 'max', 'off'])
    expect(entriesOf(efforts())).toEqual([['low', 'low'], ['max', 'max'], ['off', null]])
    addLevel('minimal')
    expect(levels()).toEqual(['low', 'max', 'off', 'minimal'])
    expect(entriesOf(efforts())).toEqual([['low', 'low'], ['max', 'max'], ['off', null], ['minimal', 'minimal']])
  })

  it('stops adding once every level has a row', () => {
    renderGroup({ id: 'chat', reasoningEfforts: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } })
    addLevel('max')
    expect(levels()).toHaveLength(7)
    expect(add().disabled).toBe(true)
  })

  it('changes a level in place, carrying a custom value only between thinking levels', () => {
    const { efforts } = renderGroup({ id: 'chat', reasoningEfforts: { low: 'low', high: 'deep', max: 'max' } })
    fireEvent.change(select(1), { target: { value: 'xhigh' } })
    expect(levels()).toEqual(['xhigh', 'high', 'max'])
    expect(entriesOf(efforts())).toEqual([['xhigh', 'xhigh'], ['high', 'deep'], ['max', 'max']])
    fireEvent.change(select(2), { target: { value: 'medium' } })
    expect(entriesOf(efforts())).toEqual([['xhigh', 'xhigh'], ['medium', 'deep'], ['max', 'max']])
    fireEvent.change(select(2), { target: { value: 'off' } })
    expect(entriesOf(efforts())).toEqual([['xhigh', 'xhigh'], ['off', null], ['max', 'max']])
    fireEvent.change(select(2), { target: { value: 'low' } })
    expect(entriesOf(efforts())).toEqual([['xhigh', 'xhigh'], ['low', 'low'], ['max', 'max']])
  })

  it('edits API values, storing the level name for a cleared field and showing it once the field is left', () => {
    const { efforts } = renderGroup({ id: 'gateway', reasoningEfforts: { off: 'none', high: 'high' } })
    expect(value('off').value).toBe('none')
    fireEvent.change(value('high'), { target: { value: ' deep ' } })
    expect(efforts()).toEqual({ off: 'none', high: 'deep' })
    fireEvent.change(value('high'), { target: { value: '' } })
    expect(value('high').value).toBe('')
    expect(efforts()).toEqual({ off: 'none', high: 'high' })
    fireEvent.blur(value('high'))
    expect(value('high').value).toBe('high')
  })

  it('allows a protocol-specific raw value for Off', () => {
    const { efforts } = renderGroup({ id: 'gateway', reasoningEfforts: { off: 'none', high: 'high' } })
    expect(value('off').value).toBe('none')
    expect(value('off').disabled).toBe(false)
    fireEvent.change(value('off'), { target: { value: 'disable' } })
    expect(efforts()).toEqual({ off: 'disable', high: 'high' })
    fireEvent.change(value('off'), { target: { value: '' } })
    expect(efforts()).toEqual({ off: null, high: 'high' })
  })

  it('offers only the model’s declared defaults and removes one with its level', () => {
    const { writes } = renderGroup({ id: 'model', reasoningEfforts: { off: 'none', high: 'deep', max: 'ultra' } })
    const fallback = screen.getByRole<HTMLSelectElement>('combobox', { name: `${en.modelReasoningDefault} 1` })
    expect([...fallback.options].map(option => option.value)).toEqual(['', 'off', 'high', 'max'])
    fireEvent.change(fallback, { target: { value: 'off' } })
    expect(writes.at(-1)?.['defaultReasoningEffort']).toBe('off')
    fireEvent.change(fallback, { target: { value: '' } })
    expect(writes.at(-1)).not.toHaveProperty('defaultReasoningEffort')
    fireEvent.change(fallback, { target: { value: 'max' } })
    fireEvent.click(remove('max'))
    expect(writes.at(-1)).toEqual({ id: 'model', reasoningEfforts: { off: 'none', high: 'deep' } })
    fireEvent.change(fallback, { target: { value: 'high' } })
    fireEvent.change(mode(), { target: { value: 'off' } })
    expect(writes.at(-1)).toEqual({ id: 'model', reasoningEfforts: false })
  })

  it('shows and lets the user repair an invalid stored default instead of rewriting on load', () => {
    const initial = { id: 'model', defaultReasoningEffort: 'max', reasoningEfforts: { high: 'deep' } }
    const { writes } = renderGroup(initial)
    expect(validateReasoningEfforts([initial])).toEqual({ index: 0, key: 'modelReasoningInvalidDefault' })
    const fallback = screen.getByRole<HTMLSelectElement>('combobox', { name: `${en.modelReasoningDefault} 1` })
    expect(fallback.value).toBe('max')
    expect(writes).toEqual([])
    fireEvent.change(fallback, { target: { value: 'high' } })
    expect(writes.at(-1)).toEqual({ ...initial, defaultReasoningEffort: 'high' })
  })

  it('describes Anthropic budget dispatch without changing older manual settings', () => {
    const { writes } = renderGroup({ id: 'budget-model', compat: { forceAdaptiveThinking: false }, reasoningEfforts: { off: null, high: 'deep' } }, { protocol: 'anthropic-messages' })
    expect(screen.getByText(en.modelReasoningAnthropic)).toBeTruthy()
    expect(value('off').disabled).toBe(true)
    expect(value('high').value).toBe('deep')
    expect(writes).toEqual([])
  })

  it('edits the Off value, storing no value for a cleared field', () => {
    const { efforts } = renderGroup({ id: 'gateway', reasoningEfforts: { off: null, high: 'high' } })
    fireEvent.change(value('off'), { target: { value: ' none ' } })
    expect(efforts()).toEqual({ off: 'none', high: 'high' })
    fireEvent.change(value('off'), { target: { value: '' } })
    expect(efforts()).toEqual({ off: null, high: 'high' })
    fireEvent.blur(value('off'))
    expect(value('off').value).toBe('')
    expect(value('off').getAttribute('aria-invalid')).toBe('false')
  })

  it.each([
    ['a level besides off without a value', { off: null, high: null }, 'high'],
    ['an empty value', { off: null, high: '' }, 'high'],
    ['an empty off value', { off: '', high: 'high' }, 'off'],
  ])('flags %s that the adapter refuses', (_label, stored, level) => {
    renderGroup({ id: 'chat', reasoningEfforts: stored })
    expect(value(level).getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText(en.modelReasoningValueRequired)).toBeTruthy()
  })

  it('repairs a refused value with the level name once its field is left', () => {
    const { efforts } = renderGroup({ id: 'chat', reasoningEfforts: { off: null, high: null } })
    expect(value('high').value).toBe('')
    fireEvent.focus(value('high'))
    fireEvent.blur(value('high'))
    expect(efforts()).toEqual({ off: null, high: 'high' })
    expect(value('high').getAttribute('aria-invalid')).toBe('false')
    expect(screen.queryByText(en.modelReasoningValueRequired)).toBeNull()
  })

  it('repairs an empty Off value by removing it once its field is left', () => {
    const { efforts } = renderGroup({ id: 'chat', reasoningEfforts: { off: '', high: 'high' } })
    fireEvent.focus(value('off'))
    fireEvent.blur(value('off'))
    expect(efforts()).toEqual({ off: null, high: 'high' })
    expect(screen.queryByText(en.modelReasoningValueRequired)).toBeNull()
  })

  it('leaves an accepted value alone when its field is left', () => {
    const { writes } = renderGroup({ id: 'chat', reasoningEfforts: { high: 'deep' } })
    fireEvent.blur(value('high'))
    expect(writes).toEqual([])
  })

  it('shows a valueless field as custom with no levels, which the adapter refuses', () => {
    const { writes } = renderGroup({ id: 'chat', reasoningEfforts: null })
    expect(mode().value).toBe('custom')
    expect(levels()).toEqual([])
    expect(screen.getByText(en.modelReasoningNeedsLevel)).toBeTruthy()
    addLevel('off')
    expect(writes.at(-1)).toEqual({ id: 'chat', reasoningEfforts: { off: null } })
  })

  it('deletes a row and requires a level besides off', () => {
    const { efforts } = renderGroup({ id: 'chat', reasoningEfforts: { off: null, high: 'high' } })
    expect(screen.queryByText(en.modelReasoningNeedsLevel)).toBeNull()
    fireEvent.click(remove('high'))
    expect(levels()).toEqual(['off'])
    expect(efforts()).toEqual({ off: null })
    expect(screen.getByText(en.modelReasoningNeedsLevel)).toBeTruthy()
    fireEvent.click(remove('off'))
    expect(levels()).toEqual([])
    expect(efforts()).toEqual({})
  })

  it('offers the schema levels without seeding a declaration', () => {
    const { efforts } = renderGroup({ id: 'gateway' }, { levels: ['off', 'low', 'high', 'ultra'] })
    fireEvent.change(mode(), { target: { value: 'custom' } })
    expect(entriesOf(efforts())).toEqual([])
    expect([...add().options].map(option => option.value)).toEqual(['', 'off', 'low', 'high', 'ultra'])
    for (const level of ['off', 'low', 'high', 'ultra']) addLevel(level)
    expect(levels()).toEqual(['off', 'low', 'high', 'ultra'])
    expect(add().disabled).toBe(true)
  })

  it('keeps a stored key the offered levels do not name', () => {
    const { efforts } = renderGroup({ id: 'gateway', reasoningEfforts: { turbo: 'turbo-x', high: 'high' } })
    expect(levels()).toEqual(['turbo', 'high'])
    expect([...select(1).options].map(option => option.value)).toEqual(['turbo', 'off', 'minimal', 'low', 'medium', 'xhigh', 'max'])
    fireEvent.change(value('high'), { target: { value: 'deep' } })
    expect(entriesOf(efforts())).toEqual([['turbo', 'turbo-x'], ['high', 'deep']])
  })

  it('disables every control while read-only or saving', () => {
    const { writes } = renderGroup({ id: 'chat', reasoningEfforts: { high: 'deep' } }, { disabled: true })
    expect(mode().disabled).toBe(true)
    expect(select(1).disabled).toBe(true)
    expect(value('high').disabled).toBe(true)
    expect(remove('high').disabled).toBe(true)
    expect(add().disabled).toBe(true)
    mode().click()
    remove('high').click()
    add().click()
    expect(writes).toEqual([])
  })
})

describe('Gemini API mappings', () => {
  const protocol = 'google-generative-ai'
  const mapped = (level: string) => screen.getByRole<HTMLSelectElement>('combobox', { name: `${level} ${en.modelReasoningValue}` })

  it('maps a user-selected level to a supported Gemini value without guessing the model capabilities', () => {
    const { efforts } = renderGroup({ id: 'gemini' }, { protocol })
    fireEvent.change(mode(), { target: { value: 'custom' } })
    expect(efforts()).toEqual({})
    addLevel('xhigh')
    expect(mapped('xhigh').value).toBe('xhigh')
    expect(mapped('xhigh').getAttribute('aria-invalid')).not.toBe('true')
    expect([...mapped('xhigh').options].filter(option => !option.disabled).map(option => option.value))
      .toEqual(['minimal', 'low', 'medium', 'high', 'xhigh'])
    fireEvent.change(mapped('xhigh'), { target: { value: 'high' } })
    addLevel('off')
    expect(efforts()).toEqual({ xhigh: 'high', off: null })
    expect(mapped('off').disabled).toBe(true)
    expect(screen.queryByText(en.modelReasoningLevelsOnly)).toBeNull()
  })

  it('keeps valid hand-written spellings when editing another row', () => {
    const { writes, efforts } = renderGroup({ id: 'gemini', reasoningEfforts: { high: 'LOW', low: 'high' } }, { protocol })
    expect(mapped('high').value).toBe('LOW')
    expect(writes).toEqual([])
    fireEvent.change(select(2), { target: { value: 'medium' } })
    expect(efforts()).toEqual({ high: 'LOW', medium: 'high' })
  })

  it('preserves an unsupported stored spelling until its owner repairs it', () => {
    const { writes, efforts } = renderGroup({ id: 'gemini', reasoningEfforts: { off: 'none', high: 'ultra' } }, { protocol })
    expect(mapped('high').value).toBe('ultra')
    expect(mapped('off').value).toBe('none')
    expect(writes).toEqual([])
    expect(screen.getByText(en.modelReasoningLevelsOnly)).toBeTruthy()
    fireEvent.change(mapped('off'), { target: { value: '' } })
    fireEvent.change(mapped('high'), { target: { value: 'medium' } })
    expect(efforts()).toEqual({ off: null, high: 'medium' })
    expect(screen.queryByText(en.modelReasoningLevelsOnly)).toBeNull()
  })

  it.each([
    [{ off: 'none', high: 'high' }],
    [{ high: 'ultra' }],
    [{ xhigh: 'ultra' }],
  ])('refuses an unsupported API value in %j', (stored) => {
    expect(validateReasoningEfforts([{ id: 'ok' }, { id: 'gemini', reasoningEfforts: stored }], protocol))
      .toEqual({ index: 1, key: 'modelReasoningLevelsOnly' })
  })

  it('accepts aliases to the four SDK values, including on budget-based models', () => {
    expect(validateReasoningEfforts([{ id: 'gemini-2.5-flash', reasoningEfforts: { off: null, xhigh: 'HIGH', high: 'low' } }], protocol))
      .toBeUndefined()
  })
})

describe('reasoning-level validation', () => {
  it.each([
    [{}],
    [null],
    [{ off: null }],
    [{ off: 'none' }],
  ])('refuses %j, which offers nothing beyond off', (stored) => {
    expect(validateReasoningEfforts([{ id: 'ok' }, { id: 'chat', reasoningEfforts: stored }]))
      .toEqual({ index: 1, key: 'modelReasoningNeedsLevel' })
  })

  it.each([
    [{ high: null }],
    [{ off: null, high: '' }],
    [{ off: '', high: 'high' }],
  ])('refuses %j, which holds a value the adapter rejects', (stored) => {
    expect(validateReasoningEfforts([{ id: 'chat', reasoningEfforts: stored }]))
      .toEqual({ index: 0, key: 'modelReasoningValueRequired' })
  })

  it.each([[undefined], [false], [{ high: 'high' }], [{ off: null, max: 'ultra' }]])('accepts %j', (stored) => {
    expect(validateReasoningEfforts([{ id: 'chat', reasoningEfforts: stored }])).toBeUndefined()
  })

  it('accepts an inherited model list', () => {
    expect(validateReasoningEfforts(undefined)).toBeUndefined()
  })

  it('stays out of the shared model checker that DeepSeek and catalog rows use', () => {
    expect(validateDeepSeekModels([{ id: 'chat', reasoningEfforts: { off: null } }])).toBeUndefined()
  })
})

describe('reasoning levels in the model list', () => {
  const operations: ModelsOperations = {
    discoverModels: () => Promise.resolve({ kind: 'found', models: [] }),
    storeCredential: vi.fn(),
    removeCredential: vi.fn(),
    writeSettings: vi.fn(),
  }

  /** Render the list over local state, reporting every write. */
  function renderList(initial: DeepSeekModelDraft[]) {
    const writes: DeepSeekModelDraft[][] = []
    function Harness() {
      const [models, setModels] = useState(initial)
      return (
        <ModelListEditor
          models={models} onChange={(next) => { writes.push(next); setModels(next) }} reasoningLevels={LEVELS}
          probe={{ settingsNs: 'llm-pi-ai' }} operations={operations} disabled={false} attempt={0} t={t} onBusyChange={() => {}}
        />
      )
    }
    render(<Harness />)
    return { writes }
  }

  it('edits a hand-declared route row', () => {
    const { writes } = renderList([{ id: 'my-reasoner' }])
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
    fireEvent.change(mode(), { target: { value: 'custom' } })
    addLevel('max')
    expect(writes.at(-1)).toEqual([{ id: 'my-reasoner', reasoningEfforts: { max: 'max' } }])
  })

  it('writes only the surviving model\'s own levels after the row above it is deleted', () => {
    const { writes } = renderList([{ id: 'a' }, { id: 'b' }])
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 2` }))
    const first = within(screen.getByRole('group', { name: `${en.modelReasoning} 1` }))
    fireEvent.change(mode(), { target: { value: 'custom' } })
    fireEvent.change(first.getByRole('combobox', { name: en.modelReasoningAdd }), { target: { value: 'high' } })
    fireEvent.change(first.getByRole('textbox', { name: `high ${en.modelReasoningValue}` }), { target: { value: 'deep' } })
    fireEvent.click(screen.getByRole('button', { name: `${en.removeModel} 1` }))
    expect(writes.at(-1)).toEqual([{ id: 'b' }])

    expect(mode().value).toBe('default')
    fireEvent.change(mode(), { target: { value: 'custom' } })
    addLevel('low')
    expect(writes.at(-1)).toEqual([{ id: 'b', reasoningEfforts: { low: 'low' } }])
  })

  it('edits a catalog route row', () => {
    const writes: DeepSeekModelDraft[][] = []
    render(<ModelListEditor
      models={[{ id: 'gpt-5' }]} onChange={(next) => { writes.push(next) }} catalogProvider="openai" reasoningLevels={LEVELS}
      probe={{ settingsNs: 'llm-pi-ai', provider: 'openai' }}
      operations={operations} disabled={false} attempt={0} t={t} onBusyChange={() => {}}
    />)
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
    fireEvent.change(mode(), { target: { value: 'custom' } })
    expect(writes.at(-1)).toEqual([{ id: 'gpt-5', reasoningEfforts: {} }])
  })

  it.each([
    ['without a level list', undefined],
    ['with an empty level list', []],
  ])('shows no reasoning control %s', (_label, reasoningLevels) => {
    render(<ModelListEditor
      models={[{ id: 'gpt-5' }]} onChange={vi.fn()} catalogProvider="openai" reasoningLevels={reasoningLevels}
      probe={{ settingsNs: 'llm-pi-ai', provider: 'openai' }}
      operations={operations} disabled={false} attempt={0} t={t} onBusyChange={() => {}}
    />)
    fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
    expect(screen.getByRole('group', { name: `${en.modelInputTypes} 1` })).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: `${en.modelReasoning} 1` })).toBeNull()
  })
})
