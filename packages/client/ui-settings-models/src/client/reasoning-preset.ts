/** Model-level reasoning metadata supplied by an exact catalog or endpoint listing. */
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-api-remotes/client'

export type ReasoningPreset = NonNullable<LlmDiscoveredModel['reasoningPreset']>
