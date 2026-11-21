/** The Messages deployment: the checked-in selection, strict validation, and the packaged and development sources. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { resolveDesktopMessagesDeployment } from '../scripts/desktop-messages-environment.mjs'
import { MESSAGES_DEPLOYMENT_FIELD, parseMessagesDeployment, selectMessagesDeployment } from '../src/messages-deployment.ts'
import { messagesOidcCallbackUrl } from '../src/messages-policy.ts'

const CHECKED_IN = readdirSync(new URL('../config/messages/', import.meta.url)).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))

/**
 * The Matrix callback the VibeDev account plugin accepts in each build that ships a deployment: the `chatConsent.callbackUrl`
 * of the `dsh-vibedev` row in `@vibedev/dsh-defaults` (packages/vibedev/defaults/cordis.patch.yml), or, while that row sets
 * none, the plugin's default `DEFAULT_CHAT_CONSENT_CALLBACK_URL` (`@vibedev-si/dsh-vibedev` 0.11.0,
 * `src/chat-consent/contract.ts`). A new deployment needs its row here and the matching `chatConsent` in the defaults.
 */
const ACCOUNT_PLUGIN_CALLBACKS: Readonly<Record<string, string>> = {
  test: 'https://matrix-test.vibedev.studio/_synapse/client/oidc/callback',
}
const PLUGIN_DEFAULT_CALLBACK = 'https://matrix-test.vibedev.studio/_synapse/client/oidc/callback'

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
}

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe('checked-in deployments', () => {
  it('selects the test deployment the contract describes, and it passes the shell parser', async () => {
    const selected = resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: 'test' })
    expect(selected).toEqual(TEST)
    expect(parseMessagesDeployment(selected)).toEqual(TEST)
    expect(JSON.parse(await readFile(new URL('../config/messages/test.json', import.meta.url), 'utf8'))).toEqual(TEST)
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

  it('keeps the account plugin on the callback the table names, as @vibedev/dsh-defaults configures it', () => {
    type Row = { readonly id?: string; readonly config?: { readonly chatConsent?: { readonly callbackUrl?: string } } }
    const defaults = new URL('../../../packages/vibedev/defaults/cordis.patch.yml', import.meta.url)
    const patch = parse(readFileSync(defaults, 'utf8')) as ReadonlyArray<{ readonly insert?: readonly Row[] }>
    const row = patch.flatMap(operation => operation.insert ?? []).find(entry => entry.id === 'dsh-vibedev')
    expect(row, 'the dsh-vibedev row of @vibedev/dsh-defaults').toBeDefined()
    const effective = row?.config?.chatConsent?.callbackUrl ?? PLUGIN_DEFAULT_CALLBACK
    // One defaults file serves every build, so every deployment a build can ship must lead to the same callback.
    expect(new Set(Object.values(ACCOUNT_PLUGIN_CALLBACKS))).toEqual(new Set([effective]))
  })
})

describe('deployment validation', () => {
  it('keeps exactly the documented fields and allows the optional ones to be absent', () => {
    const { communityRoomAlias: _alias, supportPath: _support, ...required } = TEST
    expect(parseMessagesDeployment(required)).toEqual(required)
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
