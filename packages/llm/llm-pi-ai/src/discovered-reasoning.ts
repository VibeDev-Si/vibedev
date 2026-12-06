/** Reasoning presets from an exact built-in descriptor or an explicitly enriched model-listing row. */
import type { Api, Model } from '@earendil-works/pi-ai'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import { THINKING_LEVELS } from './catalog.ts'
import { getSupportedThinkingLevels } from './models.ts'

type PresetField = Pick<LlmDiscoveredModel, 'reasoningPreset'>

/**
 * Show the installed model's own selectable levels without turning them into stored overrides.
 * @param model - exact catalog descriptor, matched by provider, model and protocol.
 * @returns settings metadata for inheritance, including explicit lack of controls.
 */
export function catalogReasoningPreset(model: Model<Api>): PresetField {
  if (!model.reasoning) return { reasoningPreset: { source: 'catalog', efforts: false } }
  const efforts = Object.fromEntries(getSupportedThinkingLevels(model).map(level => [
    level, model.thinkingLevelMap?.[level] ?? (level === 'off' ? null : level),
  ]))
  return { reasoningPreset: { source: 'catalog', efforts } }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function levelOf(value: unknown): string | undefined {
  if (value === 'none') return 'off'
  return THINKING_LEVELS.find(level => level === value)
}

/**
 * Read optional OpenAI-compatible listing extensions. A bare id or a true reasoning flag says nothing about effort levels.
 * @param row - the single model object the endpoint returned.
 * @param api - the draft's selected protocol, not a guess from the model id or URL.
 * @returns only known, unambiguous levels explicitly declared for this model.
 */
export function endpointReasoningPreset(row: unknown, api: string): PresetField {
  if (api !== 'openai-completions' && api !== 'openai-responses') return {}
  const entry = record(row)
  if (!entry) return {}
  const caps = record(entry.capabilities)
  const endpoints = caps?.allowed_endpoints
  if (endpoints !== undefined) {
    const expected = api === 'openai-completions' ? '/v1/chat/completions' : '/v1/responses'
    if (!Array.isArray(endpoints) || !endpoints.some(path => typeof path === 'string' && path.replace(/\/+$/u, '') === expected)) return {}
  }
  const levels = caps?.reasoning_levels ?? entry.reasoning_levels ?? entry.supported_reasoning_levels
  const unavailable = entry.reasoning === false || caps?.thinking === false
  if (!Array.isArray(levels) || levels.length === 0) {
    return unavailable ? { reasoningPreset: { source: 'endpoint', efforts: false } } : {}
  }
  if (unavailable) return {} // A contradictory listing cannot supply a preset.
  const efforts: Record<string, string> = {}
  const choices: readonly unknown[] = levels
  for (const choice of choices) {
    const value = typeof choice === 'string' ? choice : record(choice)?.effort
    const id = levelOf(value)
    if (!id || typeof value !== 'string') continue
    if (Object.hasOwn(efforts, id) && efforts[id] !== value) return {} // Two spellings of Off cannot both be the wire value.
    efforts[id] = value
  }
  if (!Object.keys(efforts).some(id => id !== 'off')) return {}
  const rawDefault = caps?.default_reasoning ?? entry.default_reasoning ?? entry.default_reasoning_level
  const def = levelOf(rawDefault)
  const hasDefault = def !== undefined && efforts[def] === rawDefault
  return { reasoningPreset: { source: 'endpoint', efforts, ...hasDefault ? { defaultEffort: def } : {} } }
}
