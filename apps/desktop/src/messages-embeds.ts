/**
 * VibeDev Messages: embedded content from other sites. The chat site publishes a list of trusted embed origins at
 * {@link MESSAGES_EMBED_LIST_PATH}; documents of those origins may load as frames inside the chat (device permissions
 * stay with the chat document alone). A frame that asks for any other site shows the shell's own page instead, which
 * explains that the content opens in the browser and links to it.
 */
import { randomUUID } from 'node:crypto'
import { messagesStripTokens } from './messages-links.ts'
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
/** How long a list read from the chat site stays in force without a newer one; an older list counts as empty. */
export const MESSAGES_EMBED_LIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** How many explanation pages the shell remembers; an older one answers 404. */
const MAX_EXPLANATIONS = 256
const FETCH_TIMEOUT_MS = 10_000
/** Longest blocked address the explanation page links to. */
const MAX_BLOCKED_URL_LENGTH = 2048
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

/**
 * Validate the list document `{ "version": 1, "origins": ["https://player.example.com", …] }`: exactly those two fields;
 * at most {@link MESSAGES_EMBED_LIST_MAX_ORIGINS} distinct origins, each written exactly as its HTTPS origin (lower
 * case, Punycode, no path, trailing slash or dot, port, credentials or IP address), none of them on the deployment's own
 * domains (the chat, homeserver, integrations and account hosts and their subdomains, by their last two labels). Any
 * violation rejects the whole document.
 * @param deployment - Validated deployment.
 * @param value - Parsed JSON.
 * @returns The trusted origins.
 * @throws Error naming the first violation.
 */
export function parseMessagesEmbedList(deployment: MessagesDeployment, value: unknown): readonly string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error('the list must be a JSON object')
  const record = value as Readonly<Record<string, unknown>>
  const extra = Object.keys(record).find(key => key !== 'version' && key !== 'origins')
  if (extra !== undefined) throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error(`unknown field ${extra}`)
  if (record.version !== 1) throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error('version must be 1')
  const origins = record.origins
  if (!Array.isArray(origins) || origins.length > MESSAGES_EMBED_LIST_MAX_ORIGINS) {
    throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error(`origins must be an array of at most ${String(MESSAGES_EMBED_LIST_MAX_ORIGINS)} entries`)
  }
  const own = [deployment.chatUrl, deployment.homeserverUrl, ...deployment.accountOrigins,
    ...deployment.integrationsOrigin === undefined ? [] : [deployment.integrationsOrigin]]
    .map(value => new URL(value).hostname.split('.').slice(-2).join('.'))
  const seen = new Set<string>()
  for (const entry of origins) {
    if (typeof entry !== 'string' || entry.length > 255 || !URL.canParse(entry)) throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error('every origin must be an HTTPS origin')
    const url = new URL(entry)
    if (url.protocol !== 'https:' || url.origin !== entry || url.port !== '' || url.hostname.startsWith('[') || IPV4.test(url.hostname)
      || url.hostname.endsWith('.')) {
      throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error(`${entry.slice(0, 80)} is not an HTTPS origin written as https://host`)
    }
    if (own.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) {
      throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error(`${entry} is on the deployment's own domains, which the list does not cover`)
    }
    if (seen.has(entry)) throw /* plain-error: MessagesEmbedList logs why a list was refused and keeps the origins in force. */ new Error(`${entry} is listed twice`)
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
  if (declared > MESSAGES_EMBED_LIST_MAX_BYTES) throw /* plain-error: refresh() logs an oversized list and keeps the origins in force. */ new Error('the list is too large')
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
      throw /* plain-error: refresh() logs an oversized list and keeps the origins in force. */ new Error('the list is too large')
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
  /** When the origins in force were read from the chat site. */
  private fetchedAt = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private started: Promise<void> | undefined

  /** @param host - deployment, network and cache. @param now - clock in milliseconds. */
  constructor(private readonly host: MessagesEmbedListHost, private readonly now: () => number = Date.now) {}

  /** @returns the trusted origins now in force; none once the last list is older than {@link MESSAGES_EMBED_LIST_MAX_AGE_MS}. */
  origins(): MessagesEmbedOrigins {
    return this.now() - this.fetchedAt > MESSAGES_EMBED_LIST_MAX_AGE_MS ? new Set() : this.current
  }

  /**
   * Load the cached list, read the chat site's list, and read it again every {@link MESSAGES_EMBED_LIST_REFRESH_MS}; the shell
   * calls it when Messages is first used. A second call returns the first one's promise.
   */
  start(): Promise<void> {
    this.started ??= this.begin()
    return this.started
  }

  private async begin(): Promise<void> {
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
        throw /* plain-error: Caught below: refresh() logs the message and keeps the origins in force. */ new Error(`the chat site answered ${String(response.status)}`)
      }
      if (!/^application\/json(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => undefined)
        throw /* plain-error: Caught below: refresh() logs the message and keeps the origins in force. */ new Error('the list is not served as application/json')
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
      if (typeof cached !== 'object' || cached === null || !('chatUrl' in cached) || !('list' in cached) || !('fetchedAt' in cached)
        || cached.chatUrl !== this.host.deployment.chatUrl || typeof cached.fetchedAt !== 'number') return
      // A cached list older than the maximum age counts as empty; a time in the future counts as now, so it still expires.
      const fetchedAt = Math.min(cached.fetchedAt, this.now())
      if (this.now() - fetchedAt > MESSAGES_EMBED_LIST_MAX_AGE_MS) return
      this.current = new Set(parseMessagesEmbedList(this.host.deployment, cached.list))
      this.fetchedAt = fetchedAt
    } catch (error) {
      console.warn('desktop messages: the cached trusted embed list was ignored', error instanceof Error ? error.message : error)
    }
  }

  /** @returns whether the origins in force changed; the cache follows them. */
  private async apply(origins: readonly string[]): Promise<boolean> {
    const next = new Set(origins)
    const changed = next.size !== this.current.size || [...next].some(origin => !this.current.has(origin))
    this.current = next
    this.fetchedAt = this.now()
    try {
      const { chatUrl } = this.host.deployment
      await this.host.writeCache(JSON.stringify({ chatUrl, fetchedAt: this.fetchedAt, list: { version: 1, origins } }))
    } catch (error) {
      console.warn('desktop messages: the trusted embed list was not cached', error instanceof Error ? error.message : error)
    }
    return changed
  }
}

/**
 * The explanation pages the shell issued, by a random id: only the main process makes their addresses, so no page can show
 * an explanation of its own choosing.
 */
export class MessagesEmbedExplanations {
  private readonly blocked = new Map<string, string>()

  /**
   * @param url - URL a frame inside the chat asked for.
   * @returns the address of the page that frame shows instead.
   */
  register(url: string): string {
    const id = randomUUID()
    this.blocked.set(id, url.slice(0, MAX_BLOCKED_URL_LENGTH))
    for (const old of this.blocked.keys()) {
      if (this.blocked.size <= MAX_EXPLANATIONS) break
      this.blocked.delete(old)
    }
    return `${MESSAGES_EMBED_SCHEME}://blocked/${id}`
  }

  /**
   * @param request - URL of a request of the explanation scheme.
   * @returns the blocked URL the shell issued that page for, or undefined.
   */
  lookup(request: string): string | undefined {
    if (!URL.canParse(request)) return undefined
    const url = new URL(request)
    return url.host === 'blocked' ? this.blocked.get(url.pathname.replace(/^\//u, '')) : undefined
  }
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
 * The explanation page: static HTML without script whose link (an ordinary new-window link, which the chat's link rules
 * then handle) leads to the blocked HTTP(S) address without its sign-in tokens.
 * @param blocked - the blocked URL the shell issued the page for; undefined answers 404.
 * @param text - Localized text.
 * @param linkable - whether the page may offer to open the address; account and authorization pages get no link.
 * @returns the response.
 */
export function messagesEmbedExplanation(blocked: string | undefined, text: MessagesEmbedExplanationText,
  linkable: (url: URL) => boolean = () => true): Response {
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  }
  if (blocked === undefined) return new Response('', { status: 404, headers })
  const target = URL.canParse(blocked) ? new URL(messagesStripTokens(blocked)) : undefined
  const web = target !== undefined && (target.protocol === 'https:' || target.protocol === 'http:') && target.username === '' && target.password === ''
  const site = web ? target.origin : ''
  const link = web && linkable(target) ? target : undefined
  // A replacement function: a host name may hold "$", which a replacement string would read as a pattern.
  const detail = escapeHtml(text.detail).replace('{site}', () => `<span class="site">${escapeHtml(site)}</span>`)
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
