/**
 * DeepSeek Fetch API provider: page Markdown through one direct request, without
 * a model request.
 * @module @deepseek-ai/dsh-web-deepseek-api/fetch
 */
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@deepseek-ai/dsh-web'
import { DEEPSEEK_WEB_API_GUIDANCE } from './search.ts'
import {
  dispatchDeepSeekWeb, hasDeepSeekWebCredential, invalidResponse, isRecord,
  type DeepSeekWebAuth,
} from './transport.ts'

/** Stable id the Fetch API provider registers under in the fetch registry. */
export const DEEPSEEK_FETCH_API_PROVIDER_ID = 'deepseek-fetch-api'

/** Authentication and endpoint settings snapshotted for one fetch. */
export interface DeepSeekFetchApiOptions extends DeepSeekWebAuth {
  /** API base including its path prefix; `/fetch` is appended. */
  baseURL: string
}

/**
 * Fetch page Markdown through the DeepSeek Fetch API. The API reports neither the
 * target's status nor a final URL, and it fails when the target yields no usable
 * content. A success keeps the seam's types: the requested URL and 200, marked
 * `contentSource: 'extracted'` with unknown source completeness, so consumers do
 * not present either as observed (VibeDev fork).
 */
export class DeepSeekFetchApiProvider implements WebFetchProvider {
  readonly id = DEEPSEEK_FETCH_API_PROVIDER_ID

  /** @param resolveOptions - the options for the NEXT fetch, read once at each fetch's entry. */
  constructor(private readonly resolveOptions: () => DeepSeekFetchApiOptions) {}

  available(): boolean {
    const options = this.resolveOptions()
    return hasDeepSeekWebCredential(options) && URL.canParse(options.baseURL)
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const options = this.resolveOptions()
    try {
      return await dispatchDeepSeekWeb(options, {
        endpoint: `${options.baseURL.replace(/\/+$/u, '')}/fetch`,
        body: { url: request.url },
        decode: (payload): WebFetchResult => {
          if (!isRecord(payload) || typeof payload.content !== 'string') throw invalidResponse()
          return {
            url: request.url, statusCode: 200, requestedUrl: request.url,
            ...typeof payload.title === 'string' ? { title: payload.title } : {},
            body: { kind: 'text', content: payload.content }, bodyFormat: 'markdown',
            truncated: false, contentSource: 'extracted', sourceCompleteness: 'unknown',
          }
        },
        guidance: { subject: 'Fetch', ...DEEPSEEK_WEB_API_GUIDANCE },
      }, signal)
    } catch (error) {
      if (!(error instanceof WebError)) throw error
      throw new WebError(safeFetchDiagnostic(error.message), error.code)
    }
  }
}

/** Remove credentials and URL secrets from an extraction failure before it reaches model or UI. */
function safeFetchDiagnostic(message: string): string {
  return message.replace(/\bBearer\s+[^\s,;]+/gi, '[credential removed]')
    .replace(/\b(?:sk-|vdat_)[a-zA-Z0-9_-]+/g, '[credential removed]')
    .replace(/\b(?:api[_-]?key|(?:access|refresh)[_-]?token|token|key|authorization)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '[credential removed]')
    .replace(/https?:\/\/[^\s<>"']+/gi, (address) => {
      try {
        const url = new URL(address)
        url.username = ''; url.password = ''; url.search = ''; url.hash = ''
        return url.toString()
      } catch { return '[link removed]' }
    }).slice(0, 2048)
}
