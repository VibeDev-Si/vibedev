/**
 * Constraints a wire protocol places on a hand-declared route that the Models
 * forms check before a write, because the adapter accepts the profile and only
 * the first request would fail.
 */

/** pi-ai's Gemini protocol identifier. */
const GEMINI = 'google-generative-ai'

/** The five named values pi-ai's Gemini protocol accepts before selecting a thinking level or token budget. */
const GEMINI_LEVELS: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh']

/**
 * Whether a route speaking this protocol cannot work without an API key:
 * pi-ai's Gemini implementation refuses a request without one, and no header
 * or ambient credential replaces it.
 * @param protocol - the route's protocol identifier, when chosen.
 * @returns whether the form must require a key.
 */
export function protocolNeedsKey(protocol: string | undefined): boolean {
  return protocol === GEMINI
}

/**
 * Allowed mappings for a selected thinking level, not the levels a model supports.
 * @param protocol - the route's protocol identifier, when chosen.
 * @returns the allowed non-Off values, or undefined if not restricted by this editor.
 */
export function reasoningWireValues(protocol: string | undefined): readonly string[] | undefined {
  return protocol === GEMINI ? GEMINI_LEVELS : undefined
}
