/** Distinguish an omitted request effort from pi-ai's explicit Off serialization. */

import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Remove named controls while preserving static template arguments and other SDK metadata. */
function omitControls(parent: Record<string, unknown>, key: string, keys: string[]): void {
  const value = parent[key]
  if (!record(value)) return
  const retained = { ...value }
  for (const field of keys) Reflect.deleteProperty(retained, field)
  if (Object.keys(retained).length) parent[key] = retained
  else Reflect.deleteProperty(parent, key)
}

function isChatCompletions(model: Model<Api>): model is Model<'openai-completions'> {
  return model.api === 'openai-completions'
}

function withProviderDefault(model: Model<Api>, payload: Record<string, unknown>): unknown {
  const next = { ...payload }
  const api = model.api
  const off = model.thinkingLevelMap?.off
  if (api === 'google-generative-ai') {
    // The SDK hook receives GenerateContentParameters; genai later serializes config as generationConfig.
    if (record(next.config)) {
      const config = { ...next.config }
      omitControls(config, 'thinkingConfig', ['thinkingBudget', 'thinkingLevel'])
      next.config = config
    }
  } else if (api === 'anthropic-messages') {
    // Do not remove adaptive thinking or replay-related metadata on catalog-managed models.
    if (record(next.thinking) && next.thinking.type === 'disabled') omitControls(next, 'thinking', ['type'])
  } else {
    if (record(next.reasoning)) {
      const fields: string[] = []
      if (next.reasoning.effort === (off ?? 'none')) fields.push('effort')
      if (next.reasoning.enabled === false) fields.push('enabled')
      if (fields.length) omitControls(next, 'reasoning', fields)
    }
    if (isChatCompletions(model)) {
      if (typeof off === 'string' && next.reasoning_effort === off) delete next.reasoning_effort
      if (next.thinking === (off ?? 'none')) delete next.thinking
      else if (record(next.thinking) && next.thinking.type === 'disabled') omitControls(next, 'thinking', ['type'])
      if (next.enable_thinking === false) delete next.enable_thinking
      const compat = model.compat
      if (compat?.thinkingFormat === 'qwen-chat-template') {
        omitControls(next, 'chat_template_kwargs', ['enable_thinking', 'preserve_thinking'])
      } else if (compat?.thinkingFormat === 'chat-template' || compat?.thinkingFormat === 'baseten') {
        const kwargs = compat.thinkingFormat === 'chat-template'
        const template = kwargs ? compat.chatTemplateKwargs : compat.chatTemplateArgs
        const dynamic = Object.entries(template ?? {}).flatMap(([key, value]) => record(value) ? [key] : [])
        omitControls(next, kwargs ? 'chat_template_kwargs' : 'chat_template_args', dynamic)
      }
    }
  }
  return next
}

/**
 * Preserve the provider default on bare calls. An explicitly declared Chat Completions mapping supplies a flat
 * effort if pi-ai suppressed it based on the endpoint URL; a declared compatibility switch, installed model
 * policy, or a different wire dialect already serialized by the SDK takes precedence.
 * @param model - exact model and protocol of the prepared request.
 * @param declared - whether the profile explicitly declared the model's effort mappings.
 * @param effort - effective canonical effort, or undefined to leave it to the provider.
 * @returns a request-local SDK payload adjustment, or no hook where pi-ai already owns the entire request.
 */
export function reasoningPayload(
  model: Model<Api>, declared: boolean, effort: ModelThinkingLevel | undefined,
): ((payload: unknown) => unknown) | undefined {
  const api = model.api
  if (!model.reasoning) return undefined
  if (effort === undefined) {
    if (api !== 'openai-completions' && api !== 'openai-responses' && api !== 'anthropic-messages' && api !== 'google-generative-ai') return undefined
    return payload => record(payload) ? withProviderDefault(model, payload) : payload
  }
  if (!isChatCompletions(model) || !declared) return undefined
  const compat = model.compat
  if (compat?.supportsReasoningEffort === false || (compat?.thinkingFormat !== undefined && compat.thinkingFormat !== 'openai')) return undefined
  const wire = model.thinkingLevelMap?.[effort]
  if (typeof wire !== 'string') return undefined
  return (payload) => {
    if (!record(payload) || ['reasoning_effort', 'reasoning', 'thinking', 'enable_thinking', 'chat_template_kwargs', 'chat_template_args'].some(key => key in payload)) return payload
    return { ...payload, reasoning_effort: wire }
  }
}
