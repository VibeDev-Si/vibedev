/**
 * Request filtering, Matrix identity checks, media and clipboard-write permissions, screen sharing and downloads of one
 * Messages partition. The partition belongs to one VibeDev user; the Matrix user it may use is that user's mapped id.
 */
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { Session, WebContents, WebFrameMain } from 'electron'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import type { MessagesDialog, MessagesDialogOptions } from './messages-consent.ts'
import type { MessagesDeployment } from './messages-deployment.ts'
import { messagesUserAgent } from './messages-attention.ts'
import { messagesEmbedExplanation, MessagesEmbedExplanations } from './messages-embeds.ts'
import {
  isMessagesCallDocument,
  isMessagesCallPage,
  isMessagesCallSfuRequest,
  isMessagesChatDocument,
  isMessagesOpaqueDownload,
  MESSAGES_EMBED_SCHEME,
  messagesCallTarget,
  messagesDownloadAllowed,
  messagesCredentialUse,
  messagesMatrixUserId,
  messagesRequestAllowed,
  messagesWorkerRequest,
  type MessagesEmbedOrigins,
} from './messages-policy.ts'

/** Answer of the homeserver's `whoami` for one access token. */
export type MessagesWhoami = { readonly kind: 'user'; readonly userId: string } | { readonly kind: 'unauthorized' } | { readonly kind: 'unavailable' }

/** The guests of the partition, as the lease owner knows them. */
export interface MessagesSessionGuests {
  /** @param contents - a request's or permission's WebContents. @returns whether it is a live guest of a current lease. */
  approved(contents: WebContents): boolean
  /** @param contents - an approved guest whose chat signed in as another Matrix user. */
  mismatch(contents: WebContents): void
  /**
   * @param contents - an approved guest whose page starts a download.
   * @param opaque - whether it is an opaque `blob:null` download (Element's attachment frame, or any sandboxed frame).
   * @returns whether it may: never while the person keeps cancelling save dialogs; an opaque one also needs the
   * person's click in the guest within the last 30 seconds, and uses it up.
   */
  download(contents: WebContents, opaque: boolean): boolean
  /** @param contents - an approved guest whose person cancelled a save dialog. */
  downloadDismissed(contents: WebContents): void
}

/** Shell services a partition uses. */
export interface MessagesSessionHost {
  readonly deployment: MessagesDeployment
  readonly platform: NodeJS.Platform
  /** @param authorization - the request's `Authorization` header. @returns the homeserver's answer; never rejects. */
  whoami(authorization: string): Promise<MessagesWhoami>
  readonly ask: MessagesDialog
  /** @returns whether a shell dialog is open now; showing a question would replace it. */
  dialogOpen(): boolean
  locale(): DesktopLocale
  /** @returns capturable screens and windows. */
  sources(): Promise<readonly Electron.Video[]>
  /** @param media - device the guest asked for. @returns whether macOS allows the application to use it. */
  systemAccess(media: 'microphone' | 'camera'): Promise<boolean>
  /** @param frame - requesting frame. @returns its WebContents. */
  contentsOf(frame: WebFrameMain): WebContents | undefined
  /** @param id - a request's WebContents id. @returns that WebContents. */
  contentsById(id: number): WebContents | undefined
  /** @returns the trusted embed origins now in force (messages-embeds.ts). */
  embeds(): MessagesEmbedOrigins
  /** Path of the chat guest's preload (preload-messages-guest.ts), which reports clicked notifications. */
  readonly guestPreload: string
}

/** The parts of a partition's session that this module configures. */
export interface MessagesPartitionSession extends Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'
  | 'setDevicePermissionHandler' | 'setDisplayMediaRequestHandler' | 'getUserAgent' | 'setUserAgent' | 'registerPreloadScript'> {
  /** Request listeners for every URL of the partition. */
  readonly webRequest: {
    onBeforeRequest(listener: (details: Electron.OnBeforeRequestListenerDetails,
      callback: (response: Electron.CallbackResponse) => void) => void): void
    onBeforeSendHeaders(listener: (details: Electron.OnBeforeSendHeadersListenerDetails,
      callback: (response: Electron.BeforeSendResponse) => void) => void): void
  }
  /** Downloads started by the partition's documents. */
  on(event: 'will-download', listener: (event: Electron.Event, item: Electron.DownloadItem, webContents: WebContents) => void): unknown
  /** The partition's own schemes: the page a blocked frame shows. */
  readonly protocol: Pick<Electron.Protocol, 'handle'>
  /** The partition's cookie store: which cookies of a request belong to a parent domain. */
  readonly cookies: Pick<Electron.Cookies, 'get'>
}

/** Screens the picker's first step offers. */
const PICKER_SCREENS = 6
/**
 * Windows on one page of the picker's second step. With "More windows…" and "Cancel" that is eight buttons, which fit an
 * ordinary shell dialog in the shortest product window (600 px) under its prompt, also with a few two-line labels.
 */
const PICKER_PAGE = 6
/** Windows the second step offers at most. */
const PICKER_WINDOWS = 60
/** Width of a window button's label in Latin characters; a wide character counts twice. One line holds about 42. */
const LABEL_WIDTH = 40
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}\u3000-\u303f\uff00-\uffef]/u
const BEARER = /^Bearer [\x21-\x7e]{1,2048}$/iu

/** How long a request to the integrations site waits for the cookie store. */
const COOKIE_READ_MS = 1_500

/**
 * @param value - a `Cookie` request header.
 * @param names - names of cookies that must not reach the site.
 * @returns the header without every pair of those names, or undefined when none is left.
 */
function withoutCookies(value: string, names: ReadonlySet<string>): string | undefined {
  const kept = value.split(';').map(part => part.trim()).filter(part => part !== '').filter((pair) => {
    const equals = pair.indexOf('=')
    return !names.has(equals < 0 ? '' : pair.slice(0, equals).trim())
  })
  return kept.length === 0 ? undefined : kept.join('; ')
}

function header(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
}

/** A window's name on one line of its button, shortened with an ellipsis. */
function windowLabel(source: Electron.Video): string {
  const name = source.name.replaceAll(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
  if (name === '') return source.id
  let width = 0
  let label = ''
  for (const character of name) {
    width += WIDE.test(character) ? 2 : 1
    if (width > LABEL_WIDTH) return `${label.trimEnd()}…`
    label += character
  }
  return label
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
    try {
      await response.body?.cancel()
    } catch (_error) {
      // The answer is already known from the status; a body that cannot be discarded changes nothing.
    }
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
 * Remove the partition's chat session and stored data, including the code Element's scripts compiled to; its request
 * handlers stay installed. Chromium's per-site zoom levels stay: Electron offers no way to remove them, and they are
 * only a display setting the Messages plugin sets again for every chat page.
 * @param partition - the Messages partition.
 * @throws AggregateError when a storage area could not be cleared.
 */
export async function clearMessagesPartition(
  partition: Pick<Session, 'closeAllConnections' | 'clearStorageData' | 'clearCache' | 'clearAuthCache' | 'clearCodeCaches'>,
): Promise<void> {
  await partition.closeAllConnections()
  const results = await Promise.allSettled([partition.clearStorageData(), partition.clearCache(), partition.clearAuthCache(),
    partition.clearCodeCaches({ urls: [] })])
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length > 0) throw new AggregateError(failures.map((result): unknown => result.reason), 'Messages storage cleanup failed')
}

/** A device of the call page's media requests. */
type CallDevice = 'audio' | 'video'

/** A guest's call-page devices: those allowed, and those its call pages wait for, with the frames that wait. */
interface CallApprovals {
  readonly allowed: Set<CallDevice>
  readonly waiting: Map<CallDevice, Set<number>>
  /** The question under way for the waiting devices; it settles once answered, or once nobody answered it. */
  turn: Promise<void> | undefined
}

/** A call page's requests that come within this many milliseconds share one question. */
const CALL_QUESTION_GATHER_MS = 100
/** A call page whose questions nobody answered this many times in a row is refused without asking, until it loads anew. */
const CALL_UNANSWERED_LIMIT = 3
/** How often a device question waiting for another shell dialog to close looks again. */
const DIALOG_POLL_MS = 250

/**
 * @param frame - a request's or permission's frame.
 * @returns its URL, or undefined without a frame or for one Electron has disposed of.
 */
function frameUrl(frame: WebFrameMain | null | undefined): string | undefined {
  try {
    return frame?.url
  } catch (_error) {
    return undefined
  }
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
  const chat = new URL(deployment.chatUrl).origin
  // The Element Call page: the frames that navigated to MESSAGES_CALL_PATH directly under the Element document of an
  // approved guest, by frame tree node, which a frame keeps across its navigations. A frame that only claims the path,
  // nested deeper (inside an embed or a widget) or rewriting its URL with the history API, is none of them.
  const callFrames = new Set<number>()
  const elementDocument = (frame: WebFrameMain | null | undefined): boolean => {
    if (frame === null || frame === undefined || frame.detached || frame.parent !== null) return false
    const contents = host.contentsOf(frame)
    return contents !== undefined && !contents.isDestroyed() && guests.approved(contents)
      && isMessagesChatDocument(deployment, frameUrl(frame) ?? '')
  }
  const isCallFrame = (frame: WebFrameMain | null | undefined): boolean => {
    try {
      return frame !== null && frame !== undefined && !frame.detached && callFrames.has(frame.frameTreeNodeId)
        && elementDocument(frame.parent) && isMessagesCallDocument(deployment, frame.url) && frame.origin === chat
    } catch (_error) {
      // A frame Electron has disposed of is no call page.
      return false
    }
  }
  /**
   * A permission request names no frame, only the requesting URL: it comes from the call page when that URL is the call
   * page's, its origin the chat's, and every frame of the guest with that URL loaded the call page. A frame that rewrote
   * its URL to the call page's makes the request ambiguous, and refused.
   * @returns the frame tree nodes of those frames, or undefined for a request that is not the call page's.
   */
  const callFrameNodes = (contents: WebContents | null, url: string | undefined, mainFrame: boolean,
    securityOrigin?: string): readonly number[] | undefined => {
    if (contents === null || contents.isDestroyed() || mainFrame || url === undefined || !guests.approved(contents)) return undefined
    if (securityOrigin !== undefined && (!URL.canParse(securityOrigin) || new URL(securityOrigin).origin !== chat)) return undefined
    if (!isMessagesCallDocument(deployment, url) || !isMessagesChatDocument(deployment, contents.getURL())) return undefined
    try {
      // Every frame of the guest with that URL, at any depth: a nested same-origin frame could rewrite its URL too.
      const matching = contents.mainFrame.framesInSubtree.filter(frame => frameUrl(frame) === url)
      return matching.length > 0 && matching.every(frame => isCallFrame(frame)) ? matching.map(frame => frame.frameTreeNodeId) : undefined
    } catch (_error) {
      return undefined
    }
  }
  const callFrame = (contents: WebContents | null, url: string | undefined, mainFrame: boolean, securityOrigin?: string): boolean =>
    callFrameNodes(contents, url, mainFrame, securityOrigin) !== undefined
  /**
   * The call page's microphone and camera, by device: what the person allowed holds for the guest's call pages until
   * the chat page reloads, apart from the Element document's approvals; what the person refused is not asked again in
   * the same call page (frame tree node) until a call page loads anew, nor anything after CALL_UNANSWERED_LIMIT of its
   * questions in a row went unanswered. Only memory, never stored.
   */
  const callApprovals = new WeakMap<WebContents, CallApprovals>()
  const callRefusals = new Map<number, Set<CallDevice>>()
  const callUnanswered = new Map<number, number>()
  const liveGuest = (contents: WebContents): boolean => !contents.isDestroyed() && guests.approved(contents)
    && isMessagesChatDocument(deployment, contents.getURL())

  // The chat site tells this desktop, which shows its notifications, from earlier ones (messages-attention.ts).
  partition.setUserAgent(messagesUserAgent(partition.getUserAgent()))
  // Main frames only: without nodeIntegrationInSubFrames, Electron runs a session's frame preloads in no subframe. And only
  // documents of the chat site (match patterns, Electron 44.10 and later): not the blank lease page, the homeserver's
  // sign-in pages or an account page. matchOriginAsFallback stays off, so about:blank is matched by its own URL.
  partition.registerPreloadScript({ type: 'frame', filePath: host.guestPreload, matches: [`${chat}/*`] })

  const explanations = new MessagesEmbedExplanations()
  partition.webRequest.onBeforeRequest((details, proceed) => {
    const kind = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame' ? details.resourceType : 'other'
    // The chat page (re)loading forgets the devices allowed for its call pages.
    if (kind === 'mainFrame' && details.webContents) callApprovals.delete(details.webContents)
    if (kind === 'subFrame' && isMessagesCallPage(deployment, details.url)) {
      // The call page loads only directly under the Element document; nested deeper, inside an embed, it is cancelled.
      let node: number | undefined
      try {
        if (details.frame !== null && details.frame !== undefined && !details.frame.detached && elementDocument(details.frame.parent)) {
          node = details.frame.frameTreeNodeId
        }
      } catch (_error) {
        node = undefined
      }
      if (node === undefined) { proceed({ cancel: true }); return }
      callFrames.add(node)
      // A call page loading anew may ask again for devices refused in the frame before.
      callRefusals.delete(node)
      callUnanswered.delete(node)
      proceed({ cancel: false })
      return
    }
    // A frame that navigates anywhere else is no call page any more.
    if (kind === 'subFrame') {
      try {
        if (details.frame) {
          callFrames.delete(details.frame.frameTreeNodeId)
          callRefusals.delete(details.frame.frameTreeNodeId)
          callUnanswered.delete(details.frame.frameTreeNodeId)
        }
      } catch (_error) { /* a disposed frame */ }
    }
    // LiveKit: the JWT service, the SFU and the media origins, homeserver URLs among them, for the call page only.
    if (messagesCallTarget(deployment, details.url) !== undefined) {
      proceed({ cancel: !(kind === 'other' && isCallFrame(details.frame)) })
      return
    }
    if (messagesRequestAllowed(deployment, details.url, kind, host.embeds())) { proceed({ cancel: false }); return }
    // A frame that asks for another site shows the shell's explanation, with a link to open the site in the browser.
    const web = /^https?:/iu.test(details.url)
    proceed(kind === 'subFrame' && web ? { redirectURL: explanations.register(details.url) } : { cancel: true })
  })
  partition.protocol.handle(MESSAGES_EMBED_SCHEME, (request) => {
    const messages = host.locale().messages
    // Only pages the shell issued exist; account and authorization pages get no link to open.
    return messagesEmbedExplanation(explanations.lookup(request.url), { lang: host.locale().id, title: messages.messagesEmbedBlockedTitle,
      detail: messages.messagesEmbedBlockedDetail, open: messages.messagesEmbedBlockedOpen },
    url => !deployment.accountOrigins.includes(url.origin))
  })

  // Only the latest token is remembered, by digest; a match or mismatch is final for it, other answers are asked again.
  let verification: { readonly digest: string; readonly result: Promise<MessagesWhoami> } | undefined
  partition.webRequest.onBeforeSendHeaders((details, proceed) => {
    // The call page's requests to the LiveKit SFU carry LiveKit's token in their query and no Matrix credential.
    if (header(details.requestHeaders, 'authorization') === undefined
      && isMessagesCallSfuRequest(deployment, details.url, frameUrl(details.frame)) && isCallFrame(details.frame)) { proceed({}); return }
    // The integrations site and trusted embeds never receive the Matrix access token, and the integrations site, which
    // shares the account sites' domain, receives no cookie set for a parent domain (an account page's
    // `Domain=vibedev.studio`); its own cookies, host-only or for its own host, stay.
    const target = URL.canParse(details.url) ? new URL(details.url).origin : ''
    const integrations = target === deployment.integrationsOrigin
    if (integrations || host.embeds().has(target)) {
      const authorization = header(details.requestHeaders, 'authorization')
      if (authorization !== undefined && BEARER.test(authorization) && (/^Bearer syt_/iu.test(authorization)
        || createHash('sha256').update(authorization).digest('hex') === verification?.digest)) { proceed({ cancel: true }); return }
      const cookie = Object.keys(details.requestHeaders).find(name => name.toLowerCase() === 'cookie')
      if (integrations && cookie !== undefined) {
        const rest = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => name !== cookie))
        const site = new URL(details.url).hostname
        // A cookie store that fails or does not answer within COOKIE_READ_MS sends no cookie at all.
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, COOKIE_READ_MS, undefined) })
        void Promise.race([partition.cookies.get({ url: details.url }).catch(() => undefined), late]).then((cookies) => {
          clearTimeout(timer)
          if (cookies === undefined) { proceed({ requestHeaders: rest }); return }
          // By name: a parent-domain cookie goes even when the site has one of the same name, or its value changed after
          // the request's header was made.
          const foreign = new Set(cookies.filter(entry => entry.hostOnly !== true && (entry.domain ?? '').replace(/^\./u, '') !== site)
            .map(entry => entry.name))
          const kept = withoutCookies(details.requestHeaders[cookie] ?? '', foreign)
          proceed({ requestHeaders: kept === undefined ? rest : { ...rest, [cookie]: kept } })
        })
        return
      }
      proceed({})
      return
    }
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
    // Every path answers the request exactly once; a failure refuses it rather than leaving it waiting.
    void current.result.then((answer): boolean => {
      if (answer.kind !== 'user' && verification === current) verification = undefined
      const live = contents === undefined || guests.approved(contents)
      // A token the homeserver rejects reaches it, so Element receives the 401 and signs in again.
      if (answer.kind === 'unauthorized' || (answer.kind === 'user' && answer.userId === expected)) return !live
      if (answer.kind === 'user' && contents !== undefined && live) guests.mismatch(contents)
      return true
    }).then((cancel) => { proceed({ cancel }) }, (error: unknown) => {
      console.error('desktop messages: verifying a chat token failed', error)
      if (verification === current) verification = undefined
      proceed({ cancel: true })
    })
  })

  // Electron 44 reports getDisplayMedia() and the legacy getUserMedia() desktop and tab sources alike: permission
  // `media` with no device types (later releases: `display-capture`). Only getDisplayMedia() continues into the
  // display-media handler below, synchronously inside the grant; a grant that never reached it captured a screen
  // without the picker, and its renderer is ended before it receives the stream. This rests on how Electron 44.11.5
  // orders the two callbacks: MESSAGES_GUEST_ELECTRON (messages-guest.ts) pins that release, and a test fails on any
  // other one until this rule is audited again.
  let picking = false
  let screenGrant: { readonly contents: WebContents; reached: boolean } | undefined
  // Step one offers the screens and "Choose a window…"; step two offers the windows a page at a time under a one-line
  // prompt, so no list of buttons outgrows the dialog. Every answer is checked against the guest again, and cancelling
  // either step shares nothing.
  const pickSource = async (current: () => boolean): Promise<Electron.Video | undefined> => {
    const sources = await host.sources()
    if (!current()) return undefined
    const screens = sources.filter(source => source.id.startsWith('screen:')).slice(0, PICKER_SCREENS)
    const windows = sources.filter(source => !source.id.startsWith('screen:')).slice(0, PICKER_WINDOWS)
    const messages = host.locale().messages
    const choose = async (message: string, labels: readonly string[]): Promise<number | undefined> => {
      const index = await host.ask({ title: messages.messagesTitle, message, detail: '',
        buttons: [...labels, messages.messagesCancel], cancelId: labels.length })
      return current() && index !== undefined && Number.isInteger(index) && index >= 0 && index < labels.length ? index : undefined
    }
    if (screens.length > 0) {
      const names = screens.map((_screen, index) => screens.length === 1 ? messages.messagesShareScreen
        : formatDesktopMessage(messages.messagesShareScreenNumbered, { number: String(index + 1) }))
      const index = await choose(formatDesktopMessage(messages.messagesShareMessage, { site }),
        windows.length === 0 ? names : [...names, messages.messagesShareWindows])
      if (index === undefined) return undefined
      if (index < screens.length) return screens[index]
    }
    const pages = Math.ceil(windows.length / PICKER_PAGE)
    // "More windows…" turns the pages; after the last one it returns to the first.
    for (let page = 0; page < pages; page = (page + 1) % pages) {
      const shown = windows.slice(page * PICKER_PAGE, (page + 1) * PICKER_PAGE)
      const message = pages === 1 ? messages.messagesShareWindowMessage
        : formatDesktopMessage(messages.messagesShareWindowPage, { page: String(page + 1), pages: String(pages) })
      const labels = shown.map(windowLabel)
      const index = await choose(message, pages === 1 ? labels : [...labels, messages.messagesShareMoreWindows])
      if (index === undefined) return undefined
      if (index < shown.length) return shown[index]
    }
    return undefined
  }
  const deviceGrants = new WeakMap<WebContents, Map<string, Promise<boolean>>>()
  // Device questions come one at a time and never over another shell dialog: a question shown while another is open
  // replaces it, and the replaced one fails as unanswered (the link question keeps the same rule, messages.ts).
  let deviceQuestions: Promise<unknown> = Promise.resolve()
  /**
   * Ask a device question of a guest in its turn, once no other shell dialog is open.
   * @param contents - the guest.
   * @param prepare - the question, made when its turn comes; undefined when nothing is left to ask.
   * @returns the person's answer; undefined when nobody answered, the guest went away or nothing was asked.
   */
  const askDevicesInTurn = (contents: WebContents, prepare: () => MessagesDialogOptions | undefined): Promise<number | undefined> => {
    const turn = deviceQuestions.then(async () => {
      while (host.dialogOpen()) {
        if (!liveGuest(contents)) return undefined
        await new Promise((resolve) => { setTimeout(resolve, DIALOG_POLL_MS) })
      }
      const options = liveGuest(contents) ? prepare() : undefined
      return options === undefined ? undefined : await host.ask(options)
    }).catch((error: unknown) => {
      console.error('desktop messages: media permission dialog failed', error)
      return undefined
    })
    deviceQuestions = turn
    return turn
  }
  /**
   * One question for every device a guest's call pages wait for, once the requests that come together have arrived.
   * Only the person's own Cancel is a refusal; a question nobody answered (another shell dialog replaced it, a mandatory
   * update closed it, or no window could show it) is asked again, up to CALL_UNANSWERED_LIMIT times in a row.
   * @param contents - the guest.
   * @param state - its call-page devices.
   * @param requester - host named in the question.
   */
  const askCallTurn = async (contents: WebContents, state: CallApprovals, requester: string): Promise<void> => {
    try {
      await new Promise((resolve) => { setTimeout(resolve, CALL_QUESTION_GATHER_MS) })
      let asked: CallDevice[] = []
      const response = await askDevicesInTurn(contents, () => {
        // The chat page reloaded while this question waited (behind another dialog): its call page is gone, and the
        // new one asks for itself.
        if (callApprovals.get(contents) !== state) return undefined
        asked = [...state.waiting.keys()].filter(device => !state.allowed.has(device))
        if (asked.length === 0) return undefined
        const messages = host.locale().messages
        return {
          title: messages.messagesTitle,
          message: asked.length > 1 ? messages.messagesMediaMicrophoneCamera
            : asked[0] === 'audio' ? messages.messagesMediaMicrophone : messages.messagesMediaCamera,
          detail: formatDesktopMessage(messages.messagesMediaDetail, { site: requester }),
          buttons: [messages.messagesAllow, messages.messagesCancel],
          cancelId: 1,
        }
      })
      const frames = new Set(asked.flatMap(device => [...state.waiting.get(device) ?? []]))
      for (const device of asked) state.waiting.delete(device)
      if (response === 0) for (const device of asked) state.allowed.add(device)
      for (const node of frames) {
        if (response === 1) callRefusals.set(node, new Set([...callRefusals.get(node) ?? [], ...asked]))
        if (response === 0 || response === 1) callUnanswered.delete(node)
        else callUnanswered.set(node, (callUnanswered.get(node) ?? 0) + 1)
      }
    } finally {
      state.turn = undefined
    }
  }
  /**
   * Answer a call page's microphone or camera request: no, without asking, for a device the person refused (chose
   * Cancel) in that call page and for a call page whose questions went unanswered CALL_UNANSWERED_LIMIT times in a row;
   * yes once each device is allowed for the guest. The devices not allowed yet are asked in one question that the
   * requests of the guest's call pages coming within CALL_QUESTION_GATHER_MS share; a request that comes while it is
   * open waits for its answer and then asks for what is still missing. macOS also needs the system authorization.
   * @param contents - the guest.
   * @param nodes - frame tree nodes of the call page that asks.
   * @param wanted - the devices it asks for.
   * @param requester - host named in the question.
   * @param respond - Electron's answer callback.
   */
  const askCallDevices = (contents: WebContents, nodes: readonly number[], wanted: readonly CallDevice[], requester: string,
    respond: (granted: boolean) => void): void => {
    const refused = (): boolean => wanted.some(device => nodes.some(node => callRefusals.get(node)?.has(device) === true))
    const abandoned = (): boolean => nodes.some(node => (callUnanswered.get(node) ?? 0) >= CALL_UNANSWERED_LIMIT)
    if (wanted.length === 0 || refused() || abandoned()) {
      respond(false)
      return
    }
    let approvals = callApprovals.get(contents)
    if (approvals === undefined) {
      approvals = { allowed: new Set(), waiting: new Map(), turn: undefined }
      callApprovals.set(contents, approvals)
    }
    const state = approvals
    const decided = async (): Promise<boolean> => {
      for (;;) {
        // The chat page reloaded (its approvals are gone) or the guest went away: nothing is left to wait for.
        if (callApprovals.get(contents) !== state || !liveGuest(contents) || refused() || abandoned()) return false
        const missing = wanted.filter(device => !state.allowed.has(device))
        if (missing.length === 0) return true
        for (const device of missing) {
          const waiting = state.waiting.get(device) ?? new Set<number>()
          for (const node of nodes) waiting.add(node)
          state.waiting.set(device, waiting)
        }
        await (state.turn ??= askCallTurn(contents, state, requester))
      }
    }
    void decided()
      .then(async allowed => allowed && (host.platform !== 'darwin'
        || ((!wanted.includes('audio') || await host.systemAccess('microphone'))
          && (!wanted.includes('video') || await host.systemAccess('camera')))))
      .then((granted) => { respond(granted && liveGuest(contents)) }, (error: unknown) => {
        console.error('desktop messages: media permission failed', error)
        respond(false)
      })
  }
  partition.setPermissionRequestHandler((contents, permission, respond, details) => {
    // Element's copy buttons write through navigator.clipboard.writeText, which asks for this permission; the Element
    // document of a current guest may write the clipboard, and reading it stays refused like every other permission.
    if (permission === 'clipboard-sanitized-write') {
      respond(chatFrame(contents, details.requestingUrl, details.isMainFrame)
        || callFrame(contents, details.requestingUrl, details.isMainFrame))
      return
    }
    // Element Call picks the speaker and keeps the screen awake during a call.
    if (permission === 'speaker-selection' || permission === 'screen-wake-lock') {
      respond(callFrame(contents, details.requestingUrl, details.isMainFrame))
      return
    }
    // System notifications: the Element document asks once, and Electron asks again for every notification it shows;
    // Element's own settings decide which messages notify. Frames inside the chat never show one.
    if (permission === 'notifications') {
      respond(chatFrame(contents, details.requestingUrl, details.isMainFrame))
      return
    }
    // Microphone, camera and screen: the Element document (calls of older Element configurations) and the Element Call
    // page, which runs every call when Element uses Element Call exclusively. No other frame gets a device.
    const callNodes = callFrameNodes(contents, details.requestingUrl, details.isMainFrame,
      'securityOrigin' in details ? details.securityOrigin : undefined)
    const call = callNodes !== undefined
    if ((permission !== 'media' && permission !== 'display-capture') || !(call || chatFrame(contents, details.requestingUrl, details.isMainFrame))) {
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
        // Windows and macOS terminate the renderer here; Linux only sends it a crash message, and a guest without a
        // widget view is not touched at all. Electron reports the crash later, so the guest is closed as well, at once:
        // Electron 44.11.5 destroys a guest synchronously in close(), inside this handler, and the permission manager
        // and WebContentsPermissionHelper frames below it return without touching the guest again. Closing on a later
        // turn would leave Linux a window in which the stream could still arrive. Part of the Electron upgrade audit.
        contents.forcefullyCrashRenderer()
        if (!contents.isDestroyed() && !contents.isCrashed()) contents.close({ waitForBeforeUnload: false })
      }
      return
    }
    if (media === undefined) { respond(false); return }
    const audio = media.includes('audio')
    const video = media.includes('video')
    if (callNodes !== undefined) {
      askCallDevices(contents, callNodes, [...audio ? ['audio' as const] : [], ...video ? ['video' as const] : []],
        new URL(details.requestingUrl).host, respond)
      return
    }
    const key = `chat/${String(audio)}/${String(video)}`
    const requester = site
    let grants = deviceGrants.get(contents)
    if (grants === undefined) { grants = new Map(); deviceGrants.set(contents, grants) }
    let decision = grants.get(key)
    if (decision === undefined) {
      const messages = host.locale().messages
      const decided = grants
      decision = askDevicesInTurn(contents, () => ({
        title: messages.messagesTitle,
        message: audio && video ? messages.messagesMediaMicrophoneCamera
          : audio ? messages.messagesMediaMicrophone : messages.messagesMediaCamera,
        detail: formatDesktopMessage(messages.messagesMediaDetail, { site: requester }),
        buttons: [messages.messagesAllow, messages.messagesCancel],
        cancelId: 1,
      })).then(response => response === 0).then((allowed) => {
        // A refusal is asked again next time; an approval holds for this guest.
        if (!allowed) decided.delete(key)
        return allowed
      })
      grants.set(key, decision)
    }
    void decision.then(async allowed => allowed && (host.platform !== 'darwin'
      || ((!audio || await host.systemAccess('microphone')) && (!video || await host.systemAccess('camera')))))
      .then((granted) => {
        // A guest destroyed while the question was open has no URL to read: it gets no.
        respond(granted && !contents.isDestroyed() && chatFrame(contents, contents.getURL(), true))
      }, (error: unknown) => {
        console.error('desktop messages: media permission failed', error)
        respond(false)
      })
  })
  // A check answers what a request would be granted, so a permission query agrees with the request handler above.
  partition.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    ((permission === 'media' || permission === 'clipboard-sanitized-write' || permission === 'notifications')
      && chatFrame(contents, requestingOrigin, details.isMainFrame))
    || (['media', 'speaker-selection', 'screen-wake-lock', 'clipboard-sanitized-write'].includes(permission)
      && callFrame(contents, details.requestingUrl, details.isMainFrame, details.securityOrigin ?? requestingOrigin)))
  partition.setDevicePermissionHandler(() => false)

  partition.setDisplayMediaRequestHandler((request, respond) => {
    const frame = request.frame
    const contents = frame === null ? undefined : host.contentsOf(frame)
    if (screenGrant !== undefined && screenGrant.contents.id === contents?.id) screenGrant.reached = true
    const current = (): boolean => {
      if (contents === undefined || contents.isDestroyed() || frame === null || frame.detached) return false
      if (frame.parent === null) {
        return chatFrame(contents, contents.getURL(), true) && isMessagesChatDocument(deployment, request.securityOrigin)
      }
      const url = frameUrl(frame)
      return isCallFrame(frame) && url !== undefined && URL.canParse(request.securityOrigin)
        && new URL(url).origin === new URL(request.securityOrigin).origin
    }
    if (!request.videoRequested || !request.userGesture || picking || !current()) { respond({}); return }
    picking = true
    void pickSource(current).then((source) => {
      respond(source === undefined ? {} : { video: { id: source.id, name: source.name } })
    }, (error: unknown) => {
      console.error('desktop messages: screen picker failed', error)
      respond({})
    }).finally(() => { picking = false })
  })

  // One save dialog per guest at a time: the download that has not left its dialog yet, by guest.
  const saving = new Map<number, Electron.DownloadItem>()
  partition.on('will-download', (event, item, contents) => {
    if (!guests.approved(contents) || !isMessagesChatDocument(deployment, contents.getURL())
      || !messagesDownloadAllowed(deployment, item.getURL()) || saving.has(contents.id)) {
      event.preventDefault()
      return
    }
    // None while the person keeps cancelling save dialogs. Element's attachment frame makes opaque ones, and so can any
    // other sandboxed frame: one per click in the guest, shortly after it.
    const opaque = isMessagesOpaqueDownload(item.getURL())
    if (!guests.download(contents, opaque)) {
      event.preventDefault()
      return
    }
    saving.set(contents.id, item)
    item.setSaveDialogOptions({ defaultPath: basename(item.getFilename()) })
    const settle = (): void => { if (saving.get(contents.id) === item) saving.delete(contents.id) }
    // The dialog closed with a place to save: the download runs on its own.
    const updated = (): void => { if (item.getSavePath() !== '') settle() }
    item.on('updated', updated)
    item.once('done', (_event, state) => {
      item.off('updated', updated)
      const dismissed = state === 'cancelled' && item.getSavePath() === ''
      settle()
      if (dismissed) guests.downloadDismissed(contents)
    })
  })
}
