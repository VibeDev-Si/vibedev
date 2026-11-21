/**
 * Request filtering, Matrix identity checks, media and clipboard-write permissions, screen sharing and downloads of one
 * Messages partition. The partition belongs to one VibeDev user; the Matrix user it may use is that user's mapped id.
 */
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { Session, WebContents, WebFrameMain } from 'electron'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import type { MessagesDialog } from './messages-consent.ts'
import type { MessagesDeployment } from './messages-deployment.ts'
import {
  isMessagesChatDocument,
  messagesCredentialUse,
  messagesMatrixUserId,
  messagesRequestAllowed,
  messagesWorkerRequest,
} from './messages-policy.ts'

/** Answer of the homeserver's `whoami` for one access token. */
export type MessagesWhoami = { readonly kind: 'user'; readonly userId: string } | { readonly kind: 'unauthorized' } | { readonly kind: 'unavailable' }

/** The guests of the partition, as the lease owner knows them. */
export interface MessagesSessionGuests {
  /** @param contents - a request's or permission's WebContents. @returns whether it is a live guest of a current lease. */
  approved(contents: WebContents): boolean
  /** @param contents - an approved guest whose chat signed in as another Matrix user. */
  mismatch(contents: WebContents): void
}

/** Shell services a partition uses. */
export interface MessagesSessionHost {
  readonly deployment: MessagesDeployment
  readonly platform: NodeJS.Platform
  /** @param authorization - the request's `Authorization` header. @returns the homeserver's answer; never rejects. */
  whoami(authorization: string): Promise<MessagesWhoami>
  readonly ask: MessagesDialog
  locale(): DesktopLocale
  /** @returns capturable screens and windows. */
  sources(): Promise<readonly Electron.Video[]>
  /** @param media - device the guest asked for. @returns whether macOS allows the application to use it. */
  systemAccess(media: 'microphone' | 'camera'): Promise<boolean>
  /** @param frame - requesting frame. @returns its WebContents. */
  contentsOf(frame: WebFrameMain): WebContents | undefined
  /** @param id - a request's WebContents id. @returns that WebContents. */
  contentsById(id: number): WebContents | undefined
}

/** The parts of a partition's session that this module configures. */
export interface MessagesPartitionSession extends Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'
  | 'setDevicePermissionHandler' | 'setDisplayMediaRequestHandler'> {
  /** Request listeners for every URL of the partition. */
  readonly webRequest: {
    onBeforeRequest(listener: (details: Electron.OnBeforeRequestListenerDetails,
      callback: (response: Electron.CallbackResponse) => void) => void): void
    onBeforeSendHeaders(listener: (details: Electron.OnBeforeSendHeadersListenerDetails,
      callback: (response: Electron.BeforeSendResponse) => void) => void): void
  }
  /** Downloads started by the partition's documents. */
  on(event: 'will-download', listener: (event: Electron.Event, item: Electron.DownloadItem, webContents: WebContents) => void): unknown
}

/** The longest source list the picker shows; screens come first. */
const PICKER_SOURCES = 24
const BEARER = /^Bearer [\x21-\x7e]{1,2048}$/iu

function header(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
}

function sourceLabel(source: Electron.Video): string {
  const name = source.name.replaceAll(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').trim().slice(0, 100)
  return name === '' ? source.id : name
}

/**
 * Ask the homeserver which Matrix user an access token belongs to, through the shell's own network session.
 * @param fetcher - `fetch` of a session without Messages request handlers.
 * @param homeserver - homeserver origin.
 * @param authorization - `Authorization` header to check; it is sent only to the homeserver.
 * @returns the user, `unauthorized` for HTTP 401, or `unavailable` for any other failure.
 */
export async function messagesWhoami(fetcher: Session['fetch'], homeserver: string, authorization: string): Promise<MessagesWhoami> {
  let response: Response
  try {
    response = await fetcher(`${homeserver}/_matrix/client/v3/account/whoami`, {
      headers: { authorization }, redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(8_000),
    })
  } catch (_error) {
    // A network failure or timeout leaves the token unverified; the request it guards is refused and retried by Element.
    return { kind: 'unavailable' }
  }
  if (!response.ok) {
    await response.body?.cancel()
    return { kind: response.status === 401 ? 'unauthorized' : 'unavailable' }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (_error) {
    // A body that is not JSON is not an identity.
    return { kind: 'unavailable' }
  }
  return typeof body === 'object' && body !== null && 'user_id' in body && typeof body.user_id === 'string'
    ? { kind: 'user', userId: body.user_id } : { kind: 'unavailable' }
}

/**
 * Remove the partition's chat session and stored data; its request handlers stay installed.
 * @param partition - the Messages partition.
 * @throws AggregateError when a storage area could not be cleared.
 */
export async function clearMessagesPartition(partition: Pick<Session, 'closeAllConnections' | 'clearStorageData' | 'clearCache' | 'clearAuthCache'>): Promise<void> {
  await partition.closeAllConnections()
  const results = await Promise.allSettled([partition.clearStorageData(), partition.clearCache(), partition.clearAuthCache()])
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length > 0) throw new AggregateError(failures.map((result): unknown => result.reason), 'Messages storage cleanup failed')
}

/**
 * Install every handler of one partition.
 * @param partition - the partition's session; configured once per process.
 * @param subject - VibeDev user id the partition belongs to.
 * @param guests - the lease owner's view of the partition's guests.
 * @param host - shell services.
 */
export function configureMessagesSession(
  partition: MessagesPartitionSession, subject: string, guests: MessagesSessionGuests, host: MessagesSessionHost,
): void {
  const { deployment } = host
  const expected = messagesMatrixUserId(deployment, subject)
  const site = new URL(deployment.chatUrl).host
  const chatFrame = (contents: WebContents | null, url: string, mainFrame: boolean): contents is WebContents => contents !== null
    && !contents.isDestroyed() && mainFrame && guests.approved(contents) && isMessagesChatDocument(deployment, url)
    && isMessagesChatDocument(deployment, contents.getURL())

  partition.webRequest.onBeforeRequest((details, proceed) => {
    proceed({ cancel: !messagesRequestAllowed(deployment, details.url, details.resourceType === 'mainFrame') })
  })

  // Only the latest token is remembered, by digest; a match or mismatch is final for it, other answers are asked again.
  let verification: { readonly digest: string; readonly result: Promise<MessagesWhoami> } | undefined
  partition.webRequest.onBeforeSendHeaders((details, proceed) => {
    const use = messagesCredentialUse(deployment, details.url)
    if (use === 'none') { proceed({}); return }
    if (new URL(details.url).searchParams.has('access_token')) { proceed({ cancel: true }); return }
    const authorization = header(details.requestHeaders, 'authorization')
    if (authorization === undefined || use === 'logout') { proceed({}); return }
    const contents = details.webContents ?? (details.webContentsId === undefined ? undefined : host.contentsById(details.webContentsId))
    // Element's service worker has no document; it may only read media and the version list with the token.
    const admitted = contents === undefined ? messagesWorkerRequest(deployment, details.url, details.method) : guests.approved(contents)
    if (!admitted || !BEARER.test(authorization)) { proceed({ cancel: true }); return }
    const digest = createHash('sha256').update(authorization).digest('hex')
    if (verification?.digest !== digest) verification = { digest, result: host.whoami(authorization) }
    const current = verification
    void current.result.then((answer) => {
      if (answer.kind !== 'user' && verification === current) verification = undefined
      const live = contents === undefined || guests.approved(contents)
      // A token the homeserver rejects reaches it, so Element receives the 401 and signs in again.
      if (answer.kind === 'unauthorized' || (answer.kind === 'user' && answer.userId === expected)) {
        proceed({ cancel: !live })
        return
      }
      if (answer.kind === 'user' && contents !== undefined && live) guests.mismatch(contents)
      proceed({ cancel: true })
    })
  })

  // Electron 44 reports getDisplayMedia() and the legacy getUserMedia() desktop and tab sources alike: permission
  // `media` with no device types (later releases: `display-capture`). Only getDisplayMedia() continues into the
  // display-media handler below, synchronously inside the grant; a grant that never reached it captured a screen
  // without the picker, and its renderer is ended before it receives the stream.
  let picking = false
  let screenGrant: { readonly contents: WebContents; reached: boolean } | undefined
  const deviceGrants = new WeakMap<WebContents, Map<string, Promise<boolean>>>()
  partition.setPermissionRequestHandler((contents, permission, respond, details) => {
    // Element's copy buttons write through navigator.clipboard.writeText, which asks for this permission; the Element
    // document of a current guest may write the clipboard, and reading it stays refused like every other permission.
    if (permission === 'clipboard-sanitized-write') {
      respond(chatFrame(contents, details.requestingUrl, details.isMainFrame))
      return
    }
    if ((permission !== 'media' && permission !== 'display-capture') || !chatFrame(contents, details.requestingUrl, details.isMainFrame)) {
      respond(false)
      return
    }
    const media = 'mediaTypes' in details ? details.mediaTypes : undefined
    if (permission === 'display-capture' || media?.length === 0) {
      if (picking || screenGrant !== undefined) { respond(false); return }
      const grant = { contents, reached: false }
      screenGrant = grant
      try { respond(true) } finally { screenGrant = undefined }
      if (!grant.reached) {
        console.error('desktop messages: ended a guest whose screen capture bypassed the picker')
        contents.forcefullyCrashRenderer()
      }
      return
    }
    if (media === undefined) { respond(false); return }
    const audio = media.includes('audio')
    const video = media.includes('video')
    const key = `${String(audio)}/${String(video)}`
    let grants = deviceGrants.get(contents)
    if (grants === undefined) { grants = new Map(); deviceGrants.set(contents, grants) }
    let decision = grants.get(key)
    if (decision === undefined) {
      const messages = host.locale().messages
      const decided = grants
      decision = host.ask({
        title: messages.messagesTitle,
        message: audio && video ? messages.messagesMediaMicrophoneCamera
          : audio ? messages.messagesMediaMicrophone : messages.messagesMediaCamera,
        detail: formatDesktopMessage(messages.messagesMediaDetail, { site }),
        buttons: [messages.messagesAllow, messages.messagesCancel],
        cancelId: 1,
      }).then(response => response === 0, (error: unknown) => {
        console.error('desktop messages: media permission dialog failed', error)
        return false
      }).then((allowed) => {
        // A refusal is asked again next time; an approval holds for this guest.
        if (!allowed) decided.delete(key)
        return allowed
      })
      grants.set(key, decision)
    }
    void decision.then(async allowed => allowed && (host.platform !== 'darwin'
      || ((!audio || await host.systemAccess('microphone')) && (!video || await host.systemAccess('camera')))))
      .then((granted) => { respond(granted && chatFrame(contents, contents.getURL(), true)) }, (error: unknown) => {
        console.error('desktop messages: media permission failed', error)
        respond(false)
      })
  })
  // A check answers what a request would be granted, so a permission query agrees with the request handler above.
  partition.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    (permission === 'media' || permission === 'clipboard-sanitized-write') && chatFrame(contents, requestingOrigin, details.isMainFrame))
  partition.setDevicePermissionHandler(() => false)

  partition.setDisplayMediaRequestHandler((request, respond) => {
    const frame = request.frame
    const contents = frame === null ? undefined : host.contentsOf(frame)
    if (screenGrant !== undefined && screenGrant.contents.id === contents?.id) screenGrant.reached = true
    const current = (): boolean => contents !== undefined && frame !== null && !frame.detached && frame.parent === null
      && chatFrame(contents, contents.getURL(), true) && isMessagesChatDocument(deployment, request.securityOrigin)
    if (!request.videoRequested || !request.userGesture || picking || !current()) { respond({}); return }
    picking = true
    const choose = async (): Promise<Electron.Video | undefined> => {
      const sources = (await host.sources()).slice(0, PICKER_SOURCES)
      if (sources.length === 0 || !current()) return undefined
      const messages = host.locale().messages
      const index = await host.ask({
        title: messages.messagesTitle,
        message: formatDesktopMessage(messages.messagesShareMessage, { site }),
        detail: '',
        buttons: [...sources.map(sourceLabel), messages.messagesCancel],
        cancelId: sources.length,
      })
      return current() ? sources[index] : undefined
    }
    void choose().then((source) => {
      respond(source === undefined ? {} : { video: { id: source.id, name: source.name } })
    }, (error: unknown) => {
      console.error('desktop messages: screen picker failed', error)
      respond({})
    }).finally(() => { picking = false })
  })

  partition.on('will-download', (event, item, contents) => {
    if (!guests.approved(contents) || !isMessagesChatDocument(deployment, contents.getURL())
      || !messagesRequestAllowed(deployment, item.getURL(), false)) {
      event.preventDefault()
      return
    }
    item.setSaveDialogOptions({ defaultPath: basename(item.getFilename()) })
  })
}
