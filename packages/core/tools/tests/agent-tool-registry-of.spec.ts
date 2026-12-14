/** `AgentToolRegistry.registryOf()`: the registry a replacement of a per-Agent definition follows. */
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as NativeRoot from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry, agentToolView } from '@deepseek-ai/dsh-tools/pipeline'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function tool(name: string): ToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value as string }] },
    execute: (): Promise<string> => Promise.resolve(`ran:${name}`),
  }
}

describe('AgentToolRegistry.registryOf', () => {
  it('selects the same live per-Agent entry for listing and dispatch without inventing a preset selection', () => {
    const a = { session: {} }
    const entry = tool('selected')
    const scoped = agentToolView(entry.name, viewer => viewer === a ? entry : undefined)
    expect(scoped.getAll()).toEqual([])
    expect(scoped.getAll({})).toEqual([])
    expect(scoped.get('other', a)).toBeUndefined()
    expect(scoped.getAll(a)).toEqual([entry])
    expect(scoped.get(entry.name, a)).toBe(entry)
    expect(() => agentToolView('other', () => entry).getAll()).toThrow('expected a definition')
  })

  it('names the registry holding a definition while it is registered there', () => {
    const offers = new AgentToolRegistry()
    const media = tool('read_media')
    expect(AgentToolRegistry.registryOf(media)).toBeUndefined()
    const dispose = offers.register(media)
    expect(AgentToolRegistry.registryOf(media)).toBe(offers)
    // A copy with the same name is a different definition, held by no registry.
    expect(AgentToolRegistry.registryOf({ ...media })).toBeUndefined()
    dispose()
    expect(AgentToolRegistry.registryOf(media)).toBeUndefined()
    // The disposer stays exact when called again.
    dispose()
    expect(offers.get('read_media')).toBeUndefined()
  })

  it('keeps the later registry when a definition moves between registries', () => {
    const first = new AgentToolRegistry()
    const second = new AgentToolRegistry()
    const media = tool('read_media')
    const disposeFirst = first.register(media)
    const disposeSecond = second.register(media)
    expect(AgentToolRegistry.registryOf(media)).toBe(second)
    disposeFirst()
    expect(AgentToolRegistry.registryOf(media)).toBe(second)
    disposeSecond()
    expect(AgentToolRegistry.registryOf(media)).toBeUndefined()
  })

  it('lets a replacement in an Agent scope follow the original\'s per-Agent offer', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeRoot)
    const offers = new AgentToolRegistry()
    const original = tool('read_media')
    offers.register(original)
    ctx.tools.include(offers)
    const agent = { id: brandString<SessionId>('replaced') } as Agent
    let scope!: Scope
    await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) }, { inject: ['tools', 'systemPrompt'] }))

    const replacement = { ...original, execute: (): Promise<string> => Promise.resolve('confined') }
    const registry = AgentToolRegistry.registryOf(original)
    if (registry === undefined) throw new Error('the original is not held by an Agent tool registry')
    const offered = (scopeKey: object | undefined): boolean =>
      scopeKey === undefined || registry.get(original.name, scopeKey) === original
    scope.ctx.tools.include({
      get: (name, scopeKey) => (name === replacement.name && offered(scopeKey) ? replacement : undefined),
      getAll: scopeKey => (offered(scopeKey) ? [replacement] : []),
    })

    expect(ctx.tools.get('read_media', agent)).toBeUndefined()
    offers.set(agent, ['read_media'])
    expect(ctx.tools.get('read_media', agent)).toBe(replacement)
    expect(ctx.tools.get('read_media')).toBe(original)
    offers.set(agent, [])
    expect(ctx.tools.getAll(agent).map(entry => entry.name)).not.toContain('read_media')
  })
})
