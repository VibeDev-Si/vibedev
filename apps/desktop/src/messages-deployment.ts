/**
 * The deployment of the native Messages feature: the Element site, its Matrix homeserver and the VibeDev pages of the
 * chat authorization. Packaged builds carry it in the manifest field {@link MESSAGES_DEPLOYMENT_FIELD}, which packaging
 * writes from `config/messages/<DSH_DESKTOP_MESSAGES>.json`; an unpackaged launch receives the same document from the
 * development launcher. A shell without a deployment registers no Messages IPC, exposes no Messages bridge and
 * configures no Messages partition. A document that is present but invalid stops startup.
 */

/** Manifest field that holds the packaged deployment. */
export const MESSAGES_DEPLOYMENT_FIELD = 'dshMessagesDeployment'

/** Variable in which the development launcher hands the selected deployment's JSON to an unpackaged main process. */
export const MESSAGES_DEPLOYMENT_ENV = 'DSH_DESKTOP_MESSAGES_DEPLOYMENT'

/** Deployment fields shared with the Messages plugin; every URL is HTTPS without credentials. */
export interface MessagesDeployment {
  /** Element site: an origin followed by `/`, for example `https://chat-test.vibedev.studio/`. */
  readonly chatUrl: string
  /** Matrix homeserver origin, for example `https://matrix-test.vibedev.studio`. */
  readonly homeserverUrl: string
  /** Synapse SSO identity provider id served by the VibeDev gateway. */
  readonly idpId: string
  /** Origins of the VibeDev sign-in and authorization pages; none of them is the chat or homeserver origin. */
  readonly accountOrigins: readonly string[]
  /** Authorization page the gateway redirects to with `?request=<handle>`; its origin is an account origin. */
  readonly consentPageUrl: string
  /** Path of the gateway's chat OIDC authorization endpoint on the account origins. */
  readonly authorizePath: string
  /** Matrix user id of a VibeDev user, `{sub}` standing for the VibeDev user id, for example `@vibedev_{sub}:example.org`. */
  readonly matrixUserIdTemplate: string
  /** Community room alias on the homeserver's server name. */
  readonly communityRoomAlias?: string
  /** Support endpoint path on the chat origin; absent when the deployment offers no support room. */
  readonly supportPath?: string
  /**
   * VibeDev's own integrations site (the integration center), for example `https://integrations.vibedev.studio`. Its
   * documents may load as frames inside the chat and its resources may be requested; it never becomes the chat's main
   * document, receives no device permission and none of the chat's credentials. Absent: no such site.
   */
  readonly integrationsOrigin?: string
  /**
   * The LiveKit services of Element Call. Every call, a direct chat's too, runs in Element Web's bundled Element Call page,
   * a frame of the chat at `<chat origin>/widgets/element-call/` (messages-policy.ts); with this field that page alone
   * receives the microphone, the camera, speaker selection, a screen wake lock, screen sharing, clipboard writes and the
   * connections below. Absent: no frame of the chat gets any of them.
   */
  readonly rtc?: MessagesRtc
}

/** The LiveKit services Element Call connects to. */
export interface MessagesRtc {
  /** The LiveKit JWT service, an HTTPS URL; requests to it and below it are allowed, for example `https://matrix.vibedev.studio/livekit/jwt`. */
  readonly jwtServiceUrl: string
  /**
   * The LiveKit SFU, a WSS URL prefix such as `wss://matrix.vibedev.studio/livekit/sfu`: the only WebSocket of the
   * partition. Its HTTPS twin, which answers LiveKit's `/rtc/validate`, is allowed too.
   */
  readonly sfuUrl: string
  /** HTTPS origins the call page may load media from besides the chat and homeserver origins; at most eight. */
  readonly mediaOrigins?: readonly string[]
}

const FIELDS = new Set(['chatUrl', 'homeserverUrl', 'idpId', 'accountOrigins', 'consentPageUrl', 'authorizePath',
  'matrixUserIdTemplate', 'communityRoomAlias', 'supportPath', 'integrationsOrigin', 'rtc'])
const PATH = /^(?:\/[A-Za-z0-9._~-]+)+$/u
const IDP = /^[A-Za-z0-9._~-]{1,255}$/u
const USER_ID_TEMPLATE = /^@([a-z0-9._=/+-]*)\{sub\}([a-z0-9._=/+-]*):([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::[0-9]{1,5})?)$/u
const ROOM_ALIAS = /^#[^\s:#]{1,200}:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::[0-9]{1,5})?$/u

function fail(field: string, requirement: string): never {
  throw /* plain-error: An invalid deployment stops packaging or startup, which report this message. */ new Error(`desktop messages: ${field} ${requirement}`)
}

function optionalText(record: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '' || value.length > 1024 || /\s/u.test(value)) {
    fail(field, 'must be a nonempty string without whitespace')
  }
  return value
}

function requiredText(record: Readonly<Record<string, unknown>>, field: string): string {
  return optionalText(record, field) ?? fail(field, 'is required')
}

function https(field: string, value: string): URL {
  if (!URL.canParse(value)) fail(field, 'must be an HTTPS URL')
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    fail(field, 'must be an HTTPS URL without credentials, query or fragment')
  }
  return url
}

function plainUrl(field: string, value: unknown, protocol: 'https:' | 'wss:'): URL {
  if (typeof value !== 'string' || value === '' || value.length > 1024 || /\s/u.test(value) || !URL.canParse(value)) {
    fail(field, `must be a ${protocol === 'https:' ? 'HTTPS' : 'WSS'} URL`)
  }
  const url = new URL(value)
  // A bare origin may omit the "/" that its canonical form ends with.
  if (url.protocol !== protocol || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
    || (url.href !== value && url.href !== `${value}/`)) {
    fail(field, `must be a ${protocol === 'https:' ? 'HTTPS' : 'WSS'} URL in canonical form, without credentials, query or fragment`)
  }
  return url
}

/**
 * @param value - the `rtc` field.
 * @param homeserverUrl - the validated homeserver origin, the only place the LiveKit services may live.
 * @param reserved - the deployment's own origins (chat, homeserver, integrations, accounts), which no media origin may be.
 */
function rtcSettings(value: unknown, homeserverUrl: string, reserved: readonly string[]): MessagesRtc {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('rtc', 'must be an object')
  const record = value as Readonly<Record<string, unknown>>
  const extra = Object.keys(record).find(key => !['jwtServiceUrl', 'sfuUrl', 'mediaOrigins'].includes(key))
  if (extra !== undefined) fail(`rtc.${extra}`, 'is not an rtc field')
  const jwt = plainUrl('rtc.jwtServiceUrl', record.jwtServiceUrl, 'https:')
  if (jwt.origin !== homeserverUrl) fail('rtc.jwtServiceUrl', 'must be on the homeserver origin')
  const sfu = plainUrl('rtc.sfuUrl', record.sfuUrl, 'wss:')
  if (sfu.host !== new URL(homeserverUrl).host) fail('rtc.sfuUrl', "must be on the homeserver's host")
  for (const [field, url] of [['rtc.jwtServiceUrl', jwt], ['rtc.sfuUrl', sfu]] as const) {
    if (/[%;\\]/u.test(url.pathname)) fail(field, 'must not hold "%", ";" or a backslash in its path')
  }
  const media = record.mediaOrigins
  if (media !== undefined && (!Array.isArray(media) || media.length > 8)) fail('rtc.mediaOrigins', 'must list at most eight origins')
  const mediaOrigins = media?.map((entry: unknown) => origin('rtc.mediaOrigins', entry))
  if (mediaOrigins !== undefined && new Set(mediaOrigins).size !== mediaOrigins.length) fail('rtc.mediaOrigins', 'must not repeat an origin')
  if (mediaOrigins?.some(entry => reserved.includes(entry)) === true) {
    fail('rtc.mediaOrigins', 'must not include the chat, homeserver, integrations or an account origin')
  }
  return Object.freeze({ jwtServiceUrl: jwt.href, sfuUrl: sfu.href,
    ...mediaOrigins === undefined ? {} : { mediaOrigins: Object.freeze(mediaOrigins) } })
}

function origin(field: string, value: unknown): string {
  if (typeof value !== 'string' || value !== https(field, value).origin) {
    fail(field, 'must hold origins such as https://example.org, without a path or trailing slash')
  }
  return value
}

/**
 * Validate a deployment document; the result holds exactly the documented fields.
 * @param value - Parsed JSON from the packaged manifest or the development launcher.
 * @returns The frozen deployment.
 * @throws Error naming the first invalid field.
 */
export function parseMessagesDeployment(value: unknown): MessagesDeployment {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('deployment', 'must be a JSON object')
  const record = value as Readonly<Record<string, unknown>>
  const extra = Object.keys(record).find(field => !FIELDS.has(field))
  if (extra !== undefined) fail(extra, 'is not a deployment field')
  const chatUrl = requiredText(record, 'chatUrl')
  const chatOrigin = https('chatUrl', chatUrl).origin
  if (chatUrl !== `${chatOrigin}/`) fail('chatUrl', 'must be an origin followed by "/"')
  const homeserverUrl = origin('homeserverUrl', requiredText(record, 'homeserverUrl'))
  const idpId = requiredText(record, 'idpId')
  if (!IDP.test(idpId)) fail('idpId', 'must be a Synapse identity provider id')
  const origins = record.accountOrigins
  if (!Array.isArray(origins) || origins.length === 0 || origins.length > 8) fail('accountOrigins', 'must list one to eight origins')
  const accountOrigins = origins.map((entry: unknown) => origin('accountOrigins', entry))
  if (new Set(accountOrigins).size !== accountOrigins.length) fail('accountOrigins', 'must not repeat an origin')
  if (accountOrigins.includes(chatOrigin) || accountOrigins.includes(homeserverUrl)) {
    fail('accountOrigins', 'must not include the chat or homeserver origin')
  }
  const consentPageUrl = requiredText(record, 'consentPageUrl')
  const consent = https('consentPageUrl', consentPageUrl)
  if (consentPageUrl !== consent.href || consent.pathname === '/' || !accountOrigins.includes(consent.origin)) {
    fail('consentPageUrl', 'must be a page path on one of the account origins')
  }
  const authorizePath = requiredText(record, 'authorizePath')
  if (!PATH.test(authorizePath)) fail('authorizePath', 'must be an absolute path without query or fragment')
  const matrixUserIdTemplate = requiredText(record, 'matrixUserIdTemplate')
  if (!USER_ID_TEMPLATE.test(matrixUserIdTemplate)) fail('matrixUserIdTemplate', 'must be a Matrix user id whose localpart holds {sub} once')
  const communityRoomAlias = optionalText(record, 'communityRoomAlias')
  if (communityRoomAlias !== undefined && !ROOM_ALIAS.test(communityRoomAlias)) fail('communityRoomAlias', 'must be a Matrix room alias')
  const supportPath = optionalText(record, 'supportPath')
  if (supportPath !== undefined && !PATH.test(supportPath)) fail('supportPath', 'must be an absolute path without query or fragment')
  const integrations = optionalText(record, 'integrationsOrigin')
  const integrationsOrigin = integrations === undefined ? undefined : origin('integrationsOrigin', integrations)
  if (integrationsOrigin !== undefined
    && [chatOrigin, homeserverUrl, ...accountOrigins].includes(integrationsOrigin)) {
    fail('integrationsOrigin', 'must not be the chat, homeserver or an account origin')
  }
  const rtc = record.rtc === undefined ? undefined : rtcSettings(record.rtc, homeserverUrl,
    [chatOrigin, homeserverUrl, ...accountOrigins, ...integrationsOrigin === undefined ? [] : [integrationsOrigin]])
  return Object.freeze({
    chatUrl, homeserverUrl, idpId, accountOrigins: Object.freeze(accountOrigins), consentPageUrl, authorizePath,
    matrixUserIdTemplate,
    ...communityRoomAlias === undefined ? {} : { communityRoomAlias },
    ...supportPath === undefined ? {} : { supportPath },
    ...integrationsOrigin === undefined ? {} : { integrationsOrigin },
    ...rtc === undefined ? {} : { rtc },
  })
}

/**
 * Select the deployment for this launch.
 * @param packaged - Whether the shell runs from a packaged application.
 * @param manifest - The application manifest; a packaged build reads {@link MESSAGES_DEPLOYMENT_FIELD} from it.
 * @param development - JSON text from the development launcher, read only when unpackaged.
 * @returns The validated deployment, or undefined when the build or launch configured none.
 * @throws Error when a configured deployment is invalid.
 */
export function selectMessagesDeployment(
  packaged: boolean, manifest: unknown, development: string | undefined,
): MessagesDeployment | undefined {
  if (packaged) {
    if (typeof manifest !== 'object' || manifest === null || !(MESSAGES_DEPLOYMENT_FIELD in manifest)) return undefined
    return parseMessagesDeployment((manifest as Readonly<Record<string, unknown>>)[MESSAGES_DEPLOYMENT_FIELD])
  }
  if (development === undefined || development === '') return undefined
  let value: unknown
  try { value = JSON.parse(development) } catch (error) {
    throw /* plain-error: An invalid development deployment stops the unpackaged launch, which reports this message. */ new Error('desktop messages: the development launcher passed a deployment that is not JSON', { cause: error })
  }
  return parseMessagesDeployment(value)
}
