import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-api-remotes/client'

/** Model-level reasoning metadata supplied by an exact catalog or endpoint listing. */
export type ReasoningPreset = NonNullable<LlmDiscoveredModel['reasoningPreset']>
