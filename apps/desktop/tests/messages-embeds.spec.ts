/** Trusted embed origins read from the chat site, and the page a blocked frame shows. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import {
  MESSAGES_EMBED_LIST_MAX_BYTES,
  MESSAGES_EMBED_LIST_MAX_ORIGINS,
  MESSAGES_EMBED_LIST_PATH,
  MESSAGES_EMBED_LIST_MAX_AGE_MS,
  MessagesEmbedExplanations,
  MessagesEmbedList,
  messagesEmbedExplanation,
  parseMessagesEmbedList,
} from '../src/messages-embeds.ts'

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
  integrationsOrigin: 'https://integrations.example.org',
})

afterEach(() => { vi.restoreAllMocks() })

describe('list validation', () => {
  it('accepts HTTPS origins written exactly as origins, Punycode included', () => {
    expect(parseMessagesEmbedList(deployment, { version: 1, origins: [] })).toEqual([])
    expect(parseMessagesEmbedList(deployment, { version: 1, origins: ['https://player.example.com', 'https://xn--bcher-kva.example'] }))
      .toEqual(['https://player.example.com', 'https://xn--bcher-kva.example'])
  })

  it.each([
    ['a non-object', [], /JSON object/u],
    ['an unknown field', { version: 1, origins: [], comment: 'x' }, /unknown field comment/u],
    ['another version', { version: 2, origins: [] }, /version must be 1/u],
    ['origins that are not an array', { version: 1, origins: 'https://player.example.com' }, /origins must be an array/u],
    ['too many origins', { version: 1, origins: Array.from({ length: MESSAGES_EMBED_LIST_MAX_ORIGINS + 1 }, (_, i) => `https://e${String(i)}.example.com`) }, /at most/u],
    ['a plain HTTP origin', { version: 1, origins: ['http://player.example.com'] }, /not an HTTPS origin/u],
    ['a trailing slash', { version: 1, origins: ['https://player.example.com/'] }, /not an HTTPS origin/u],
    ['a path', { version: 1, origins: ['https://player.example.com/embed'] }, /not an HTTPS origin/u],
    ['upper case', { version: 1, origins: ['https://Player.example.com'] }, /not an HTTPS origin/u],
    ['a port', { version: 1, origins: ['https://player.example.com:8443'] }, /not an HTTPS origin/u],
    ['credentials', { version: 1, origins: ['https://user@player.example.com'] }, /not an HTTPS origin/u],
    ['an IPv4 address', { version: 1, origins: ['https://203.0.113.7'] }, /not an HTTPS origin/u],
    ['an IPv6 address', { version: 1, origins: ['https://[2001:db8::1]'] }, /not an HTTPS origin/u],
    ['Unicode instead of Punycode', { version: 1, origins: ['https://bücher.example'] }, /not an HTTPS origin/u],
    ['a non-string', { version: 1, origins: [42] }, /HTTPS origin/u],
    ['the chat origin', { version: 1, origins: ['https://chat.example.org'] }, /deployment's own domains/u],
    ['the homeserver', { version: 1, origins: ['https://matrix.example.org'] }, /deployment's own domains/u],
    ['an account origin', { version: 1, origins: ['https://account.example.org'] }, /deployment's own domains/u],
    ['the integrations site', { version: 1, origins: ['https://integrations.example.org'] }, /deployment's own domains/u],
    ['another subdomain of the deployment', { version: 1, origins: ['https://files.example.org'] }, /deployment's own domains/u],
    ['the deployment\'s domain itself', { version: 1, origins: ['https://example.org'] }, /deployment's own domains/u],
    ['a host name ending in a dot', { version: 1, origins: ['https://player.example.com.'] }, /not an HTTPS origin/u],
    ['a repeated origin', { version: 1, origins: ['https://player.example.com', 'https://player.example.com'] }, /listed twice/u],
  ])('refuses the whole list for %s', (_name, value, message) => {
    expect(() => parseMessagesEmbedList(deployment, value)).toThrow(message)
  })
})

describe('reading the list', () => {
  const json = (body: string, init: ResponseInit = {}) => new Response(body, { status: 200, headers: { 'content-type': 'application/json' }, ...init })

  function fixture(cached?: string) {
    const files: { cache: string | undefined } = { cache: cached }
    const host = {
      deployment,
      fetch: vi.fn(async (_url: string, _init: RequestInit) => json('{"version":1,"origins":["https://player.example.com"]}')),
      readCache: vi.fn(async () => files.cache),
      writeCache: vi.fn(async (text: string) => { files.cache = text }),
    }
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    return { host, files, list: new MessagesEmbedList(host) }
  }

  it('reads the chat site\'s list without cookies, cache or redirects, and keeps it for the next start', async () => {
    const f = fixture()
    expect(await f.list.refresh()).toBe('updated')
    expect([...f.list.origins()]).toEqual(['https://player.example.com'])
    const [url, init] = f.host.fetch.mock.calls[0]!
    expect(url).toBe(`https://chat.example.org${MESSAGES_EMBED_LIST_PATH}`)
    expect(init).toEqual(expect.objectContaining({ redirect: 'error', credentials: 'omit', cache: 'no-store' }))
    expect(await f.list.refresh()).toBe('kept')
    const next = new MessagesEmbedList({ ...f.host, fetch: vi.fn(async () => { throw new Error('offline') }) })
    await next.start()
    next.stop()
    expect([...next.origins()]).toEqual(['https://player.example.com'])
  })

  it('keeps the origins in force for invalid lists, unexpected answers and network failures', async () => {
    const f = fixture()
    await f.list.refresh()
    for (const answer of [
      json('{"version":1,"origins":["http://player.example.com"]}'),
      json('not json'),
      json('{"version":1,"origins":[]}', { headers: { 'content-type': 'text/plain' } }),
      json('{"version":1,"origins":[]}', { status: 500 }),
      json(`{"version":1,"origins":[],"x":"${'a'.repeat(MESSAGES_EMBED_LIST_MAX_BYTES)}"}`),
    ]) {
      f.host.fetch.mockResolvedValueOnce(answer)
      expect(await f.list.refresh()).toBe('kept')
    }
    f.host.fetch.mockRejectedValueOnce(new Error('offline'))
    expect(await f.list.refresh()).toBe('kept')
    expect([...f.list.origins()]).toEqual(['https://player.example.com'])
  })

  it('empties the list when the chat site has none', async () => {
    const f = fixture()
    await f.list.refresh()
    f.host.fetch.mockResolvedValueOnce(new Response('missing', { status: 404 }))
    expect(await f.list.refresh()).toBe('emptied')
    expect(f.list.origins().size).toBe(0)
    expect(JSON.parse(f.files.cache!)).toEqual({ chatUrl: 'https://chat.example.org/', fetchedAt: expect.any(Number) as number,
      list: { version: 1, origins: [] } })
  })

  it('ignores a cached list of another chat site or one that no longer validates', async () => {
    for (const cached of [
      JSON.stringify({ chatUrl: 'https://chat-test.example.org/', list: { version: 1, origins: ['https://player.example.com'] } }),
      JSON.stringify({ chatUrl: 'https://chat.example.org/', list: { version: 1, origins: ['https://account.example.org'] } }),
      '{',
    ]) {
      const f = fixture(cached)
      f.host.fetch.mockRejectedValue(new Error('offline'))
      await f.list.start()
      f.list.stop()
      expect(f.list.origins().size).toBe(0)
    }
  })
})

describe('list age and start', () => {
  it('treats a list older than seven days as empty, cached or in force', async () => {
    let now = 1_000_000
    const host = {
      deployment,
      fetch: vi.fn(async () => new Response('{"version":1,"origins":["https://player.example.com"]}', { headers: { 'content-type': 'application/json' } })),
      readCache: vi.fn(async () => JSON.stringify({ chatUrl: 'https://chat.example.org/', fetchedAt: now - MESSAGES_EMBED_LIST_MAX_AGE_MS - 1,
        list: { version: 1, origins: ['https://old.example.com'] } })),
      writeCache: vi.fn(async (_text: string) => {}),
    }
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const list = new MessagesEmbedList(host, () => now)
    host.fetch.mockRejectedValueOnce(new Error('offline'))
    await list.start()
    list.stop()
    expect(list.origins().size).toBe(0)
    await list.refresh()
    expect([...list.origins()]).toEqual(['https://player.example.com'])
    now += MESSAGES_EMBED_LIST_MAX_AGE_MS + 1
    expect(list.origins().size).toBe(0)
  })

  it('counts a cached time in the future as now, so the list still expires', async () => {
    let now = 1_000_000_000
    const host = { deployment, fetch: vi.fn(async (): Promise<Response> => { throw new Error('offline') }),
      readCache: vi.fn(async () => JSON.stringify({ chatUrl: 'https://chat.example.org/', fetchedAt: now + 10 * 365 * 24 * 3600 * 1000,
        list: { version: 1, origins: ['https://player.example.com'] } })),
      writeCache: vi.fn(async (_text: string) => {}) }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const list = new MessagesEmbedList(host, () => now)
    await list.start()
    list.stop()
    warn.mockRestore()
    expect([...list.origins()]).toEqual(['https://player.example.com'])
    now += MESSAGES_EMBED_LIST_MAX_AGE_MS + 1
    expect(list.origins().size).toBe(0)
  })

  it('starts once however often it is asked to', async () => {
    const host = { deployment, fetch: vi.fn(async () => new Response('', { status: 404 })), readCache: vi.fn(async () => undefined),
      writeCache: vi.fn(async (_text: string) => {}) }
    const list = new MessagesEmbedList(host)
    await Promise.all([list.start(), list.start()])
    list.stop()
    expect(host.readCache).toHaveBeenCalledOnce()
    expect(host.fetch).toHaveBeenCalledOnce()
  })
})

describe('explanation page', () => {
  const text = { lang: 'zh-CN', title: '此内容需要在浏览器中打开', detail: 'VibeDev 不在聊天中显示来自 {site} 的内容。', open: '在浏览器中打开' }

  it('exists only for addresses the shell issued, and links to the blocked address in a page without script', async () => {
    const explanations = new MessagesEmbedExplanations()
    const blocked = 'https://widget.example.net/app?a=1&b="2"'
    const url = explanations.register(blocked)
    expect(url).toMatch(/^vibedev-embed:\/\/blocked\/[0-9a-f-]{36}$/u)
    expect(explanations.lookup(url)).toBe(blocked)
    expect(explanations.lookup('vibedev-embed://blocked/00000000-0000-4000-8000-000000000000')).toBeUndefined()
    expect(explanations.lookup(`vibedev-embed://blocked/?url=${encodeURIComponent(blocked)}`)).toBeUndefined()
    const page = messagesEmbedExplanation(explanations.lookup(url), text)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
    const html = await page.text()
    expect(html).not.toMatch(/<script/iu)
    expect(html).toContain('<h1>此内容需要在浏览器中打开</h1>')
    expect(html).toContain('<span class="site">https://widget.example.net</span>')
    expect(html).toContain('href="https://widget.example.net/app?a=1&amp;b=%222%22" target="_blank" rel="noopener noreferrer">在浏览器中打开</a>')
    expect(messagesEmbedExplanation(undefined, text).status).toBe(404)
  })

  it('never carries a sign-in token to the browser, and offers no link to account pages', async () => {
    const blocked = 'https://manager.example.net/?scalar_token=s3cr3t&room_id=!r:example.org#access_token=t0k3n'
    const html = await messagesEmbedExplanation(blocked, text).text()
    expect(html).not.toMatch(/s3cr3t|t0k3n/u)
    expect(html).toContain('room_id=!r:example.org')
    const account = await messagesEmbedExplanation('https://account.example.org/chat-consent?request=x', text,
      url => url.origin !== 'https://account.example.org').text()
    expect(account).not.toContain('<a ')
    expect(account).toContain('https://account.example.org')
  })

  it('offers no link for addresses that are not HTTP(S), and escapes "$" patterns in the site', async () => {
    for (const blocked of ['javascript:alert(1)', 'https://user:pass@widget.example.net/']) {
      expect(await messagesEmbedExplanation(blocked, text).text()).not.toContain('<a ')
    }
    const html = await messagesEmbedExplanation('https://widget.example.net/', { ...text, detail: 'From {site} $& $1' }).text()
    expect(html).toContain('From <span class="site">https://widget.example.net</span> $&amp; $1')
  })

  it('shows a "$" in the blocked host name as it is', async () => {
    // A replacement string would read "$`" as the text before {site}.
    const html = await messagesEmbedExplanation('https://a$`b.example/', { ...text, detail: 'from {site} inside' }).text()
    expect(html).toContain('from <span class="site">https://a$`b.example</span> inside')
  })

  it('remembers a bounded number of pages', () => {
    const explanations = new MessagesEmbedExplanations()
    const first = explanations.register('https://a.example.net/')
    for (let index = 0; index < 300; index++) explanations.register(`https://b${String(index)}.example.net/`)
    expect(explanations.lookup(first)).toBeUndefined()
  })
})
