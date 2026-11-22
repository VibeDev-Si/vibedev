/**
 * VibeDev Messages: embedded content from other sites. The chat site publishes a list of trusted embed origins at
 * {@link MESSAGES_EMBED_LIST_PATH}; documents of those origins may load as frames inside the chat (device permissions
 * stay with the chat document alone). A frame that asks for any other site shows the shell's own page instead, which
 * explains that the content opens in the browser and links to it.
 */
import { redactMessagesSecrets } from './messages-guest.ts'
import { MESSAGES_EMBED_SCHEME, type MessagesEmbedOrigins } from './messages-policy.ts'
import type { MessagesDeployment } from './messages-deployment.ts'

/** Path of the trusted embed list on the chat origin. */
export const MESSAGES_EMBED_LIST_PATH = '/vibedev/embed-origins.json'
/** Largest list accepted, in bytes of the response body. */
export const MESSAGES_EMBED_LIST_MAX_BYTES = 16 * 1024
/** Most origins a list may hold. */
export const MESSAGES_EMBED_LIST_MAX_ORIGINS = 100
/** How often a running shell reads the list again. */
export const MESSAGES_EMBED_LIST_REFRESH_MS = 6 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 10_000
/** Longest blocked address the explanation page links to. */
const MAX_BLOCKED_URL_LENGTH = 2048
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

/**
 * Validate the list document `{ "version": 1, "origins": ["https://player.example.com", …] }`: exactly those two fields;
 * at most {@link MESSAGES_EMBED_LIST_MAX_ORIGINS} distinct origins, each written exactly as its HTTPS origin (lower
 * case, Punycode, no path, trailing slash, port, credentials or IP address), none of them the chat, homeserver,
 * integrations or an account origin. Any violation rejects the whole document.
 * @param deployment - Validated deployment.
 * @param value - Parsed JSON.
 * @returns The trusted origins.
 * @throws Error naming the first violation.
 */
export function parseMessagesEmbedList(deployment: MessagesDeployment, value: unknown): readonly string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('the list must be a JSON object')
  const record = value as Readonly<Record<string, unknown>>
  const extra = Object.keys(record).find(key => key !== 'version' && key !== 'origins')
  if (extra !== undefined) throw new Error(`unknown field ${extra}`)
  if (record.version !== 1) throw new Error('version must be 1')
  const origins = record.origins
  if (!Array.isArray(origins) || origins.length > MESSAGES_EMBED_LIST_MAX_ORIGINS) {
    throw new Error(`origins must be an array of at most ${String(MESSAGES_EMBED_LIST_MAX_ORIGINS)} entries`)
  }
  const reserved = new Set([new URL(deployment.chatUrl).origin, deployment.homeserverUrl, ...deployment.accountOrigins,
    ...deployment.integrationsOrigin === undefined ? [] : [deployment.integrationsOrigin]])
  const seen = new Set<string>()
  for (const entry of origins) {
    if (typeof entry !== 'string' || entry.length > 255 || !URL.canParse(entry)) throw new Error('every origin must be an HTTPS origin')
    const url = new URL(entry)
    if (url.protocol !== 'https:' || url.origin !== entry || url.port !== '' || url.hostname.startsWith('[') || IPV4.test(url.hostname)) {
      throw new Error(`${entry.slice(0, 80)} is not an HTTPS origin written as https://host`)
    }
    if (reserved.has(entry)) throw new Error(`${entry} is the chat, homeserver, integrations or an account origin`)
    if (seen.has(entry)) throw new Error(`${entry} is listed twice`)
    seen.add(entry)
  }
  return [...seen]
}

/** Shell services the list uses. */
export interface MessagesEmbedListHost {
  readonly deployment: MessagesDeployment
  /** Fetch without cookies or cache; a redirect fails the request. */
  fetch(url: string, init: RequestInit): Promise<Response>
  /** @returns the cached list file, or undefined when there is none. */
  readCache(): Promise<string | undefined>
  /** @param text - the list file to keep for the next start. */
  writeCache(text: string): Promise<void>
}

/** What one read of the list did. */
export type MessagesEmbedListRead = 'updated' | 'emptied' | 'kept'

async function boundedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > MESSAGES_EMBED_LIST_MAX_BYTES) throw new Error('the list is too large')
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MESSAGES_EMBED_LIST_MAX_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new Error('the list is too large')
    }
    chunks.push(value)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

/**
 * The trusted embed origins of one deployment: the last list read from the chat site, kept on disk for the next start.
 * A list that fails validation, a network failure or an unexpected answer keep the current origins; an answer of 404
 * or 410 means the chat site lists none.
 */
export class MessagesEmbedList {
  private current: MessagesEmbedOrigins = new Set()
  private timer: ReturnType<typeof setInterval> | undefined

  /** @param host - deployment, network and cache. */
  constructor(private readonly host: MessagesEmbedListHost) {}

  /** @returns the trusted origins now in force. */
  origins(): MessagesEmbedOrigins {
    return this.current
  }

  /** Load the cached list, read the chat site's list, and read it again every {@link MESSAGES_EMBED_LIST_REFRESH_MS}. */
  async start(): Promise<void> {
    await this.load()
    if (this.timer === undefined) {
      this.timer = setInterval(() => { void this.refresh().catch(() => undefined) }, MESSAGES_EMBED_LIST_REFRESH_MS)
      this.timer.unref()
    }
    await this.refresh()
  }

  /** Stop reading the list again. */
  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** @returns what reading the chat site's list did; never rejects. */
  async refresh(): Promise<MessagesEmbedListRead> {
    const { deployment } = this.host
    const url = new URL(MESSAGES_EMBED_LIST_PATH, deployment.chatUrl).href
    try {
      const response = await this.host.fetch(url, { redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel().catch(() => undefined)
        return await this.apply([]) ? 'emptied' : 'kept'
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`the chat site answered ${String(response.status)}`)
      }
      if (!/^application\/json(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error('the list is not served as application/json')
      }
      const origins = parseMessagesEmbedList(deployment, JSON.parse(await boundedText(response)))
      return await this.apply(origins) ? 'updated' : 'kept'
    } catch (error) {
      console.warn('desktop messages: the trusted embed list was not updated', error instanceof Error ? error.message : error)
      return 'kept'
    }
  }

  private async load(): Promise<void> {
    try {
      const text = await this.host.readCache()
      if (text === undefined) return
      const cached: unknown = JSON.parse(text)
      if (typeof cached !== 'object' || cached === null || !('chatUrl' in cached) || !('list' in cached)
        || cached.chatUrl !== this.host.deployment.chatUrl) return
      this.current = new Set(parseMessagesEmbedList(this.host.deployment, cached.list))
    } catch (error) {
      console.warn('desktop messages: the cached trusted embed list was ignored', error instanceof Error ? error.message : error)
    }
  }

  /** @returns whether the origins in force changed; the cache follows them. */
  private async apply(origins: readonly string[]): Promise<boolean> {
    const next = new Set(origins)
    if (next.size === this.current.size && [...next].every(origin => this.current.has(origin))) return false
    this.current = next
    try {
      await this.host.writeCache(JSON.stringify({ chatUrl: this.host.deployment.chatUrl, list: { version: 1, origins } }))
    } catch (error) {
      console.warn('desktop messages: the trusted embed list was not cached', error instanceof Error ? error.message : error)
    }
    return true
  }
}

/**
 * @param blocked - URL a frame inside the chat asked for.
 * @returns the address of the shell's page that a blocked frame shows instead; sign-in tokens in the blocked address
 * are removed, so its link never carries one to the browser.
 */
export function messagesEmbedExplanationUrl(blocked: string): string {
  return `${MESSAGES_EMBED_SCHEME}://blocked/?url=${encodeURIComponent(redactMessagesSecrets(blocked).slice(0, MAX_BLOCKED_URL_LENGTH))}`
}

/** Text of the explanation page. */
export interface MessagesEmbedExplanationText {
  readonly lang: string
  readonly title: string
  /** May hold `{site}`, the blocked site's origin. */
  readonly detail: string
  readonly open: string
}

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/gu, character => ESCAPES[character] ?? character)
}

/**
 * The explanation page for a request of {@link MESSAGES_EMBED_SCHEME}: static HTML without script, whose link (an
 * ordinary new-window link, which the chat's link rules then open) leads to the blocked HTTP(S) address.
 * @param request - URL of the request.
 * @param text - Localized text.
 * @returns the response.
 */
export function messagesEmbedExplanation(request: string, text: MessagesEmbedExplanationText): Response {
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  }
  const url = URL.canParse(request) ? new URL(request) : undefined
  if (url === undefined || url.host !== 'blocked') return new Response('', { status: 404, headers })
  const raw = url.searchParams.get('url') ?? ''
  const target = raw.length <= MAX_BLOCKED_URL_LENGTH && URL.canParse(raw) ? new URL(raw) : undefined
  const link = target !== undefined && (target.protocol === 'https:' || target.protocol === 'http:')
    && target.username === '' && target.password === '' ? target : undefined
  const site = link?.origin ?? ''
  const detail = escapeHtml(text.detail).replace('{site}', `<span class="site">${escapeHtml(site)}</span>`)
  const action = link === undefined ? ''
    : `<a class="open" href="${escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text.open)}</a>`
  const body = `<!doctype html><html lang="${escapeHtml(text.lang)}"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(text.title)}</title><style>`
    + ':root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}'
    + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:Canvas;color:CanvasText}'
    + 'main{max-width:28rem;padding:1.5rem;text-align:center}h1{font-size:1.05rem;font-weight:600;margin:0 0 .5rem}'
    + 'p{font-size:.875rem;line-height:1.5;margin:0 0 1rem;opacity:.8}.site{word-break:break-all;font-family:ui-monospace,monospace}'
    + '.open{display:inline-block;padding:.45rem 1rem;border-radius:999px;background:#18181b;color:#fff;text-decoration:none;font-size:.875rem}'
    + '@media (prefers-color-scheme:dark){.open{background:#f4f4f5;color:#18181b}}'
    + `</style></head><body><main><h1>${escapeHtml(text.title)}</h1><p>${detail}</p>${action}</main></body></html>`
  return new Response(body, { status: 200, headers })
}
