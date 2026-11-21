/** Messages guest rules derived from the deployment: navigation, requests, authorization URLs and identities. */
import { describe, expect, it } from 'vitest'
import { parseMessagesDeployment } from '../src/messages-deployment.ts'
import {
  isMessagesChatDocument,
  isMessagesSubject,
  isMessagesSupportRoom,
  messagesConsentCallback,
  messagesConsentHandle,
  messagesCredentialUse,
  messagesExternalUrl,
  messagesMatrixUserId,
  messagesNavigationAllowed,
  messagesPartition,
  messagesRequestAllowed,
  messagesWorkerRequest,
} from '../src/messages-policy.ts'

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
      expect(messagesNavigationAllowed(deployment, `${CHAT}/?loginToken=x`, source)).toBe(true)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_matrix/client/v3/login/sso/redirect/oidc-example?redirectUrl=x`, source)).toBe(true)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_synapse/client/oidc/callback?state=x`, source)).toBe(true)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_matrix/client/v3/login/sso/redirect/another-idp`, source)).toBe(false)
      expect(messagesNavigationAllowed(deployment, `${MATRIX}/_matrix/client/v3/sync`, source)).toBe(false)
      expect(messagesNavigationAllowed(deployment, `${CHAT}/other.html`, source)).toBe(false)
    }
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
    expect(messagesRequestAllowed(deployment, 'about:blank#6f1c3b0e-8d3e-4c35-9a4f-0e2d7f8f1a22', true)).toBe(true)
    expect(messagesRequestAllowed(deployment, 'about:blank#other', true)).toBe(false)
    expect(messagesRequestAllowed(deployment, `blob:${CHAT}/6f1c3b0e`, true)).toBe(true)
    expect(messagesRequestAllowed(deployment, 'https://account.example.org/chat-consent?request=x', true)).toBe(true)
    for (const url of [`${CHAT}/bundle.js`, `${MATRIX}/_matrix/client/v3/sync`, 'https://api.example.org/v1', `blob:${MATRIX}/x`, 'data:image/png;base64,AA==', 'about:blank']) {
      expect(messagesRequestAllowed(deployment, url, false)).toBe(true)
    }
    for (const url of ['https://cdn.example.net/x.js', 'wss://matrix.example.org/', 'http://chat.example.org/x', 'https://user:pw@chat.example.org/', 'chrome://gpu', 'blob:https://evil.test/x']) {
      expect(messagesRequestAllowed(deployment, url, false)).toBe(false)
    }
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

  it('accepts only the homeserver callback with the state and the answer that matches the choice', () => {
    const approved = `${MATRIX}/_synapse/client/oidc/callback?state=${STATE}&code=${CODE}`
    const refused = `${MATRIX}/_synapse/client/oidc/callback?error=access_denied&state=${STATE}`
    expect(messagesConsentCallback(deployment, approved, true)).toBe(approved)
    expect(messagesConsentCallback(deployment, refused, false)).toBe(refused)
    expect(messagesConsentCallback(deployment, approved, false)).toBeUndefined()
    expect(messagesConsentCallback(deployment, refused, true)).toBeUndefined()
    for (const url of [`${approved}&state=${STATE}`, `${approved}&extra=1`, `${approved}#x`, approved.replace(MATRIX, CHAT),
      approved.replace('/oidc/callback', '/oidc/other'), approved.replace(STATE, 'short'), approved.replace(CODE, 'c'.repeat(42)),
      approved.replace('https:', 'http:'), `${approved}${'&'.repeat(1024)}`]) {
      expect(messagesConsentCallback(deployment, url, true)).toBeUndefined()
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
})
