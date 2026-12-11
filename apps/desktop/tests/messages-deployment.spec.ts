/** The Messages deployment: the checked-in selection, strict validation, and the packaged and development sources. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { resolveDesktopMessagesDeployment } from '../scripts/desktop-messages-environment.mjs'
import { MESSAGES_DEPLOYMENT_FIELD, parseMessagesDeployment, selectMessagesDeployment } from '../src/messages-deployment.ts'
import { messagesOidcCallbackUrl } from '../src/messages-policy.ts'

const CHECKED_IN = readdirSync(new URL('../config/messages/', import.meta.url)).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))

/**
 * The Matrix callback the VibeDev account plugin must accept in a build that ships each deployment. `production` is what
 * release builds ship (`.github/workflows/vibedev-release.yml`), so its callback must be the account plugin's effective
 * default: the `chatConsent.callbackUrl` of the `dsh-vibedev` row in `@vibedev/dsh-defaults`
 * (packages/vibedev/defaults/cordis.patch.yml), or, while that row sets none, the plugin's own default. `test` is kept for
 * internal builds until the test chat site is retired; such a build configures the account plugin's
 * `chatConsent.callbackUrl` with the test callback for native one-time consent, so it is not checked against the defaults.
 * A new deployment needs its row here.
 */
const ACCOUNT_PLUGIN_CALLBACKS: Readonly<Record<string, string>> = {
  production: 'https://matrix.vibedev.studio/_synapse/client/oidc/callback',
  test: 'https://matrix-test.vibedev.studio/_synapse/client/oidc/callback',
}
/**
 * `DEFAULT_CHAT_CONSENT_CALLBACK_URL` of `@vibedev-si/dsh-vibedev` 0.13.2 (`src/chat-consent/contract.ts`, unchanged
 * since 0.11.0; `lib/index.js` of the bundled 0.13.2 archive), the version the desktop bundles: the production homeserver's
 * callback (design/messages-port/production.md, 2026-11-22). Update it with the account plugin version the desktop bundles.
 */
const PLUGIN_DEFAULT_CALLBACK = 'https://matrix.vibedev.studio/_synapse/client/oidc/callback'

/** The account plugin version the desktop bundles, from the pin in `@vibedev/dsh-defaults` (see check-bundled-plugins). */
function bundledAccountPluginVersion(): string | undefined {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../../../packages/vibedev/defaults/package.json', import.meta.url), 'utf8'))
  if (typeof manifest !== 'object' || manifest === null || !('dependencies' in manifest)) return undefined
  const dependencies = manifest.dependencies
  if (typeof dependencies !== 'object' || dependencies === null || !('@vibedev-si/dsh-vibedev' in dependencies)) return undefined
  const version = dependencies['@vibedev-si/dsh-vibedev']
  return typeof version === 'string' ? version : undefined
}

/**
 * The deployment each settings file of `.github/workflows/vibedev-release.yml` selects: Windows, the macOS Computer Use
 * helper, macOS arm64 and x64, and Linux x64.
 */
function releaseDeployments(): string[] {
  const workflow = readFileSync(new URL('../../../.github/workflows/vibedev-release.yml', import.meta.url), 'utf8')
  // Setting lines only: the dotenv heredoc line and the settings object entries, not the comments that name them.
  return [...workflow.matchAll(/^\s*DSH_DESKTOP_MESSAGES(?:=|: ')([a-z0-9-]+)/gmu)].map(match => match[1]!)
}

const PRODUCTION = {
  chatUrl: 'https://chat.vibedev.studio/',
  homeserverUrl: 'https://matrix.vibedev.studio',
  idpId: 'oidc-vibedev',
  accountOrigins: ['https://vibedev.studio', 'https://api.vibedev.studio'],
  consentPageUrl: 'https://vibedev.studio/vibedev-chat-consent',
  authorizePath: '/api/v1/vibedev/chat-oidc/authorize',
  matrixUserIdTemplate: '@vibedev_{sub}:matrix.vibedev.studio',
  communityRoomAlias: '#vibedev-community:matrix.vibedev.studio',
  supportPath: '/api/support/room',
  // Release order: a desktop that admits this origin ships before Element's configuration points at it.
  integrationsOrigin: 'https://integrations.vibedev.studio',
  // Release order: a desktop with these services ships before Element there uses Element Call exclusively; until then
  // Element loads no call page and these grant nothing.
  rtc: { jwtServiceUrl: 'https://matrix.vibedev.studio/livekit/jwt', sfuUrl: 'wss://matrix.vibedev.studio/livekit/sfu' },
}

const TEST = {
  chatUrl: 'https://chat-test.vibedev.studio/',
  homeserverUrl: 'https://matrix-test.vibedev.studio',
  idpId: 'oidc-vibedev-test',
  accountOrigins: ['https://vibedev.studio', 'https://api.vibedev.studio'],
  consentPageUrl: 'https://vibedev.studio/vibedev-chat-consent',
  authorizePath: '/api/v1/vibedev/chat-oidc/authorize',
  matrixUserIdTemplate: '@vibedev_{sub}:matrix-test.vibedev.studio',
  communityRoomAlias: '#vibedev-community-test:matrix-test.vibedev.studio',
  supportPath: '/api/support/room',
  // The test site's LiveKit services, as ops' test calls use them.
  rtc: { jwtServiceUrl: 'https://matrix-test.vibedev.studio/livekit/jwt', sfuUrl: 'wss://matrix-test.vibedev.studio/livekit/sfu' },
}

const RTC = { jwtServiceUrl: 'https://matrix-test.vibedev.studio/livekit/jwt', sfuUrl: 'wss://matrix-test.vibedev.studio/livekit/sfu' }

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe('checked-in deployments', () => {
  it('selects the test deployment the contract describes, and it passes the shell parser', async () => {
    const selected = resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: 'test' })
    expect(selected).toEqual(TEST)
    expect(parseMessagesDeployment(selected)).toEqual(TEST)
    expect(JSON.parse(await readFile(new URL('../config/messages/test.json', import.meta.url), 'utf8'))).toEqual(TEST)
  })

  it('selects the production deployment production.md describes, and it passes the shell parser', async () => {
    const selected = resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: 'production' })
    expect(selected).toEqual(PRODUCTION)
    expect(parseMessagesDeployment(selected)).toEqual(PRODUCTION)
    expect(JSON.parse(await readFile(new URL('../config/messages/production.json', import.meta.url), 'utf8'))).toEqual(PRODUCTION)
    expect(messagesOidcCallbackUrl(parseMessagesDeployment(selected))).toBe('https://matrix.vibedev.studio/_synapse/client/oidc/callback')
  })

  it.each([undefined, '', 'off'])('selects nothing for %j', (value) => {
    expect(resolveDesktopMessagesDeployment(value === undefined ? {} : { DSH_DESKTOP_MESSAGES: value })).toBeUndefined()
  })

  it('refuses names outside config/messages, missing files, unreadable files and invalid JSON, keeping the cause', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-messages-deployments-'))
    directories.push(directory)
    writeFileSync(join(directory, 'broken.json'), '{')
    mkdirSync(join(directory, 'folder.json'))
    for (const name of ['../test', 'Test', 'test.json', '-test']) {
      expect(() => resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: name }, directory)).toThrow(/must be off or the name/u)
    }
    const failure = (name: string): Error => {
      try {
        resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: name }, directory)
      } catch (error) {
        if (error instanceof Error) return error
      }
      throw new Error(`${name} was accepted`)
    }
    const missing = failure('missing')
    expect(missing.message).toMatch(/names no file/u)
    expect(missing.cause).toMatchObject({ code: 'ENOENT' })
    const unreadable = failure('folder')
    expect(unreadable.message).toMatch(/could not be read/u)
    expect(unreadable.cause).toMatchObject({ code: 'EISDIR' })
    const broken = failure('broken')
    expect(broken.message).toMatch(/not valid JSON/u)
    expect(broken.cause).toBeInstanceOf(SyntaxError)
  })

  it.each(CHECKED_IN)('passes the shell parser for config/messages/%s.json, as packaging --check and the launcher do', (name) => {
    expect(() => parseMessagesDeployment(resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: name }))).not.toThrow()
  })

  it.each(CHECKED_IN)('leads consent for config/messages/%s.json to the callback the account plugin accepts in that build', (name) => {
    const deployment = parseMessagesDeployment(resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: name }))
    expect(ACCOUNT_PLUGIN_CALLBACKS, `add ${name} and sync chatConsent of dsh-vibedev in @vibedev/dsh-defaults`).toHaveProperty(name)
    expect(messagesOidcCallbackUrl(deployment)).toBe(ACCOUNT_PLUGIN_CALLBACKS[name])
  })

  it('ships the production deployment from every release target', () => {
    // Windows `.env.windows`, the `.env.macos` settings objects of the helper job and both macOS jobs, and Linux `.env.linux`.
    expect(releaseDeployments()).toEqual(['production', 'production', 'production', 'production', 'production'])
  })

  it('keeps the account plugin default on the callback of the deployment release builds ship', () => {
    type Row = { readonly id?: string; readonly config?: { readonly chatConsent?: { readonly callbackUrl?: string } } }
    const defaults = fileURLToPath(new URL('../../../packages/vibedev/defaults/cordis.patch.yml', import.meta.url))
    // Read as the launcher reads a bundle patch, in the Loader's dialect: a row may carry a `!!js` value.
    const patch = loadOverlayPatches('test', defaults) as ReadonlyArray<{ readonly insert?: readonly Row[] }>
    const row = patch.flatMap(operation => operation.insert ?? []).find(entry => entry.id === 'dsh-vibedev')
    expect(row, 'the dsh-vibedev row of @vibedev/dsh-defaults').toBeDefined()
    const effective = row?.config?.chatConsent?.callbackUrl ?? PLUGIN_DEFAULT_CALLBACK
    // One defaults file serves every build; release builds ship one deployment, which must lead to that callback.
    for (const name of new Set(releaseDeployments())) expect(ACCOUNT_PLUGIN_CALLBACKS[name], name).toBe(effective)
    // PLUGIN_DEFAULT_CALLBACK states the default of this version; a new pin needs that constant checked again.
    expect(bundledAccountPluginVersion(), 'the account plugin version whose default PLUGIN_DEFAULT_CALLBACK names').toBe('0.13.2')
  })
})

describe('deployment validation', () => {
  it('keeps exactly the documented fields and allows the optional ones to be absent', () => {
    const { communityRoomAlias: _alias, supportPath: _support, rtc: _rtc, ...required } = TEST
    expect(parseMessagesDeployment(required)).toEqual(required)
    const integrations = { ...TEST, integrationsOrigin: 'https://integrations-test.vibedev.studio' }
    expect(parseMessagesDeployment(integrations)).toEqual(integrations)
    expect(parseMessagesDeployment({ ...TEST, rtc: RTC }).rtc).toEqual(RTC)
    const media = { ...RTC, mediaOrigins: ['https://media-test.vibedev.studio'] }
    expect(parseMessagesDeployment({ ...TEST, rtc: media }).rtc).toEqual(media)
    // A bare origin may leave out its "/"; the parsed deployment holds the canonical form.
    expect(parseMessagesDeployment({ ...TEST, rtc: { ...RTC, sfuUrl: 'wss://matrix-test.vibedev.studio' } }).rtc?.sfuUrl)
      .toBe('wss://matrix-test.vibedev.studio/')
    expect(Object.isFrozen(parseMessagesDeployment(TEST))).toBe(true)
  })

  it.each([
    ['a non-object', null, /must be a JSON object/u],
    ['an unknown field', { ...TEST, extra: true }, /extra is not a deployment field/u],
    ['a missing field', { ...TEST, idpId: undefined }, /idpId is required/u],
    ['a chat URL over HTTP', { ...TEST, chatUrl: 'http://chat-test.vibedev.studio/' }, /chatUrl must be an HTTPS URL/u],
    ['a chat URL with a path', { ...TEST, chatUrl: 'https://chat-test.vibedev.studio/app/' }, /chatUrl must be an origin followed by/u],
    ['a chat URL without the slash', { ...TEST, chatUrl: 'https://chat-test.vibedev.studio' }, /chatUrl must be an origin followed by/u],
    ['credentials in the chat URL', { ...TEST, chatUrl: 'https://user@chat-test.vibedev.studio/' }, /without credentials/u],
    ['a homeserver with a trailing slash', { ...TEST, homeserverUrl: 'https://matrix-test.vibedev.studio/' }, /homeserverUrl must hold origins/u],
    ['an identity provider with a slash', { ...TEST, idpId: 'oidc/vibedev' }, /idpId must be a Synapse/u],
    ['no account origins', { ...TEST, accountOrigins: [] }, /accountOrigins must list one to eight/u],
    ['a repeated account origin', { ...TEST, accountOrigins: ['https://vibedev.studio', 'https://vibedev.studio'] }, /must not repeat/u],
    ['the chat origin as an account origin', { ...TEST, accountOrigins: ['https://vibedev.studio', 'https://chat-test.vibedev.studio'] }, /must not include the chat/u],
    ['an account origin with a path', { ...TEST, accountOrigins: ['https://vibedev.studio/login'] }, /accountOrigins must hold origins/u],
    ['a consent page on another origin', { ...TEST, consentPageUrl: 'https://example.org/vibedev-chat-consent' }, /consentPageUrl must be a page path/u],
    ['a consent page with a query', { ...TEST, consentPageUrl: 'https://vibedev.studio/vibedev-chat-consent?x=1' }, /without credentials, query or fragment/u],
    ['a relative authorization path', { ...TEST, authorizePath: 'api/v1/authorize' }, /authorizePath must be an absolute path/u],
    ['a template without {sub}', { ...TEST, matrixUserIdTemplate: '@vibedev:matrix-test.vibedev.studio' }, /matrixUserIdTemplate/u],
    ['a template with {sub} twice', { ...TEST, matrixUserIdTemplate: '@{sub}_{sub}:matrix-test.vibedev.studio' }, /matrixUserIdTemplate/u],
    ['an upper-case localpart', { ...TEST, matrixUserIdTemplate: '@VibeDev_{sub}:matrix-test.vibedev.studio' }, /matrixUserIdTemplate/u],
    ['{sub} in the server name', { ...TEST, matrixUserIdTemplate: '@vibedev:{sub}.vibedev.studio' }, /matrixUserIdTemplate/u],
    ['a room id as the community alias', { ...TEST, communityRoomAlias: '!room:matrix-test.vibedev.studio' }, /communityRoomAlias must be a Matrix room alias/u],
    ['a support path with a query', { ...TEST, supportPath: '/api/support/room?x=1' }, /supportPath must be an absolute path/u],
    ['whitespace in a field', { ...TEST, authorizePath: '/api/v1/ authorize' }, /without whitespace/u],
    ['an integrations site over HTTP', { ...TEST, integrationsOrigin: 'http://integrations.vibedev.studio' }, /integrationsOrigin must be an HTTPS URL/u],
    ['an integrations site with a path', { ...TEST, integrationsOrigin: 'https://integrations.vibedev.studio/api' }, /integrationsOrigin must hold origins/u],
    ['the chat site as the integrations site', { ...TEST, integrationsOrigin: 'https://chat-test.vibedev.studio' }, /integrationsOrigin must not be the chat/u],
    ['the homeserver as the integrations site', { ...TEST, integrationsOrigin: 'https://matrix-test.vibedev.studio' }, /integrationsOrigin must not be the chat/u],
    ['an account origin as the integrations site', { ...TEST, integrationsOrigin: 'https://api.vibedev.studio' }, /integrationsOrigin must not be the chat/u],
    ['rtc that is not an object', { ...TEST, rtc: 'wss://livekit-test.vibedev.studio' }, /rtc must be an object/u],
    ['an unknown rtc field', { ...TEST, rtc: { ...RTC, turnUrl: 'turn:x' } }, /rtc\.turnUrl is not an rtc field/u],
    ['a JWT service over HTTP', { ...TEST, rtc: { ...RTC, jwtServiceUrl: 'http://matrix-test.vibedev.studio/livekit/jwt' } }, /rtc\.jwtServiceUrl must be/u],
    ['a JWT service with a query', { ...TEST, rtc: { ...RTC, jwtServiceUrl: 'https://matrix-test.vibedev.studio/livekit/jwt?x=1' } }, /canonical form/u],
    ['a JWT service on an account origin', { ...TEST, rtc: { ...RTC, jwtServiceUrl: 'https://api.vibedev.studio/livekit/jwt' } }, /rtc\.jwtServiceUrl must be on the homeserver origin/u],
    ['a JWT service on the chat site', { ...TEST, rtc: { ...RTC, jwtServiceUrl: 'https://chat-test.vibedev.studio/jwt' } }, /rtc\.jwtServiceUrl must be on the homeserver origin/u],
    ['an SFU on an account origin', { ...TEST, rtc: { ...RTC, sfuUrl: 'wss://vibedev.studio/sfu' } }, /rtc\.sfuUrl must be on the homeserver's host/u],
    ['an SFU on another host', { ...TEST, rtc: { ...RTC, sfuUrl: 'wss://livekit-test.vibedev.studio' } }, /rtc\.sfuUrl must be on the homeserver's host/u],
    ['an SFU path with an encoded slash', { ...TEST, rtc: { ...RTC, sfuUrl: 'wss://matrix-test.vibedev.studio/livekit/sfu%2Fx' } }, /rtc\.sfuUrl must not hold/u],
    ['the chat origin among the media origins', { ...TEST, rtc: { ...RTC, mediaOrigins: ['https://chat-test.vibedev.studio'] } }, /rtc\.mediaOrigins must not include/u],
    ['a missing SFU', { ...TEST, rtc: { jwtServiceUrl: RTC.jwtServiceUrl } }, /rtc\.sfuUrl must be a WSS URL/u],
    ['media origins that are not a list', { ...TEST, rtc: { ...RTC, mediaOrigins: 'https://media.vibedev.studio' } }, /rtc\.mediaOrigins must list/u],
    ['a media origin with a path', { ...TEST, rtc: { ...RTC, mediaOrigins: ['https://media.vibedev.studio/a'] } }, /rtc\.mediaOrigins must hold origins/u],
    ['an account origin among the media origins', { ...TEST, rtc: { ...RTC, mediaOrigins: ['https://vibedev.studio'] } }, /rtc\.mediaOrigins must not include/u],
    ['an SFU over plain WebSocket', { ...TEST, rtc: { ...RTC, sfuUrl: 'ws://matrix-test.vibedev.studio/livekit/sfu' } }, /rtc\.sfuUrl must be a WSS URL/u],
    ['an SFU with credentials', { ...TEST, rtc: { ...RTC, sfuUrl: 'wss://user:pw@matrix-test.vibedev.studio/livekit/sfu' } }, /rtc\.sfuUrl must be a WSS URL in canonical form/u],
  ])('refuses %s', (_name, value, message) => {
    expect(() => parseMessagesDeployment(value)).toThrow(message)
  })
})

describe('deployment selection', () => {
  it('reads a packaged build only from its manifest field', () => {
    expect(selectMessagesDeployment(true, { name: '@vibedev/app-desktop' }, JSON.stringify(TEST))).toBeUndefined()
    expect(selectMessagesDeployment(true, { [MESSAGES_DEPLOYMENT_FIELD]: TEST }, undefined)).toEqual(TEST)
    expect(() => selectMessagesDeployment(true, { [MESSAGES_DEPLOYMENT_FIELD]: { ...TEST, idpId: '' } }, undefined)).toThrow(/idpId/u)
    expect(selectMessagesDeployment(true, null, undefined)).toBeUndefined()
  })

  it('reads an unpackaged launch only from the launcher handoff', () => {
    expect(selectMessagesDeployment(false, { [MESSAGES_DEPLOYMENT_FIELD]: TEST }, undefined)).toBeUndefined()
    expect(selectMessagesDeployment(false, {}, '')).toBeUndefined()
    expect(selectMessagesDeployment(false, {}, JSON.stringify(TEST))).toEqual(TEST)
    expect(() => selectMessagesDeployment(false, {}, '{')).toThrow(/not JSON/u)
  })
})
