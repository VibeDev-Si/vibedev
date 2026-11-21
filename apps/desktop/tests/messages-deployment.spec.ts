/** The Messages deployment: the checked-in selection, strict validation, and the packaged and development sources. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveDesktopMessagesDeployment } from '../scripts/desktop-messages-environment.mjs'
import { MESSAGES_DEPLOYMENT_FIELD, parseMessagesDeployment, selectMessagesDeployment } from '../src/messages-deployment.ts'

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

  it('refuses names outside config/messages, missing files and invalid JSON', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-messages-deployments-'))
    directories.push(directory)
    writeFileSync(join(directory, 'broken.json'), '{')
    for (const name of ['../test', 'Test', 'test.json', '-test']) {
      expect(() => resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: name }, directory)).toThrow(/must be off or the name/u)
    }
    expect(() => resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: 'missing' }, directory)).toThrow(/names no file/u)
    expect(() => resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: 'broken' }, directory)).toThrow(/not valid JSON/u)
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
