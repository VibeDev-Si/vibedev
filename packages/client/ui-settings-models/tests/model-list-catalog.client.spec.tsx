// @vitest-environment jsdom
/** Catalog reads preserve draft ownership and discard responses for a previous provider. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelListEditor } from '../src/client/ModelListEditor.tsx'
import type { ModelDiscoveryOutcome, ModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

function operations(discoverModels: ModelsOperations['discoverModels']): ModelsOperations {
  return {
    discoverModels,
    storeCredential: vi.fn(),
    removeCredential: vi.fn(),
    writeSettings: vi.fn(),
  }
}

it('ignores a late catalog response after the provider changes', async () => {
  const oldCatalog = Promise.withResolvers<ModelDiscoveryOutcome>()
  const newCatalog = Promise.withResolvers<ModelDiscoveryOutcome>()
  const actions = operations(vi.fn()
    .mockReturnValueOnce(oldCatalog.promise)
    .mockReturnValueOnce(newCatalog.promise))
  const onChange = vi.fn()
  const props = {
    models: [{ id: 'm' }], onChange, operations: actions,
    disabled: false, attempt: 0, t: (key: keyof typeof en) => en[key], onBusyChange: () => {},
  }
  const { rerender } = render(<ModelListEditor {...props} catalogProvider="old" probe={{ settingsNs: 'llm-pi-ai', provider: 'old' }} />)
  fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: en.modelInputImage }).disabled).toBe(true)
  rerender(<ModelListEditor {...props} catalogProvider="new" probe={{ settingsNs: 'llm-pi-ai', provider: 'new' }} />)
  await act(async () => { newCatalog.resolve({ kind: 'found', models: [{ id: 'm', inputModalities: ['text', 'image'] }] }) })
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: en.modelInputImage }).checked).toBe(true)
  await act(async () => { oldCatalog.resolve({ kind: 'found', models: [{ id: 'm', inputModalities: ['text'] }] }) })
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: en.modelInputImage }).checked).toBe(true)
  expect(onChange).not.toHaveBeenCalled()
})

it('previews exact catalog presets but only writes them when the user chooses custom levels', async () => {
  const exact = { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' }
  const discover = vi.fn<ModelsOperations['discoverModels']>().mockResolvedValue({
    kind: 'found', models: [
      { id: 'gpt-5.4', reasoningPreset: { source: 'catalog', efforts: exact } },
      { id: 'gpt-4o', reasoningPreset: { source: 'catalog', efforts: false } },
    ],
  })
  const actions = operations(discover)
  const onChange = vi.fn()
  render(<ModelListEditor
    models={[{ id: 'gpt-5.4' }, { id: 'gpt-4o' }]} onChange={onChange} catalogProvider="openai"
    probe={{ settingsNs: 'llm-pi-ai', provider: 'openai', api: 'openai-responses' }}
    reasoningLevels={['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']}
    operations={actions} disabled={false} attempt={0} t={key => en[key]} onBusyChange={() => {}}
  />)
  for (const position of [1, 2]) fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} ${position}` }))
  await screen.findByText(en.modelReasoningCatalogLevels.replace('{levels}', Object.keys(exact).join(', ')))
  expect(screen.getByText(en.modelReasoningCatalogNone)).toBeTruthy()
  expect(discover).toHaveBeenCalledWith('llm-pi-ai', { provider: 'openai', api: 'openai-responses' })
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.change(screen.getByRole('combobox', { name: `${en.modelReasoning} 1` }), { target: { value: 'custom' } })
  expect(onChange).toHaveBeenCalledExactlyOnceWith([{ id: 'gpt-5.4', reasoningEfforts: exact }, { id: 'gpt-4o' }])
})

it('does not apply a catalog mapping from a different protocol to the same model id', async () => {
  const first = Promise.withResolvers<ModelDiscoveryOutcome>()
  const second = Promise.withResolvers<ModelDiscoveryOutcome>()
  const actions = operations(vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise))
  const onChange = vi.fn()
  const props = {
    models: [{ id: 'model' }], onChange, catalogProvider: 'vendor', reasoningLevels: ['low', 'high', 'max'],
    operations: actions, disabled: false, attempt: 0, t: (key: keyof typeof en) => en[key], onBusyChange: () => {},
  }
  const target = (api: string) => ({ settingsNs: 'llm-pi-ai', provider: 'vendor', api })
  const { rerender } = render(<ModelListEditor {...props} probe={target('openai-responses')} />)
  rerender(<ModelListEditor {...props} probe={target('anthropic-messages')} />)
  await act(async () => { second.resolve({ kind: 'found', models: [{ id: 'model' }] }) })
  await act(async () => { first.resolve({ kind: 'found', models: [{ id: 'model', reasoningPreset: { source: 'catalog', efforts: { max: 'ultra' } } }] }) })
  fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
  fireEvent.change(screen.getByRole('combobox', { name: `${en.modelReasoning} 1` }), { target: { value: 'custom' } })
  expect(onChange).toHaveBeenCalledExactlyOnceWith([{ id: 'model', reasoningEfforts: {} }])
})

it('discards an endpoint listing that arrives after the user switches protocols', async () => {
  const listing = Promise.withResolvers<ModelDiscoveryOutcome>()
  const onChange = vi.fn()
  const props = {
    models: [], onChange, operations: operations(() => listing.promise),
    disabled: false, attempt: 0, t: (key: keyof typeof en) => en[key], onBusyChange: () => {},
  }
  const probe = (api: string) => ({ settingsNs: 'llm-pi-ai', baseURL: 'https://relay.example', api })
  const { rerender } = render(<ModelListEditor {...props} probe={probe('openai-completions')} />)
  fireEvent.click(screen.getByRole('button', { name: en.fetchModels }))
  rerender(<ModelListEditor {...props} probe={probe('openai-responses')} />)
  await act(async () => { listing.resolve({ kind: 'found', models: [{ id: 'stale', reasoningPreset: { source: 'endpoint', efforts: { high: 'strong' } } }] }) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(onChange).not.toHaveBeenCalled()
})

it('uses provider input defaults for a model absent from the installed catalog', async () => {
  const onChange = vi.fn()
  render(<ModelListEditor
    models={[{ id: 'custom' }]} onChange={onChange} defaultInput={['image']} catalogProvider="openai"
    probe={{ settingsNs: 'llm-pi-ai', provider: 'openai' }} disabled={false} attempt={0} t={key => en[key]} onBusyChange={() => {}}
    operations={operations(() => Promise.resolve({ kind: 'found', models: [] }))}
  />)
  fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
  const text = screen.getByRole<HTMLInputElement>('checkbox', { name: en.modelInputText })
  await waitFor(() => { expect(text.disabled).toBe(false) })
  expect(text.checked).toBe(false)
  fireEvent.click(text)
  expect(onChange).toHaveBeenCalledWith([{ id: 'custom', input: ['text', 'image'] }])
})

it('inherits catalog inputs once an incomplete draft has a model id', async () => {
  const onChange = vi.fn()
  const props = {
    onChange, catalogProvider: 'openai',
    probe: { settingsNs: 'llm-pi-ai', provider: 'openai' },
    disabled: false, attempt: 0, t: (key: keyof typeof en) => en[key], onBusyChange: () => {},
    operations: operations(() => Promise.resolve({
      kind: 'found', models: [{ id: 'vision', inputModalities: ['text', 'image'] }],
    })),
  }
  const { rerender } = render(<ModelListEditor {...props} models={[{}]} />)
  fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
  const image = screen.getByRole<HTMLInputElement>('checkbox', { name: en.modelInputImage })
  await waitFor(() => { expect(image.disabled).toBe(false) })
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: en.modelInputText }).checked).toBe(true)
  expect(image.checked).toBe(false)
  expect(onChange).not.toHaveBeenCalled()

  const id = screen.getByLabelText<HTMLInputElement>(`${en.modelId} 1`)
  expect(id.value).toBe('')
  fireEvent.change(id, { target: { value: 'vision' } })
  expect(onChange).toHaveBeenCalledExactlyOnceWith([{ id: 'vision' }])
  rerender(<ModelListEditor {...props} models={[{ id: 'vision' }]} />)
  expect(image.checked).toBe(true)
  expect(onChange).toHaveBeenCalledTimes(1)
})

it('restores inherited image input after a failed catalog read is retried manually', async () => {
  const discover = vi.fn<ModelsOperations['discoverModels']>()
    .mockResolvedValueOnce({ kind: 'refused', message: 'Catalog unavailable' })
    .mockResolvedValueOnce({ kind: 'found', models: [{ id: 'vision', inputModalities: ['text', 'image'] }] })
  const onChange = vi.fn()
  render(<ModelListEditor
    models={[{ id: 'vision' }]} onChange={onChange} catalogProvider="openai"
    probe={{ settingsNs: 'llm-pi-ai', provider: 'openai' }} disabled={false} attempt={0} t={key => en[key]} onBusyChange={() => {}}
    operations={operations(discover)}
  />)
  await screen.findByText('Catalog unavailable')
  fireEvent.click(screen.getByRole('button', { name: `${en.modelAdvanced} 1` }))
  const image = screen.getByRole<HTMLInputElement>('checkbox', { name: en.modelInputImage })
  expect(image.checked).toBe(false)

  fireEvent.click(screen.getByRole('button', { name: en.fetchModels }))
  const picker = await screen.findByRole('dialog', { name: en.fetchTitle })
  fireEvent.click(within(picker).getByRole('button', { name: en.cancel }))
  expect(image.checked).toBe(true)
  expect(screen.queryByText('Catalog unavailable')).toBeNull()
  expect(discover).toHaveBeenCalledTimes(2)
  expect(onChange).not.toHaveBeenCalled()
})
