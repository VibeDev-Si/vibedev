/** Keep shared schema, prompt and identity drift visible beside Desktop-only features. */
import { expect, it } from 'vitest'
import { contextDifferences, type Inventory } from './fixtures/context-parity.ts'
import { assertPersona, assertSessionTool, sessionBinding } from './fixtures/vibedev-parity.ts'

function inventory(text: string): Inventory {
  return {
    tools: [{ name: 'run_code' }], sections: [{ name: 'tools:sdk', text }], contexts: [],
    skills: new Map(), messages: new Map(), requestTexts: [], hmr: false,
  }
}

it('isolates one exact Session binding without accepting missing or changed PTC declarations', () => {
  const shared = 'tools.read: (args: string) => Promise<string>'
  const compare = (value: string) => contextDifferences(inventory(shared), inventory(value))
  const binding = { kind: 'section', key: 'tools:sdk/session_send_message', side: 'desktop' }
  const changed = { kind: 'section', key: 'tools:sdk' }
  expect(compare(sessionBinding + shared)).toEqual([binding])
  expect(compare(sessionBinding)).toContainEqual(changed)
  expect(compare(sessionBinding + shared.replace('args: string', 'args: number'))).toContainEqual(changed)
  expect(compare(sessionBinding.replace('session_id: string', 'session_id: number') + shared)).toEqual([changed])
  expect(compare(sessionBinding + sessionBinding + shared)).toContainEqual(changed)
})

it('rejects missing or malformed native controls and one-sided identity drift', () => {
  expect(() => assertSessionTool([])).toThrow()
  expect(() => assertSessionTool([{ name: 'session_send_message' }])).toThrow()
  expect(() => assertPersona('desktop', 'chat', '该助手为DeepSeek，由深度求索公司创造。')).toThrow()
  expect(() => assertPersona('desktop', 'cordis', 'Another product')).toThrow()
})
