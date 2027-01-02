import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import WebRuntime from '@deepseek-ai/dsh-web'
import { DeepSeekFetchApiProvider, type DeepSeekFetchApiOptions } from '@deepseek-ai/dsh-web-deepseek-api'
import * as webApiPlugin from '@deepseek-ai/dsh-web-deepseek-api'
import { DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { customGuidance } from './guidance.ts'
import { keyCandidate } from './sources.ts'
const fetchProvider = (options: DeepSeekFetchApiOptions) => new DeepSeekFetchApiProvider(() => options)
const BASE = 'https://api.deepseek.test/api/v1/tools'
const auth = (key: string): DeepSeekFetchApiOptions['auth'] => ({ sources: [keyCandidate(`${BASE}/fetch`, key)] })
const options = { auth: auth('ds-key'), guidance: customGuidance('fetch') }
function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })
}
afterEach(() => { vi.unstubAllGlobals() })

describe('DeepSeek Fetch API', () => {
  it('posts the URL and returns the Markdown as a retrieved page', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ title: 'Example', content: '# Article\n\nBody' }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = fetchProvider(options)
    expect(await provider.fetch({ url: 'https://example.com/article' })).toEqual({
      // The seam's types stay official: the requested URL and 200, marked as extracted rather than observed.
      url: 'https://example.com/article', statusCode: 200, requestedUrl: 'https://example.com/article', title: 'Example',
      body: { kind: 'text', content: '# Article\n\nBody' }, bodyFormat: 'markdown', truncated: false,
      contentSource: 'extracted', sourceCompleteness: 'unknown',
    })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.deepseek.test/api/v1/tools/fetch')
    if (typeof init?.body !== 'string') throw new Error('expected JSON request body')
    expect(JSON.parse(init.body)).toEqual({ url: 'https://example.com/article' })
    expect(init).toMatchObject({ redirect: 'error', headers: { authorization: 'Bearer ds-key' } })
    expect(init?.headers).not.toHaveProperty('anthropic-version')
  })
  it.each([null, {}, { title: '', content: null }])('rejects malformed Fetch response %j', async (body) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(body)))
    await expect(fetchProvider(options).fetch({ url: 'https://example.com' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })
  it.each([400, 401, 402, 403, 408, 413, 429, 500, 502, 503, 504])('reports HTTP %i as a retrieval failure', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { message: 'request failed', type: 'api_error', param: null, code: 'api_error' } }, { status })))
    await expect(fetchProvider(options).fetch({ url: 'https://example.com' })).rejects.toThrow(`HTTP ${status}`)
  })
  it('honors pre-dispatch cancellation for fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchProvider(options).fetch({ url: 'https://example.com' }, AbortSignal.abort())).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('reports extraction failure without fabricating a target 404', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: { message: 'not found' } }, { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = await fetchProvider(options).fetch({ url: 'https://example.com' }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: 'WEB_FETCH_NO_CONTENT' })
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw new Error('expected retrieval failure')
    expect(error.message).toContain('usable page content')
    expect(error.message).not.toContain('HTTP 404')
    expect(fetchMock).toHaveBeenCalledOnce()
  })
  it('reports a fetch cancelled while its 404 body is read as cancelled, not as a page without content', async () => {
    // VibeDev fork: the 404 reading must not come before the cancellation the body read recorded.
    const body = new Response('', { status: 404 })
    vi.spyOn(body, 'json').mockRejectedValue(new DOMException('aborted', 'AbortError'))
    vi.stubGlobal('fetch', vi.fn(async () => body))
    await expect(fetchProvider(options).fetch({ url: 'https://example.com' })).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })
  it('names the Fetch settings in endpoint guidance', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { message: 'unavailable' } }, { status: 503 })))
    await expect(fetchProvider(options).fetch({ url: 'https://example.com' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: 'DeepSeek API error (HTTP 503): unavailable\n\n'
        + 'The web request used endpoint "https://api.deepseek.test/api/v1/tools/fetch". '
        + 'Fetch sends the API key under web-deepseek-api.fetchApiKeyEnv to web-deepseek-api.fetchBaseURL. If that '
        + 'endpoint is not intended, guide the user to correct web-deepseek-api.fetchBaseURL and '
        + 'web-deepseek-api.fetchApiKeyEnv, or to remove both so Fetch uses the DeepSeek credential of the conversation. '
        + 'Only the user should choose or change the endpoint.',
    })
  })
  it('redacts credentials and sensitive URL parameters from Fetch diagnostics', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: {
      message: 'upstream denied Bearer vdat_secret; key=sk-secret https://provider.test/page?token=secret#private',
    } }, { status: 503 })))
    const error = await fetchProvider(options).fetch({ url: 'https://example.com' }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw new Error('expected retrieval failure')
    expect(error.message).toContain('upstream denied')
    expect(error.message).not.toContain('vdat_secret')
    expect(error.message).not.toContain('sk-secret')
    expect(error.message).not.toContain('token=secret')
    expect(error.message).not.toContain('#private')
    expect(error.cause).toBeUndefined()
  })
  it('is available only with a credential source', () => {
    expect(fetchProvider(options).available()).toBe(true)
    expect(fetchProvider({ ...options, auth: { sources: [] } }).available()).toBe(false)
    expect(fetchProvider({ ...options, auth: auth('') }).available()).toBe(true)
  })
  it('unregisters both providers with its plugin fiber', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ title: '', content: 'body' })))
    const ctx = new Context()
    try {
      await ctx.use(WebRuntime, { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' })
      ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: { DEEPSEEK_API_KEY: 'ds-key' } }]))
      await ctx.use(DeepSeekAuth)
      const fiber = ctx.use(webApiPlugin, { fetchBaseURL: BASE })
      await fiber
      await expect(ctx.web.fetch({ url: 'https://example.com' })).resolves.toMatchObject({ body: { content: 'body' } })
      await fiber.dispose()
      await expect(ctx.web.fetch({ url: 'https://example.com' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' })
      await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' })
    } finally { await ctx.fiber.dispose() }
  })
})
