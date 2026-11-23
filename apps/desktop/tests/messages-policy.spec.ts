/** Messages guest rules derived from the deployment: navigation, requests, authorization URLs and identities. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import {
  isMessagesCallDocument,
  isMessagesCallPage,
  isMessagesCallSfuRequest,
  isMessagesChatDocument,
  isMessagesChatRoute,
  isMessagesLeaseDocument,
  isMessagesSubject,
  isMessagesSupportRoom,
  messagesConsentCallback,
  messagesConsentHandle,
  messagesCredentialUse,
  messagesCallRequestAllowed,
  messagesCallTarget,
  messagesDownloadAllowed,
  messagesExternalUrl,
  messagesMatrixUserId,
  messagesNavigationAllowed,
  messagesPartition,
  messagesPartitionOfDirectory,
  messagesRequestAllowed,
  messagesWorkerRequest,
} from '../src/messages-policy.ts'

/** Callback cases the Host's tests read too (`apps/desktop-host/tests/messages-consent.spec.ts`). */
interface ConsentCallbackCase { readonly url: string; readonly approve: boolean; readonly valid: boolean }
const CALLBACK_CASES = (JSON.parse(readFileSync(new URL('fixtures/messages-consent-callbacks.json', import.meta.url), 'utf8')) as {
  readonly cases: readonly ConsentCallbackCase[]
}).cases

const deployment = parseMessagesDeployment({
  chatUrl: 'https://chat.example.org/',
  homeserverUrl: 'https://matrix.example.org',
  idpId: 'oidc-example',
  accountOrigins: ['https://account.example.org', 'https://api.example.org'],
  consentPageUrl: 'https://account.example.org/chat-consent',
  authorizePath: '/api/chat-oidc/authorize',
  matrixUserIdTemplate: '@example_{sub}:example.org',
  supportPath: '/api/support/room',
})
const CHAT = 'https://chat.example.org'
const MATRIX = 'https://matrix.example.org'
const HANDLE = 'h'.repeat(43)
const STATE = 's'.repeat(24)
const CODE = 'c'.repeat(43)

describe('navigation', () => {
  it('always reaches Element and the SSO pages of the configured identity provider', () => {
    for (const source of [{ kind: 'redirect' as const }, { kind: 'document' as const, url: `${CHAT}/#/home` }]) {
      expect(messagesNavigationAllowed(deployment, `${CHAT}/#/room/%21a`, source)).toBe(true)
      expect(messagesNavigationAllowed(deployment, `${CHAT}/#/login`, source)).toBe(true)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_matrix/client/v3/login/sso/redirect/oidc-example?redirectUrl=x`, source)).toBe(true)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_synapse/client/oidc/callback?state=x`, source)).toBe(true)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_matrix/client/v3/login/sso/redirect/another-idp`, source)).toBe(false)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_matrix/client/v3/sync`, source)).toBe(false)
      expect(messagesNavigationAllowed(deployment, `${CHAT}/other.html`, source)).toBe(false)
    }
  })

  it('adds a query to Element only through the sign-in redirect or the homeserver confirmation page', () => {
    const signedIn = `${CHAT}/?loginToken=x`
    expect(messagesNavigationAllowed(deployment, signedIn, { kind: 'redirect' })).toBe(true)
    expect(messagesNavigationAllowed(deployment, signedIn, { kind: 'document', url: `${MATRIX}/_synapse/client/oidc/callback?state=x` })).toBe(true)
    for (const url of [`${CHAT}/#/home`, 'https://account.example.org/chat-consent?request=x', 'about:blank#lease', 'not a url']) {
      expect(messagesNavigationAllowed(deployment, signedIn, { kind: 'document', url }), url).toBe(false)
    }
    expect(messagesNavigationAllowed(deployment, `${CHAT}/#/room/!a:example.org?via=example.org`, { kind: 'document', url: `${CHAT}/#/home` })).toBe(true)
  })

  it('reaches the account pages through sign-in redirects and account documents, never from Element', () => {
    const page = 'https://account.example.org/login?next=/chat-consent'
    const authorize = 'https://api.example.org/api/chat-oidc/authorize?client_id=synapse'
    expect(messagesNavigationAllowed(deployment, page, { kind: 'redirect' })).toBe(true)
    expect(messagesNavigationAllowed(deployment, page, { kind: 'document', url: 'https://account.example.org/chat-consent?request=x' })).toBe(true)
    expect(messagesNavigationAllowed(deployment, authorize, { kind: 'document', url: `${MATRIX}/_synapse/client/pick_idp` })).toBe(true)
    expect(messagesNavigationAllowed(deployment, page, { kind: 'document', url: `${MATRIX}/_synapse/client/pick_idp` })).toBe(false)
    expect(messagesNavigationAllowed(deployment, authorize, { kind: 'document', url: `${CHAT}/#/login` })).toBe(false)
    expect(messagesNavigationAllowed(deployment, page, { kind: 'document', url: `${CHAT}/#/login` })).toBe(false)
    expect(messagesNavigationAllowed(deployment, page, { kind: 'document', url: 'not a url' })).toBe(false)
  })

  it.each(['http://chat.example.org/', 'https://user@chat.example.org/', 'https://chat.example.org.evil.test/',
    'https://chat.example.org:8443/', 'file:///C:/secret.txt', 'https://unrelated.example/'])('stops %s', (url) => {
    expect(messagesNavigationAllowed(deployment, url, { kind: 'redirect' })).toBe(false)
  })
})

describe('requests', () => {
  it('admits the lease document, deployment origins, data and same-origin blobs', () => {
    expect(messagesRequestAllowed(deployment, 'about:blank#6f1c3b0e-8d3e-4c35-9a4f-0e2d7f8f1a22', 'mainFrame')).toBe(true)
    expect(messagesRequestAllowed(deployment, 'about:blank#other', 'mainFrame')).toBe(false)
    expect(messagesRequestAllowed(deployment, `blob:${CHAT}/6f1c3b0e`, 'mainFrame')).toBe(true)
    expect(messagesRequestAllowed(deployment, 'https://account.example.org/chat-consent?request=x', 'mainFrame')).toBe(true)
    for (const url of [`${CHAT}/bundle.js`, `${MATRIX}/_matrix/client/v3/sync`, 'https://api.example.org/v1', `blob:${MATRIX}/x`, 'data:image/png;base64,AA==', 'about:blank']) {
      expect(messagesRequestAllowed(deployment, url, 'other')).toBe(true)
    }
    for (const url of ['https://cdn.example.net/x.js', 'wss://matrix.example.org/', 'http://chat.example.org/x', 'https://user:pw@chat.example.org/', 'chrome://gpu', 'blob:https://evil.test/x']) {
      expect(messagesRequestAllowed(deployment, url, 'other')).toBe(false)
    }
  })

  it('shows chat and homeserver documents in frames, never an account page', () => {
    for (const url of [`${CHAT}/usercontent/`, `${MATRIX}/_matrix/client/v3/auth/m.login.terms/fallback/web`, `blob:${CHAT}/x`, 'about:blank', 'data:text/html,x']) {
      expect(messagesRequestAllowed(deployment, url, 'subFrame')).toBe(true)
    }
    for (const url of ['https://account.example.org/chat-consent?request=x', 'https://api.example.org/api/chat-oidc/authorize', 'https://widgets.example.net/']) {
      expect(messagesRequestAllowed(deployment, url, 'subFrame')).toBe(false)
    }
  })

  it('opens the integrations site and trusted embeds to frames and resources only', () => {
    const integrations = parseMessagesDeployment({ ...deployment, integrationsOrigin: 'https://integrations.example.org' })
    const embeds = new Set(['https://player.example.com'])
    for (const origin of ['https://integrations.example.org', 'https://player.example.com']) {
      expect(messagesRequestAllowed(integrations, `${origin}/`, 'subFrame', embeds)).toBe(true)
      expect(messagesRequestAllowed(integrations, `${origin}/api/rooms`, 'other', embeds)).toBe(true)
      // Never the chat's own document, never a navigation of it, never a credential use.
      expect(messagesRequestAllowed(integrations, `${origin}/`, 'mainFrame', embeds)).toBe(false)
      expect(messagesNavigationAllowed(integrations, `${origin}/`, { kind: 'redirect' })).toBe(false)
      expect(messagesCredentialUse(integrations, `${origin}/api/rooms`)).toBe('none')
      // Plain HTTP and other ports of the same host stay out.
      expect(messagesRequestAllowed(integrations, origin.replace('https:', 'http:'), 'subFrame', embeds)).toBe(false)
      expect(messagesRequestAllowed(integrations, `${origin}:8443/`, 'subFrame', embeds)).toBe(false)
    }
    // Without the deployment field or the list entry, both stay out.
    expect(messagesRequestAllowed(deployment, 'https://integrations.example.org/', 'subFrame')).toBe(false)
    expect(messagesRequestAllowed(integrations, 'https://player.example.com/', 'subFrame')).toBe(false)
    // The explanation page is a frame document only.
    expect(messagesRequestAllowed(deployment, 'vibedev-embed://blocked/?url=x', 'subFrame')).toBe(true)
    expect(messagesRequestAllowed(deployment, 'vibedev-embed://blocked/?url=x', 'mainFrame')).toBe(false)
    expect(messagesRequestAllowed(deployment, 'vibedev-embed://blocked/?url=x', 'other')).toBe(false)
  })

  it('knows the Element Call page by origin and path, and lets only it reach LiveKit', () => {
    const calls = parseMessagesDeployment({ ...deployment, rtc: { jwtServiceUrl: `${MATRIX}/livekit/jwt`,
      sfuUrl: `wss://${new URL(MATRIX).host}/livekit/sfu`, mediaOrigins: ['https://media.example.org'] } })
    const page = `${CHAT}/widgets/element-call/#?userId=@a:example.org&roomId=!r:example.org`
    expect(isMessagesCallPage(calls, page)).toBe(true)
    // The page itself is exactly its path; the page's own URL may move within it, never with encoded characters.
    expect(isMessagesCallPage(calls, `${CHAT}/widgets/element-call/assets/index.js`)).toBe(false)
    expect(isMessagesCallDocument(calls, `${CHAT}/widgets/element-call/room#?x`)).toBe(true)
    for (const encoded of [`${CHAT}/widgets/element-call/..%2F..%2Fusercontent/`, `${CHAT}/widgets/element-call/x;y`,
      `${CHAT}/widgets/element-call/%5C..%5Cusercontent/`]) {
      expect(isMessagesCallPage(calls, encoded), encoded).toBe(false)
      expect(isMessagesCallDocument(calls, encoded), encoded).toBe(false)
    }
    expect(isMessagesCallPage(calls, `${CHAT}/widgets/element-call/?widgetId=w&parentUrl=x#?roomId=!r:example.org`)).toBe(true)
    for (const other of [`${CHAT}/`, `${CHAT}/widgets/element-call-other/`, `${CHAT}/usercontent/`, 'https://other.example.org/widgets/element-call/']) {
      expect(isMessagesCallPage(calls, other), other).toBe(false)
    }
    expect(isMessagesCallPage(deployment, page)).toBe(false)
    // LiveKit: the JWT service, the SFU's WebSocket and its HTTPS checks, from the call page only.
    const sfu = `wss://${new URL(MATRIX).host}/livekit/sfu`
    // LiveKit's client signals on {sfuUrl}/rtc/v1 and checks …/rtc/v1/validate or …/rtc/validate when that fails.
    for (const url of [`${MATRIX}/livekit/jwt/sfu/get`, `${MATRIX}/livekit/jwt`, `${sfu}/rtc?access_token=x`, `${sfu}/rtc/v1?access_token=x`,
      `${MATRIX}/livekit/sfu/rtc/validate?access_token=x`, `${MATRIX}/livekit/sfu/rtc/v1/validate?access_token=x`,
      'https://media.example.org/avatar.png']) {
      expect(messagesCallRequestAllowed(calls, url, page), url).toBe(true)
      expect(messagesCallRequestAllowed(calls, url, `${CHAT}/`), url).toBe(false)
      expect(messagesCallRequestAllowed(calls, url, 'https://player.example.com/'), url).toBe(false)
      expect(messagesCallRequestAllowed(calls, url, undefined), url).toBe(false)
      expect(messagesCallRequestAllowed(deployment, url, page), url).toBe(false)
    }
    for (const url of ['wss://other.example.org/socket', `wss://${new URL(MATRIX).host}/`, `wss://${new URL(MATRIX).host}/livekit/sfux`,
      `ws://${new URL(MATRIX).host}/livekit/sfu/rtc`, 'http://media.example.org/avatar.png']) {
      expect(messagesCallRequestAllowed(calls, url, page), url).toBe(false)
    }
    // LiveKit's own query token on the SFU's requests from the call page is not the Matrix access token.
    expect(isMessagesCallSfuRequest(calls, `${MATRIX}/livekit/sfu/rtc/validate?access_token=x`, page)).toBe(true)
    expect(isMessagesCallSfuRequest(calls, `${sfu}/rtc?access_token=x`, page)).toBe(true)
    expect(isMessagesCallSfuRequest(calls, `${MATRIX}/livekit/sfu/rtc/validate?access_token=x`, `${CHAT}/`)).toBe(false)
    expect(isMessagesCallSfuRequest(calls, `${MATRIX}/livekit/jwt/sfu/get`, page)).toBe(false)
    expect(isMessagesCallSfuRequest(calls, `${MATRIX}/_matrix/client/v3/sync?access_token=x`, page)).toBe(false)
    // LiveKit's exact paths only: signalling over WSS, the connection check over HTTPS, nothing else below the SFU's path.
    expect(messagesCallTarget(calls, `${sfu}/rtc/v1?access_token=x`)).toBe('sfu')
    expect(messagesCallTarget(calls, `${MATRIX}/livekit/sfu/rtc/v1/validate`)).toBe('sfu')
    expect(messagesCallTarget(calls, `${MATRIX}/livekit/jwt/sfu/get`)).toBe('jwt')
    for (const url of [`${sfu}/rtc/validate`, `${MATRIX}/livekit/sfu/rtc`, `${sfu}/rtc/x`, `${sfu}/twirp/livekit.RoomService/ListRooms`,
      `${sfu}/..%2F..%2F_synapse/admin/x`, `${MATRIX}/livekit/sfu/..%2F..%2F_matrix/client/v3/sync`, `${MATRIX}/livekit/jwt/..%2F..%2F_synapse`,
      `${MATRIX}/livekit/jwt;x`]) {
      expect(messagesCallTarget(calls, url), url).toBeUndefined()
    }
    // Every other WebSocket stays refused, also on the chat and homeserver origins.
    expect(messagesRequestAllowed(calls, `${sfu}/rtc`, 'other')).toBe(false)
    // The JWT service, LiveKit's checks and avatars on the homeserver origin pass by the homeserver rule anyway.
    expect(messagesRequestAllowed(calls, `${MATRIX}/livekit/jwt/sfu/get`, 'other')).toBe(true)
    expect(messagesRequestAllowed(calls, `${MATRIX}/_matrix/client/v1/media/thumbnail/example.org/a`, 'other')).toBe(true)
    expect(messagesRequestAllowed(calls, `wss://${new URL(CHAT).host}/`, 'other')).toBe(false)
    // The call page is a frame of the chat origin, never the chat's main document.
    expect(messagesRequestAllowed(calls, page, 'subFrame')).toBe(true)
    expect(messagesNavigationAllowed(calls, page, { kind: 'redirect' })).toBe(false)
  })

  it('verifies tokens sent to the homeserver and the support endpoint and always lets logout through', () => {
    expect(messagesCredentialUse(deployment, `${MATRIX}/_matrix/client/v3/sync`)).toBe('verify')
    expect(messagesCredentialUse(deployment, `${MATRIX}/_matrix/client/v3/logout`)).toBe('logout')
    expect(messagesCredentialUse(deployment, `${MATRIX}/_matrix/client/r0/logout/all`)).toBe('logout')
    expect(messagesCredentialUse(deployment, `${CHAT}/api/support/room`)).toBe('verify')
    expect(messagesCredentialUse(deployment, `${CHAT}/config.json`)).toBe('none')
    expect(messagesCredentialUse(deployment, 'https://api.example.org/v1/me')).toBe('none')
  })

  it('lets a service worker read only authenticated media and the version list', () => {
    for (const path of ['/_matrix/client/versions', '/_matrix/client/v1/media/download/example.org/abc',
      '/_matrix/client/v1/media/thumbnail/example.org/abc?width=32', '/_matrix/media/v3/download/example.org/abc']) {
      expect(messagesWorkerRequest(deployment, `${MATRIX}${path}`, 'GET')).toBe(true)
    }
    expect(messagesWorkerRequest(deployment, `${MATRIX}/_matrix/client/v1/media/download/example.org/abc`, 'POST')).toBe(false)
    expect(messagesWorkerRequest(deployment, `${MATRIX}/_matrix/client/v3/sync`, 'GET')).toBe(false)
    expect(messagesWorkerRequest(deployment, `${CHAT}/_matrix/client/versions`, 'GET')).toBe(false)
  })
})

describe('authorization URLs', () => {
  it('recognizes only the exact authorization page with one request handle', () => {
    const page = `https://account.example.org/chat-consent?request=${HANDLE}`
    expect(messagesConsentHandle(deployment, page)).toBe(HANDLE)
    for (const url of [`${page}&request=${HANDLE}`, `${page}&timezone=UTC`, `${page}#x`, `https://api.example.org/chat-consent?request=${HANDLE}`,
      `https://account.example.org/chat-consent/?request=${HANDLE}`, `https://account.example.org/chat-consent?request=${'h'.repeat(42)}`,
      `https://account.example.org/chat-consent?request=${HANDLE}${'x'.repeat(1024)}`]) {
      expect(messagesConsentHandle(deployment, url)).toBeUndefined()
    }
  })

  const callbackRows = CALLBACK_CASES.map(entry => [entry.url, entry.approve, entry] as const)
  it.each(callbackRows)('decides the callback %j (approve %s) as the account plugin does', (_url, _approve, entry) => {
    const url = entry.url.replaceAll('{homeserver}', MATRIX).replaceAll('{homeserver-upper}', 'https://MATRIX.example.org')
      .replaceAll('{homeserver-user}', 'https://user@matrix.example.org').replaceAll('{homeserver-http}', 'http://matrix.example.org')
      .replaceAll('{state}', STATE).replaceAll('{code}', CODE).replaceAll('{long}', 'x'.repeat(1024))
    expect(messagesConsentCallback(deployment, url, entry.approve)).toBe(entry.valid ? url : undefined)
  })

  it('accepts a callback only on the deployment homeserver', () => {
    const approved = `${MATRIX}/_synapse/client/oidc/callback?state=${STATE}&code=${CODE}`
    expect(messagesConsentCallback(deployment, approved, true)).toBe(approved)
    expect(messagesConsentCallback(deployment, approved.replace(MATRIX, CHAT), true)).toBeUndefined()
    expect(messagesConsentCallback(deployment, approved.replace(MATRIX, 'https://matrix.example.net'), true)).toBeUndefined()
  })
})

describe('guest documents', () => {
  it('opens Element rooms, users and home without a query, and the blank lease page', () => {
    // The Messages plugin opens the community room as `#/room/%23alias%3Aserver`; Element's address bar shows `#/room/#alias:server`.
    for (const url of [`${CHAT}/`, `${CHAT}/#/home`, `${CHAT}/#/room/%23community%3Aexample.org`, `${CHAT}/#/room/#community:example.org`,
      `${CHAT}/#/room/!a:example.org/$event?via=example.org`, `${CHAT}/#/user/@ada:example.org`, `${CHAT}/index.html#/home`]) {
      expect(isMessagesChatRoute(deployment, url), url).toBe(true)
    }
    for (const url of [`${CHAT}/?loginToken=x`, `${CHAT}/?#/home`, `${CHAT}/#/login`, `${CHAT}/#/register`, `${CHAT}/#/start_sso`,
      `${CHAT}/#/room/`, `${CHAT}/#/rooms/x`, `${CHAT}/config.json`, `${MATRIX}/#/home`, 'javascript:alert(1)']) {
      expect(isMessagesChatRoute(deployment, url), url).toBe(false)
    }
    expect(isMessagesLeaseDocument('about:blank#6f1c3b0e-8d3e-4c35-9a4f-0e2d7f8f1a22')).toBe(true)
    expect(isMessagesLeaseDocument('about:blank#lease')).toBe(false)
  })

  it('recognizes the Messages partitions Electron stores, of any account', () => {
    const partition = messagesPartition(deployment, '8451')
    expect(messagesPartitionOfDirectory(partition.slice('persist:'.length))).toBe(partition)
    for (const directory of ['vdm-', 'vdm-XYZ', 'dsh-sidebar-browser-1', `vdm-${'a'.repeat(33)}`, 'persist:vdm-0']) {
      expect(messagesPartitionOfDirectory(directory)).toBeUndefined()
    }
  })
})

describe('identities', () => {
  it('maps each VibeDev user to its Matrix id and a stable, deployment-specific partition', () => {
    expect(isMessagesSubject('8451')).toBe(true)
    for (const value of ['0', '0123', '1'.repeat(20), 'abc', 8451]) expect(isMessagesSubject(value)).toBe(false)
    expect(messagesMatrixUserId(deployment, '8451')).toBe('@example_8451:example.org')
    expect(messagesPartition(deployment, '8451')).toMatch(/^persist:vdm-[a-f0-9]{32}$/u)
    expect(messagesPartition(deployment, '8451')).toBe(messagesPartition(deployment, '8451'))
    expect(messagesPartition(deployment, '8451')).not.toBe(messagesPartition(deployment, '8452'))
    const other = parseMessagesDeployment({ ...deployment, homeserverUrl: 'https://matrix.example.net' })
    expect(messagesPartition(other, '8451')).not.toBe(messagesPartition(deployment, '8451'))
  })

  it('recognizes the Element document, external links and support rooms', () => {
    expect(isMessagesChatDocument(deployment, `${CHAT}/#/room/x`)).toBe(true)
    expect(isMessagesChatDocument(deployment, `${CHAT}/index.html`)).toBe(true)
    expect(isMessagesChatDocument(deployment, `${CHAT}/usercontent/`)).toBe(false)
    expect(messagesExternalUrl('https://example.net/a b')).toBe('https://example.net/a%20b')
    expect(messagesExternalUrl('http://example.net/')).toBe('http://example.net/')
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@example.net/', 'not a url']) expect(messagesExternalUrl(url)).toBeUndefined()
    expect(isMessagesSupportRoom(deployment, '!opaque_Room-1')).toBe(true)
    expect(isMessagesSupportRoom(deployment, '!opaque:example.org')).toBe(true)
    expect(isMessagesSupportRoom(deployment, '!opaque:other.example')).toBe(false)
    expect(isMessagesSupportRoom(deployment, '#/login')).toBe(false)
    expect(isMessagesSupportRoom(deployment, 42)).toBe(false)
  })

  it('accepts downloads from the chat and homeserver origins and from Element\'s sandboxed attachment frame only', () => {
    for (const url of [`${MATRIX}/_matrix/client/v1/media/download/example.org/abc`, `blob:${CHAT}/0b6c1f0e-1d7e-4f1f-9d1c-2f0f7a0b2c3d`,
      'blob:null/0b6c1f0e-1d7e-4f1f-9d1c-2f0f7a0b2c3d', `${CHAT}/export.zip`]) {
      expect(messagesDownloadAllowed(deployment, url), url).toBe(true)
    }
    for (const url of ['data:text/plain,hello', 'https://tracker.example.net/x', 'blob:https://player.example.com/0b6c',
      'http://matrix.example.org/x', 'file:///C:/x', 'javascript:alert(1)', 'not a url']) {
      expect(messagesDownloadAllowed(deployment, url), url).toBe(false)
    }
  })
})
