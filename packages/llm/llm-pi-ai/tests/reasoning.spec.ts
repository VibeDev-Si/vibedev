/** Reasoning controls in the serialized requests received from the real pi-ai and provider SDKs. */
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import * as PiAi from '../src/index.ts'
import { resolveProfiles } from '../src/config.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

afterEach(async () => {
  await closeMockServers()
  vi.unstubAllEnvs()
})

/** Only the HTTP endpoint and credential are fixtures; a refusal avoids needing four response-stream fixtures. */
async function gateway(profile: PiAi.PiAiProviderProfile, suffix = '/relay', provider = 'private-relay') {
  const server = await mockServer([])
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  vi.stubEnv('PI_REASONING_KEY', 'fixture-key')
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: { [provider]: { apiKeyEnv: 'PI_REASONING_KEY', baseURL: server.url + suffix, ...profile } } })
  const request = async (model: string, level?: string): Promise<unknown> => {
    const n = server.requests.length
    await assemble(ctx, {
      provider, model, messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })],
      ...level === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(level) },
    })
    expect(server.requests).toHaveLength(n + 1)
    return server.requests[n]
  }
  return { ctx, request, server }
}

it('sends each declared Chat Completions wire spelling through a proxy even when URL detection suppresses the flat field', async () => {
  // pi-ai 1.3 checks the entire baseUrl, including a private relay's deployment path.
  const { request, server } = await gateway({ api: 'openai-completions', models: [
    { id: 'custom', reasoningEfforts: { off: 'none', high: 'ultra' } },
    { id: 'absent-off', reasoningEfforts: { off: null, high: 'ultra' } },
    { id: 'disabled', reasoningEfforts: { high: 'ultra' }, compat: { supportsReasoningEffort: false } },
    { id: 'boolean', reasoningEfforts: { high: 'ultra' }, compat: { thinkingFormat: 'zai' } },
    { id: 'nested', reasoningEfforts: { high: 'ultra' }, compat: { thinkingFormat: 'openrouter' } },
  ] }, '/gateway.ai.cloudflare.com/v1')
  expect(await request('custom', 'high')).toMatchObject({ reasoning_effort: 'ultra', model: 'custom' })
  expect(await request('custom', 'off')).toMatchObject({ reasoning_effort: 'none' })
  expect(await request('custom')).toMatchObject({ reasoning_effort: 'none' })
  expect(await request('absent-off', 'off')).not.toHaveProperty('reasoning_effort')
  expect(await request('disabled', 'high')).not.toHaveProperty('reasoning_effort')
  const bool = await request('boolean', 'high')
  expect(bool).toMatchObject({ thinking: { type: 'enabled' } })
  expect(bool).not.toHaveProperty('reasoning_effort')
  const nested = await request('nested', 'high')
  expect(nested).toMatchObject({ reasoning: { effort: 'ultra' } })
  expect(nested).not.toHaveProperty('reasoning_effort')
  expect(new Set(server.paths)).toEqual(new Set(['/gateway.ai.cloudflare.com/v1/chat/completions']))
})

it('preserves static template arguments and removes only unselected reasoning placeholders', async () => {
  const { request } = await gateway({ api: 'openai-completions', models: [{ id: 'template',
    reasoningEfforts: { off: 'none', high: 'deep' }, compat: { thinkingFormat: 'chat-template', chatTemplateKwargs: {
      honor_system: true, format: 'markdown', think: { $var: 'thinking.enabled' }, effort: { $var: 'thinking.effort' },
    } },
  }] })
  expect(await request('template')).toHaveProperty('chat_template_kwargs', { honor_system: true, format: 'markdown', think: false, effort: 'none' })
  expect(await request('template', 'off')).toHaveProperty('chat_template_kwargs', { honor_system: true, format: 'markdown', think: false, effort: 'none' })
  expect(await request('template', 'high')).toHaveProperty('chat_template_kwargs', { honor_system: true, format: 'markdown', think: true, effort: 'deep' })
})

it('distinguishes Responses provider-default omission, configured Off and an enabled alias', async () => {
  const { request, server } = await gateway({ api: 'openai-responses', models: [{ id: 'responses', reasoningEfforts: { off: null, high: 'deep' } }] })
  expect(await request('responses')).toHaveProperty('reasoning', { effort: 'none' })
  expect(await request('responses', 'off')).toHaveProperty('reasoning', { effort: 'none' })
  expect(await request('responses', 'high')).toHaveProperty('reasoning', { effort: 'deep', summary: 'auto' })
  expect(new Set(server.paths)).toEqual(new Set(['/relay/responses']))
})

it('uses an Anthropic token budget in manual mode and mapped output effort in adaptive mode', async () => {
  const { request, server } = await gateway({ api: 'anthropic-messages', thinkingBudgets: { high: 3000 }, models: [
    { id: 'manual', maxTokens: 10_000, reasoningEfforts: { off: null, high: 'high' } },
    { id: 'adaptive', reasoningEfforts: { off: null, high: 'max' }, compat: { forceAdaptiveThinking: true } },
  ] })
  expect(await request('manual')).toHaveProperty('thinking', { type: 'disabled' })
  expect(await request('manual', 'off')).toHaveProperty('thinking', { type: 'disabled' })
  const manual = await request('manual', 'high')
  expect(manual).toMatchObject({ thinking: { type: 'enabled', budget_tokens: 3000 } })
  expect(manual).not.toHaveProperty('output_config')
  expect(await request('adaptive')).toHaveProperty('thinking', { type: 'disabled' })
  expect(await request('adaptive', 'high')).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'max' } })
  expect(server.paths.every(path => path.startsWith('/relay/v1/messages'))).toBe(true)
})

it('leaves Gemini provider defaults intact, or sends the mapped budget or native level', async () => {
  const { request, server } = await gateway({ api: 'google-generative-ai', thinkingBudgets: { low: 777 }, models: [
    { id: 'gemini-2.5-flash', reasoningEfforts: { off: null, high: 'low' } },
    { id: 'gemini-3-flash-preview', reasoningEfforts: { xhigh: 'LoW' } },
  ] }, '/v1beta')
  expect(await request('gemini-2.5-flash')).toHaveProperty('generationConfig.thinkingConfig', { thinkingBudget: 0 })
  expect(await request('gemini-2.5-flash', 'off')).toHaveProperty('generationConfig.thinkingConfig', { thinkingBudget: 0 })
  expect(await request('gemini-2.5-flash', 'high')).toHaveProperty('generationConfig.thinkingConfig', { includeThoughts: true, thinkingBudget: 777 })
  // Without an Off entry, the SDK otherwise clamps its implied Off up to LOW.
  expect(await request('gemini-3-flash-preview')).not.toHaveProperty('generationConfig.thinkingConfig')
  expect(await request('gemini-3-flash-preview', 'xhigh')).toHaveProperty('generationConfig.thinkingConfig', { includeThoughts: true, thinkingLevel: 'LOW' })
  expect(new Set(server.paths)).toEqual(new Set(['gemini-2.5-flash', 'gemini-3-flash-preview'].map(id => `/v1beta/models/${id}:streamGenerateContent?alt=sse`)))
})

it('applies per-model defaults ahead of the route, with explicit call overrides and distinct siblings', async () => {
  const reasoningEfforts = { off: 'none', low: 'light', high: 'deep' }
  const { ctx, request } = await gateway({ api: 'openai-completions', reasoning: 'low', models: [
    { id: 'one', reasoningEfforts, defaultReasoningEffort: 'high' },
    { id: 'two', reasoningEfforts, defaultReasoningEffort: 'off' },
    { id: 'three', reasoningEfforts },
  ] })
  for (const [id, level, wire] of [['one', 'high', 'deep'], ['two', 'off', 'none'], ['three', 'low', 'light']] as const) {
    expect((await ctx.llm.resolveModelInfo('private-relay', id)).reasoning?.defaultEffort).toBe(level)
    expect((await ctx.llm.prepareCall({ provider: 'private-relay', model: id })).config.reasoningEffort).toBe(level)
    expect(await request(id)).toHaveProperty('reasoning_effort', wire)
  }
  expect(await request('one', 'low')).toHaveProperty('reasoning_effort', 'light')
})

it('validates declared defaults and Gemini mappings at the settings write; stored failures remain repairable', () => {
  const profiles: Record<string, PiAi.PiAiProviderProfile> = { gateway: { api: 'google-generative-ai', baseURL: 'https://example.test', models: [
    { id: 'bad-mapping', reasoningEfforts: { high: 'ultra' } },
    { id: 'bad-default', reasoningEfforts: { high: 'HIGH' }, defaultReasoningEffort: 'off' },
    { id: 'no-efforts', defaultReasoningEffort: 'off' },
    { id: 'valid', reasoningEfforts: { max: 'HIGH' }, defaultReasoningEffort: 'max' },
  ] } }
  expect(() => resolveProfiles(profiles)).toThrow(/bad-mapping.*reasoningEfforts.high/)
  const profile = resolveProfiles(profiles, 'deferred').get('gateway')!
  expect(profile.modelErrors.get('bad-default')).toMatch(/defaultReasoningEffort.*off.*not offered/)
  expect(profile.modelErrors.get('no-efforts')).toMatch(/defaultReasoningEffort.*does not declare reasoning/)
  expect(profile.piProvider?.getModels().map(model => model.id)).toEqual(['valid'])
})

it('validates a per-catalog-model default against the inherited levels without changing its siblings', async () => {
  const { request, ctx } = await gateway({ modelOverrides: { 'deepseek-flash': { defaultReasoningEffort: 'max' } } }, '/relay', 'deepseek')
  expect((await ctx.llm.resolveModelInfo('deepseek', 'deepseek-flash')).reasoning?.defaultEffort).toBe('max')
  expect((await ctx.llm.resolveModelInfo('deepseek', 'deepseek-v4-pro')).reasoning?.defaultEffort).toBe('off')
  expect(await request('deepseek-flash')).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'max' })
  expect(await request('deepseek-v4-pro')).toHaveProperty('thinking', { type: 'disabled' })
})

it('does not carry reasoning mappings or dialects across a catalog model protocol change', async () => {
  const profile: PiAi.PiAiProviderProfile = { api: 'anthropic-messages', models: [
    { id: 'gpt-5.4' },
    { id: 'gpt-5.4-mini', reasoningEfforts: { low: 'high' }, defaultReasoningEffort: 'low', compat: { forceAdaptiveThinking: true } },
  ] }
  const { ctx, request, server } = await gateway(profile, '/relay', 'openai')
  expect((await ctx.llm.resolveModelInfo('openai', 'gpt-5.4')).reasoning).toBeUndefined()
  expect(await request('gpt-5.4')).not.toHaveProperty('thinking')
  await expect(ctx.llm.prepareCall({ provider: 'openai', model: 'gpt-5.4', reasoningEffort: brandString<ReasoningEffortId>('high') }))
    .rejects.toMatchObject({ code: 'UNSUPPORTED_REASONING_EFFORT' })
  expect(server.requests).toHaveLength(1)
  expect(await request('gpt-5.4-mini')).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'high' } })
  const first = resolveProfiles({ openai: profile }).get('openai')!.piProvider!.getModels()[0]
  expect(first).not.toHaveProperty('thinkingLevelMap')
  expect(first).not.toHaveProperty('compat')
  const stored = resolveProfiles({ openai: { ...profile, models: [{ id: 'gpt-5.4', defaultReasoningEffort: 'high' }] } }, 'deferred')
  expect(stored.get('openai')?.modelErrors.get('gpt-5.4')).toMatch(/defaultReasoningEffort.*does not declare reasoning/)
})
