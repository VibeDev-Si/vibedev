/**
 * VibeDev Messages in the desktop shell: Element guests bound to the signed-in VibeDev account, their one-time
 * authorization, links, support room and data removal, and the IPC behind `dshDesktop.messages`. The shell creates
 * this only when the build configures a Messages deployment.
 */
import type { IpcMain, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import type { DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { DesktopBrowserGuests, DesktopGuestPolicy } from './browser-guests.ts'
import { GuestGuards, type ShellGuestMethods } from './guest-guard.ts'
import {
  DESKTOP_IPC,
  type DesktopMessagesAccountState,
  type DesktopMessagesConfig,
  type DesktopMessagesReservation,
  type DesktopMessagesSupportResult,
} from './ipc.ts'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import { messagesUnreadCount } from './messages-attention.ts'
import {
  guestNavigationFailed,
  MessagesConsent,
  type MessagesConsentRequest,
  type MessagesConsentResult,
  type MessagesDialog,
} from './messages-consent.ts'
import type { MessagesDeployment } from './messages-deployment.ts'
import { guardMessagesGuest } from './messages-guest.ts'
import { MESSAGES_DOCUMENT_CLICKED_CHANNEL, MESSAGES_LINK_CLICKED_CHANNEL } from './messages-guest-protocol.ts'
import {
  MESSAGES_DOWNLOAD_CLICK_MS,
  MessagesLinkClicks,
  messagesLinkConcern,
  MessagesQuietGuests,
  messagesStripTokens,
  type MessagesLinkConcern,
} from './messages-links.ts'
import { isMessagesChatDocument, isMessagesChatRoute, messagesExternalUrl, messagesNavigationAllowed, messagesPartition } from './messages-policy.ts'
import type { MessagesSessionGuests } from './messages-session.ts'
import { MESSAGES_SUPPORT_BUDGET_MS, messagesLogoutScript, messagesSupportOutcome, messagesSupportScript } from './messages-support.ts'
import type { VibeDevIdentity, VibeDevIdentityRead } from './vibedev-account-backend.ts'

/**
 * Main-process deadline of the support script (20 s), above the script's own budget: its 14 s request, then the wait
 * for Element to learn of the support room and the join, which end with that budget.
 */
const SUPPORT_TIMEOUT_MS = MESSAGES_SUPPORT_BUDGET_MS + 2_000
/** Deadline of the Matrix sign-out before data removal goes on without it. */
const LOGOUT_TIMEOUT_MS = 8_000
/**
 * Deadlines of the account work queue, so that no read or release holds it for long: an account read (the Host's
 * account route, normally answered in milliseconds; past the deadline the account counts as unknown), one guest
 * release, and the removal of one partition (past the deadline it counts as failed). An acquire stays well inside the
 * Messages plugin's 15 s bridge deadline.
 */
const IDENTITY_TIMEOUT_MS = 5_000
const RELEASE_TIMEOUT_MS = 5_000
const CLEAR_TIMEOUT_MS = 30_000

/** An identity read and the Host start it came from; reads of a later start replace those of an earlier one. */
export interface DesktopMessagesIdentityRead {
  readonly generation: number
  readonly read: VibeDevIdentityRead
}

/** Shell services Messages uses. */
export interface DesktopMessagesHost {
  /** @returns whether a shell dialog is open now; a link question would replace it. */
  dialogOpen(): boolean
  readonly deployment: MessagesDeployment
  readonly guests: Pick<DesktopBrowserGuests, 'reserve' | 'release' | 'attachedGuest' | 'holds'>
  locale(): DesktopLocale
  readonly ask: MessagesDialog
  /** @returns a fresh identity read, or undefined while no Host serves the VibeDev account. */
  readIdentity(): Promise<DesktopMessagesIdentityRead | undefined>
  /** @returns whether the Host offers the consent service now, or undefined when the Host did not answer. */
  consentAvailable(): Promise<boolean | undefined>
  /** @param request - the person's answer. @returns the plugin's answer; never rejects. */
  resolveConsent(request: MessagesConsentRequest): Promise<MessagesConsentResult>
  /**
   * Install the partition's request, permission and download handlers; called once per partition.
   * @param partition - Electron partition name.
   * @param subject - VibeDev user id the partition belongs to.
   * @param guests - the partition's current guests.
   */
  configure(partition: string, subject: string, guests: MessagesSessionGuests): void
  /**
   * @param contents - a WebContents Electron just created.
   * @param partition - a configured Electron partition name.
   * @returns whether the contents uses that partition's session.
   */
  sameSession(contents: WebContents, partition: string): boolean
  /** @returns the `persist:vdm-…` partitions this computer stores, of any account and deployment. */
  partitions(): Promise<readonly string[]>
  /** @param partition - Electron partition name. @returns after the partition's chat data is removed; rejects on failure. */
  clear(partition: string): Promise<void>
  /** @param url - HTTP(S) URL the person chose to open. */
  openExternal(url: string): Promise<void>
  /** Tell the primary application document that the known VibeDev account changed. */
  accountChanged(): void
  /** Bring the application window forward, as the tray's 「打开」 does. */
  focus(): void
  /**
   * @param count - Element's count of rooms with unread notifications in the current chat; 0 without one.
   * @param increased - whether the count grew since the last report.
   */
  unread(count: number, increased: boolean): void
  /**
   * Offer the person's actions on text selected in a current chat: copying it and translating it (messages-translate.ts).
   * @param selection - the selected text; it never reaches the application document.
   */
  selectionMenu(selection: string): void
}

interface MessagesLease {
  readonly owner: WebContents
  readonly subject: string
  mismatchReported: boolean
}

function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(/* plain-error: Every caller logs a missed deadline and goes on as if the work failed. */ new Error(`desktop messages: no answer within ${String(milliseconds)} ms`)) }, milliseconds)
  })
  return Promise.race([promise, deadline]).finally(() => { clearTimeout(timer) })
}

function sameAccount(left: VibeDevIdentity, right: VibeDevIdentity): boolean {
  if (left.kind === 'signed-in' && right.kind === 'signed-in') return left.subject === right.subject
  return left.kind === right.kind
}

/** Messages leases, the account they belong to, and the operations of the Messages bridge. */
export class DesktopMessagesController {
  private readonly leases = new Map<DesktopBrowserLeaseId, MessagesLease>()
  private readonly configured = new Set<string>()
  private readonly linkPrompts = new WeakSet<WebContents>()
  /** The link the person last clicked in each chat guest's Element document; that window alone opens without a question. */
  private readonly linkClicks = new MessagesLinkClicks()
  /** Guests whose page-opened windows are dropped after the person cancelled one. */
  private readonly quietGuests = new MessagesQuietGuests()
  /**
   * When the person last clicked in each guest, by WebContents id: in the Element document, or a mouse button released
   * over any of its frames. An opaque download uses it up.
   */
  private readonly downloadClicks = new Map<number, number>()
  /** Guests whose downloads are dropped after the person cancelled a save dialog. */
  private readonly downloadQuiet = new MessagesQuietGuests()
  /** Notifications each guest showed and the person has not clicked yet, by WebContents id; a click uses one up. */
  private readonly shownNotifications = new Map<number, number>()
  /** Element's unread count of each chat guest, by WebContents id, read from its title (messages-attention.ts). */
  private readonly unreadCounts = new Map<number, number>()
  private unreadReported = 0
  /** When the last clicked notification brought the window forward; one per second at most. */
  private notificationOpened = Number.NEGATIVE_INFINITY
  private readonly guards = new GuestGuards()
  private readonly consent: MessagesConsent
  /** Account work runs one task at a time: reservations, data removal, and the release after an account change. */
  private queue: Promise<void> = Promise.resolve()
  private generation = -1
  private sequence = -1
  private current: VibeDevIdentity = { kind: 'unknown' }
  /** The last signed-in or signed-out answer; an unknown read keeps it. */
  private known: VibeDevIdentity | undefined
  /** Whether a bridge call answered while the account was unknown; the next known account is then announced. */
  private answeredUnknown = false

  /** @param host - shell services and the deployment. */
  constructor(private readonly host: DesktopMessagesHost) {
    this.consent = new MessagesConsent({
      deployment: host.deployment,
      locale: () => host.locale(),
      available: () => host.consentAvailable(),
      resolve: request => host.resolveConsent(request),
      account: subject => this.account(subject),
      ask: options => host.ask(options),
      shellMethods: guest => this.guards.shellMethods(guest),
    })
  }

  /**
   * Apply an identity read. Only a newer read than the last applied one counts. A change of the known account
   * releases the leases of other accounts and then notifies the application; an unknown read changes nothing. A known
   * read also notifies after a bridge call answered while the account was unknown, so that the application asks
   * again; the first known account notifies only then, since otherwise the call that read it already answered.
   * @param identity - a read from the account poll or a bridge call.
   */
  observe(identity: DesktopMessagesIdentityRead): void {
    const stale = identity.generation === this.generation ? identity.read.sequence <= this.sequence : identity.generation < this.generation
    if (stale) return
    this.generation = identity.generation
    this.sequence = identity.read.sequence
    this.current = identity.read.identity
    const next = identity.read.identity
    if (next.kind === 'unknown') return
    const before = this.known
    this.known = next
    const changed = before !== undefined && !sameAccount(before, next)
    if (!changed && !this.answeredUnknown) return
    this.answeredUnknown = false
    const subject = next.kind === 'signed-in' ? next.subject : undefined
    void this.exclusive(() => this.releaseWhere(lease => lease.subject !== subject))
      .then(() => { this.host.accountChanged() })
      .catch((error: unknown) => { console.error('desktop messages: applying an account change failed', error) })
  }

  /** @returns the chat site of the deployment, and whether it configures the support endpoint `contactSupport()` uses. */
  config(): DesktopMessagesConfig {
    const { chatUrl, communityRoomAlias, supportPath } = this.host.deployment
    return { chatUrl, ...communityRoomAlias === undefined ? {} : { communityRoomAlias }, supportAvailable: supportPath !== undefined }
  }

  /** @returns the account state after a fresh read; unknown leaves `signedIn` absent. */
  async accountState(): Promise<DesktopMessagesAccountState> {
    const identity = await this.refresh()
    if (identity.kind !== 'unknown') return { signedIn: identity.kind === 'signed-in' }
    this.answeredUnknown = true
    return {}
  }

  /**
   * Reserve the one Element guest of the signed-in account; an earlier Messages guest is released first.
   * @param owner - the primary application document.
   * @returns the reservation.
   * @throws Error with localized text while the account is signed out or unknown, or changed during the release.
   */
  acquire(owner: WebContents): Promise<DesktopMessagesReservation> {
    return this.exclusive(async () => {
      const identity = await this.refresh()
      const messages = this.host.locale().messages
      if (identity.kind === 'signed-out') {
        throw /* plain-error: localized text; Electron's invoke carries only the message */ new Error(messages.messagesSignInRequired)
      }
      if (identity.kind === 'unknown') {
        this.answeredUnknown = true
        throw /* plain-error: localized text; Electron's invoke carries only the message */ new Error(messages.messagesAccountUnavailable)
      }
      const { deployment, guests } = this.host
      const { subject } = identity
      const partition = messagesPartition(deployment, subject)
      if (!this.configured.has(partition)) {
        this.host.configure(partition, subject, {
          approved: contents => this.approved(subject, contents),
          mismatch: (contents) => { this.mismatch(contents) },
          download: (contents, opaque) => this.takeDownload(contents, opaque),
          downloadDismissed: (contents) => { this.downloadQuiet.quiet(contents) },
        })
        this.configured.add(partition)
      }
      await this.releaseWhere(() => true)
      // The account can change while the earlier guests close; a lease is reserved only for the account still known.
      if (!this.isKnownAccount(subject)) {
        throw /* plain-error: localized text; Electron's invoke carries only the message */ new Error(messages.messagesAccountUnavailable)
      }
      // The policy exists before the lease it decides for; it reads the lease once reserved.
      const reserved: { lease?: DesktopBrowserLeaseId } = {}
      const live = (guest: WebContents): boolean => reserved.lease !== undefined && this.held().has(reserved.lease)
        && guests.attachedGuest(owner, reserved.lease) === guest
      const policy: DesktopGuestPolicy = {
        navigate: (guest, url, source) => messagesNavigationAllowed(deployment, url, source)
          && !this.consent.intercept(guest, subject, url, () => live(guest)),
        open: (guest, url) => { void this.openLink(guest, url, () => live(guest)) },
      }
      const lease = guests.reserve(owner, partition, policy)
      reserved.lease = lease
      this.leases.set(lease, { owner, subject, mismatchReported: false })
      return { lease, partition, chatUrl: deployment.chatUrl }
    })
  }

  /**
   * Guard a new guest of a Messages partition before its `<webview>` element can reach it: Electron creates the guest
   * and announces it before it tells the application document the guest's id. Other WebContents are left alone.
   * @param contents - a WebContents Electron just created.
   */
  adopt(contents: WebContents): void {
    if (contents.getType() !== 'webview') return
    for (const partition of this.configured) {
      if (!this.host.sameSession(contents, partition)) continue
      try {
        // Element leaves the context menu of a selection to the browser; the guard keeps it from the element and hands
        // it to the shell, which offers copying and translating the selection.
        guardMessagesGuest(this.guards, contents, this.host.deployment, (name, args) => {
          if (name === 'context-menu') this.contextMenu(contents, args[1])
        })
        // A mouse button released over any frame of the guest is a click that lets one opaque download start (Element's
        // attachment frame); it ends no quiet period, which only a click the preload saw in the Element document does.
        contents.on('before-mouse-event', (_event, mouse) => { if (mouse.type === 'mouseUp') this.downloadClicks.set(contents.id, Date.now()) })
        // A guest never answers a server's request for a client certificate; Electron would otherwise offer the first one.
        contents.on('select-client-certificate', (event, _url, _list, callback) => {
          event.preventDefault()
          // Electron continues without a certificate when the callback receives none; its typing asks for one.
          ;(callback as (certificate?: Electron.Certificate) => void)()
        })
        // Element keeps its unread count in the document title; the shell turns it into attention (messages-attention.ts).
        contents.on('page-title-updated', (_event, title) => {
          this.unreadCounts.set(contents.id, messagesUnreadCount(title))
          this.reportUnread()
        })
        contents.once('destroyed', () => {
          this.linkClicks.forget(contents)
          this.quietGuests.forget(contents)
          this.shownNotifications.delete(contents.id)
          this.downloadClicks.delete(contents.id)
          this.downloadQuiet.forget(contents)
          this.unreadCounts.delete(contents.id)
          this.reportUnread()
        })
      } catch (error) {
        // A chat guest that could not be guarded is never shown.
        console.error('desktop messages: guarding a chat guest failed', error)
        contents.close({ waitForBeforeUnload: false })
      }
      return
    }
  }

  /**
   * @param contents - any WebContents, such as the focused one the Edit menu sends keys to.
   * @returns the original methods of a chat guest, which the shell keeps for its own calls, or the contents itself.
   */
  shellMethods(contents: ShellGuestMethods): ShellGuestMethods {
    return this.guards.shellMethods(contents)
  }

  /**
   * @param owner - the primary application document.
   * @param id - a Messages lease from the bridge; another lease or a released one is ignored.
   * @returns after the guest is destroyed.
   */
  async release(owner: WebContents, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw /* plain-error: Rejects a malformed IPC argument from the app document; Electron's invoke carries only the message. */ new Error('desktop messages: invalid lease')
    const lease = id as DesktopBrowserLeaseId
    if (!this.held().has(lease)) return
    await this.host.guests.release(owner, lease)
    this.leases.delete(lease)
    this.reportUnread()
  }

  /**
   * The person clicked a system notification of a chat: bring the window forward and ask the Messages plugin to show
   * the chat; Element opens the room itself. Only the Element document of a current guest is heard.
   * @param sender - the WebContents that sent the message.
   * @param frame - the frame that sent it.
   */
  notificationClicked(sender: WebContents, frame: WebFrameMain | null): void {
    const owner = this.ownerOf(sender)
    if (owner === undefined || frame === null || frame !== sender.mainFrame) return
    if (!isMessagesChatDocument(this.host.deployment, frame.url)) return
    // A click needs a notification the guest showed and nobody clicked yet; a page cannot make one up.
    const shown = this.shownNotifications.get(sender.id) ?? 0
    if (shown === 0) return
    this.shownNotifications.set(sender.id, shown - 1)
    const now = Date.now()
    if (now - this.notificationOpened < 1_000) return
    this.notificationOpened = now
    this.host.focus()
    if (!owner.isDestroyed()) owner.send(DESKTOP_IPC.messagesOpenRequested, { reason: 'notification' })
  }

  /**
   * Open the account's support room in the lease's chat.
   * @param owner - the primary application document.
   * @param id - a Messages lease from the bridge.
   * @returns `sign-in` for a chat without a Matrix session, `failed` for a released lease, a guest that is not
   * attached, or a request that failed or ran past its deadline, and the support endpoint's answer otherwise.
   * @throws Error for a value that is not a lease, or a lease of another window.
   */
  async contactSupport(owner: WebContents, id: unknown): Promise<DesktopMessagesSupportResult> {
    if (typeof id !== 'string') throw /* plain-error: Rejects a malformed IPC argument from the app document; Electron's invoke carries only the message. */ new Error('desktop messages: invalid lease')
    const lease = id as DesktopBrowserLeaseId
    const entry = this.held().get(lease)
    if (entry === undefined) return { status: 'failed' }
    if (entry.owner !== owner) throw /* plain-error: Rejects a lease of another window; Electron's invoke carries only the message. */ new Error('desktop messages: the lease belongs to another window')
    const { deployment, guests } = this.host
    if (deployment.supportPath === undefined) return { status: 'unavailable' }
    const guest = guests.attachedGuest(owner, lease)
    if (guest === undefined) return { status: 'failed' }
    if (!isMessagesChatDocument(deployment, guest.getURL())) return { status: 'sign-in' }
    const shell = this.guards.shellMethods(guest)
    let value: unknown
    try {
      value = await within<unknown>(shell.executeJavaScript(messagesSupportScript(deployment, deployment.supportPath)), SUPPORT_TIMEOUT_MS)
    } catch (error) {
      console.warn('desktop messages: the support request did not finish', error instanceof Error ? error.message : 'unknown error')
      return { status: 'failed' }
    }
    if (guests.attachedGuest(owner, lease) !== guest || !isMessagesChatDocument(deployment, guest.getURL())) return { status: 'failed' }
    const outcome = messagesSupportOutcome(deployment, value)
    if (outcome.status !== 'ready') return { status: outcome.status }
    try {
      await shell.loadURL(`${deployment.chatUrl}#/room/${encodeURIComponent(outcome.roomId)}`)
    } catch (error) {
      guestNavigationFailed(error)
      return { status: 'failed' }
    }
    return { status: 'ready' }
  }

  /**
   * Remove chat data after a native confirmation. Signed in: sign the account's chat out, close its guests and clear
   * its partition. Signed out: close every chat guest and clear every Messages partition this computer stores, of
   * accounts that signed out and of earlier deployments. Unknown: ask nothing and remove nothing. The question holds
   * no account work: reservations and account changes go on while it is open, and the answer counts only for the
   * account state it was asked for, read again once the removal's turn in the queue comes.
   * @param _owner - the primary application document that asked.
   * @returns whether the data was removed; false when the person cancelled, the account is unknown or changed while
   * the question was open, or removal failed (the shell then reports the failure itself).
   */
  async clearData(_owner: WebContents): Promise<{ readonly cleared: boolean }> {
    const identity = await this.refresh()
    if (identity.kind === 'unknown') {
      this.answeredUnknown = true
      return { cleared: false }
    }
    const messages = this.host.locale().messages
    const choice = identity.kind === 'signed-out'
      ? await this.host.ask({ title: messages.messagesTitle, message: messages.messagesClearAllMessage,
        detail: messages.messagesClearAllDetail, buttons: [messages.messagesClearAllConfirm, messages.messagesCancel], cancelId: 1 })
      : await this.host.ask({
        title: messages.messagesTitle,
        message: messages.messagesClearMessage,
        detail: formatDesktopMessage(messages.messagesClearDetail, { account: this.account(identity.subject) }),
        buttons: [messages.messagesClearConfirm, messages.messagesCancel],
        cancelId: 1,
      })
    if (choice !== 0) return { cleared: false }
    const outcome = await this.exclusive(async (): Promise<'cleared' | 'changed' | 'failed'> => {
      const now = await this.refresh()
      if (identity.kind === 'signed-out') {
        // An account that signed in while the question was open keeps its chat.
        if (now.kind !== 'signed-out') return 'changed'
        await this.releaseWhere(() => true)
        return await this.clearPartitions(async () => [...new Set([...this.configured, ...await this.host.partitions()])])
      }
      const { subject } = identity
      if (now.kind !== 'signed-in' || now.subject !== subject) return 'changed'
      const { deployment, guests } = this.host
      for (const [lease, entry] of this.held()) {
        const guest = entry.subject === subject ? guests.attachedGuest(entry.owner, lease) : undefined
        if (guest === undefined || !isMessagesChatDocument(deployment, guest.getURL())) continue
        // The homeserver forgets this device when Element signs out; removal goes on if it cannot.
        await within<unknown>(this.guards.shellMethods(guest).executeJavaScript(messagesLogoutScript()), LOGOUT_TIMEOUT_MS)
          .catch((error: unknown) => {
            console.warn('desktop messages: the chat sign-out did not finish', error instanceof Error ? error.message : 'unknown error')
          })
      }
      await this.releaseWhere(entry => entry.subject === subject)
      return await this.clearPartitions(() => Promise.resolve([messagesPartition(deployment, subject)]))
    })
    // The failure notice is asked outside the queue, like the question.
    if (outcome === 'failed') {
      await this.host.ask({ title: messages.messagesTitle, message: messages.messagesClearFailed, detail: '',
        buttons: [messages.updateAcknowledge], cancelId: 0 })
    }
    return { cleared: outcome === 'cleared' }
  }

  private async clearPartitions(partitions: () => Promise<readonly string[]>): Promise<'cleared' | 'failed'> {
    try {
      const removals = (await partitions()).map(partition => within(this.host.clear(partition), CLEAR_TIMEOUT_MS))
      const failures = (await Promise.allSettled(removals)).filter(result => result.status === 'rejected')
      if (failures.length > 0) throw /* plain-error: Caught below: the failures are logged together and the clear reports failed. */ new AggregateError(failures.map((result): unknown => result.reason), 'Messages partitions were not cleared')
    } catch (error) {
      console.error('desktop messages: clearing Messages data failed', error)
      return 'failed'
    }
    return 'cleared'
  }

  /** Run account work after the work queued before it, whatever that work's outcome. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** @returns a fresh account read; a read that fails or runs past IDENTITY_TIMEOUT_MS counts as unknown. */
  private async refresh(): Promise<VibeDevIdentity> {
    let read: DesktopMessagesIdentityRead | undefined
    try {
      read = await within(this.host.readIdentity(), IDENTITY_TIMEOUT_MS)
    } catch (error) {
      console.warn('desktop messages: the VibeDev account could not be read; treating it as unknown',
        error instanceof Error ? error.message : 'unknown error')
      return { kind: 'unknown' }
    }
    if (read !== undefined) this.observe(read)
    return read === undefined ? { kind: 'unknown' } : this.current
  }

  private isKnownAccount(subject: string): boolean {
    return this.known?.kind === 'signed-in' && this.known.subject === subject
  }

  private account(subject: string): string {
    const known = this.known
    const parts = known?.kind === 'signed-in' && known.subject === subject ? [known.name, known.email].filter(part => part !== undefined) : []
    return parts.length > 0 ? parts.join(' · ') : formatDesktopMessage(this.host.locale().messages.messagesAccountId, { id: subject })
  }

  /** Current leases; entries of leases the guest owner released by other paths are dropped here. */
  private held(): Map<DesktopBrowserLeaseId, MessagesLease> {
    for (const lease of this.leases.keys()) {
      if (!this.host.guests.holds(lease)) this.leases.delete(lease)
    }
    return this.leases
  }

  private approved(subject: string, contents: WebContents): boolean {
    for (const [lease, entry] of this.held()) {
      if (entry.subject === subject && this.host.guests.attachedGuest(entry.owner, lease)?.id === contents.id) return true
    }
    return false
  }

  /**
   * @param contents - a guest that asked for a context menu.
   * @param params - Electron's context-menu parameters.
   */
  private contextMenu(contents: WebContents, params: unknown): void {
    if (this.ownerOf(contents) === undefined || typeof params !== 'object' || params === null || !('selectionText' in params)) return
    const selection = params.selectionText
    if (typeof selection === 'string' && selection.trim() !== '') this.host.selectionMenu(selection)
  }

  /**
   * The guest's preload reports a notification the Element document created; each is one click the shell may hear.
   * At most 20 unclicked notifications are remembered per guest.
   * @param sender - the WebContents that sent the message.
   * @param frame - the frame that sent it.
   */
  notificationShown(sender: WebContents, frame: WebFrameMain | null): void {
    if (frame === null || frame !== sender.mainFrame || this.ownerOf(sender) === undefined) return
    if (!isMessagesChatDocument(this.host.deployment, frame.url)) return
    this.shownNotifications.set(sender.id, Math.min((this.shownNotifications.get(sender.id) ?? 0) + 1, 20))
  }

  /**
   * The guest's preload saw the person click in the Element document itself (a click inside a frame of it never gets
   * here): a quiet period ends, unless the person cancelled three times in a row, and one opaque download may start.
   * @param sender - the WebContents that sent the message.
   * @param frame - the frame that sent it.
   */
  documentClicked(sender: WebContents, frame: WebFrameMain | null): void {
    if (frame === null || frame !== sender.mainFrame || this.ownerOf(sender) === undefined) return
    if (!isMessagesChatDocument(this.host.deployment, frame.url)) return
    this.downloadClicks.set(sender.id, Date.now())
    this.quietGuests.clear(sender)
    this.downloadQuiet.clear(sender)
  }

  /**
   * @param contents - a guest that starts a download.
   * @param opaque - whether it is an opaque blob download.
   * @returns whether it may start now; an opaque one uses up the person's latest click.
   */
  private takeDownload(contents: WebContents, opaque: boolean): boolean {
    if (this.downloadQuiet.isQuiet(contents)) return false
    if (!opaque) return true
    const at = this.downloadClicks.get(contents.id)
    if (at === undefined || Date.now() - at > MESSAGES_DOWNLOAD_CLICK_MS) return false
    this.downloadClicks.delete(contents.id)
    return true
  }

  /**
   * The guest's preload saw the person click a link in the Element document; a window for exactly that link may then open
   * without a question, once.
   * @param sender - the WebContents that sent the message.
   * @param frame - the frame that sent it.
   * @param href - the clicked link's address.
   */
  linkClicked(sender: WebContents, frame: WebFrameMain | null, href: unknown): void {
    if (typeof href !== 'string' || href.length > 8192 || frame === null || frame !== sender.mainFrame) return
    if (this.ownerOf(sender) === undefined || !isMessagesChatDocument(this.host.deployment, frame.url)) return
    this.linkClicks.note(sender, href)
  }

  /** @param contents - any WebContents. @returns the owner of the current lease it is the guest of. */
  private ownerOf(contents: WebContents): WebContents | undefined {
    for (const [lease, entry] of this.held()) {
      if (this.host.guests.attachedGuest(entry.owner, lease)?.id === contents.id) return entry.owner
    }
    return undefined
  }

  /** Report Element's unread count of the current chats when it changed. */
  private reportUnread(): void {
    let count = 0
    for (const [lease, entry] of this.held()) {
      const guest = this.host.guests.attachedGuest(entry.owner, lease)
      if (guest !== undefined) count += this.unreadCounts.get(guest.id) ?? 0
    }
    if (count === this.unreadReported) return
    const increased = count > this.unreadReported
    this.unreadReported = count
    this.host.unread(count, increased)
  }

  private mismatch(contents: WebContents): void {
    for (const [lease, entry] of this.held()) {
      if (this.host.guests.attachedGuest(entry.owner, lease)?.id !== contents.id || entry.mismatchReported) continue
      entry.mismatchReported = true
      if (!entry.owner.isDestroyed()) entry.owner.send(DESKTOP_IPC.messagesIdentityMismatch, lease)
    }
  }

  /**
   * Release the selected leases. The browser guests forget a lease before its guest closes, so a guest that does not
   * report its end within RELEASE_TIMEOUT_MS no longer holds anything and the queue goes on without it.
   */
  private async releaseWhere(selected: (lease: MessagesLease) => boolean): Promise<void> {
    await Promise.all([...this.held()].filter(([, entry]) => selected(entry)).map(async ([lease, entry]) => {
      this.leases.delete(lease)
      await within(this.host.guests.release(entry.owner, lease), RELEASE_TIMEOUT_MS).catch((error: unknown) => {
        console.error('desktop messages: releasing a chat guest failed', error)
      })
    }))
    this.reportUnread()
  }

  private async openLink(guest: WebContents, url: string, live: () => boolean): Promise<void> {
    const external = messagesExternalUrl(url)
    if (external === undefined || !live()) return
    // A room, a user or home of this chat opens in the guest; any other address, of this site too, opens in the browser.
    if (isMessagesChatRoute(this.host.deployment, external)) {
      void this.guards.shellMethods(guest).loadURL(external).catch(guestNavigationFailed)
      return
    }
    // Only the link the person just clicked in the Element document opens at once (messages-links.ts); windows of frames
    // inside the chat and those a page opens by itself show the address first. Sign-in tokens never reach the browser.
    const clicked = this.linkClicks.take(guest, external)
    const target = messagesStripTokens(external)
    const concern: MessagesLinkConcern | undefined = messagesLinkConcern(target) ?? (clicked ? undefined : { kind: 'no-gesture' })
    if (concern === undefined) {
      await this.host.openExternal(target).catch((error: unknown) => { console.error('desktop messages: opening a link failed', error) })
      return
    }
    // After the person cancelled a window they did not click, further unclicked ones are dropped for a while, whatever
    // made the address worth a question: a page cannot keep the question up by opening windows in a loop.
    if (!clicked && this.quietGuests.isQuiet(guest)) return
    // Never over another shell question: it would replace that one (the microphone and camera, screen sharing, sign-in, a
    // translation), which would then fail as unanswered.
    if (this.host.dialogOpen()) return
    // One question per guest at a time.
    if (this.linkPrompts.has(guest)) return
    this.linkPrompts.add(guest)
    try {
      const messages = this.host.locale().messages
      const reason = concern.kind === 'ip-address' ? messages.messagesLinkConcernIpAddress
        : concern.kind === 'local' ? messages.messagesLinkConcernLocal
          : concern.kind === 'punycode' ? formatDesktopMessage(messages.messagesLinkConcernPunycode, { name: concern.name })
            : concern.kind === 'port' ? messages.messagesLinkConcernPort
              : concern.kind === 'long' ? messages.messagesLinkConcernLong : messages.messagesLinkConcernNoGesture
      const choice = await this.host.ask({ title: messages.messagesTitle, message: messages.messagesLinkMessage,
        detail: `${target.slice(0, 2048)}\n\n${reason}`, buttons: [messages.messagesLinkOpen, messages.messagesCancel], cancelId: 1 })
      if (choice === 0 && live()) {
        if (!clicked) this.quietGuests.forget(guest)
        await this.host.openExternal(target)
      } else if (!clicked) {
        // Cancelled, or replaced by another shell question: either way the page's windows are dropped for a while.
        this.quietGuests.quiet(guest)
      }
    } catch (error) {
      console.error('desktop messages: opening a link failed', error)
    } finally {
      this.linkPrompts.delete(guest)
    }
  }
}

/**
 * Register the Messages bridge's IPC handlers; every handler first authenticates the primary application frame. The
 * chat guest's one message, a clicked notification, is checked by the controller against its current guests.
 * @param ipc - main-process IPC.
 * @param messages - the Messages controller.
 * @param sender - returns the authenticated sender, or throws for any other frame.
 */
export function installDesktopMessagesIpc(ipc: Pick<IpcMain, 'handle' | 'on'>, messages: DesktopMessagesController,
  sender: (event: IpcMainInvokeEvent) => WebContents): void {
  ipc.handle(DESKTOP_IPC.messagesConfig, (event) => { sender(event); return messages.config() })
  ipc.handle(DESKTOP_IPC.messagesAccountState, (event) => { sender(event); return messages.accountState() })
  ipc.handle(DESKTOP_IPC.messagesAcquire, event => messages.acquire(sender(event)))
  ipc.handle(DESKTOP_IPC.messagesRelease, (event, lease: unknown) => messages.release(sender(event), lease))
  ipc.handle(DESKTOP_IPC.messagesContactSupport, (event, lease: unknown) => messages.contactSupport(sender(event), lease))
  ipc.handle(DESKTOP_IPC.messagesClearData, event => messages.clearData(sender(event)))
  ipc.on(DESKTOP_IPC.messagesNotificationClicked, (event) => { messages.notificationClicked(event.sender, event.senderFrame) })
  ipc.on(MESSAGES_LINK_CLICKED_CHANNEL, (event, href: unknown) => { messages.linkClicked(event.sender, event.senderFrame, href) })
  ipc.on(DESKTOP_IPC.messagesNotificationShown, (event) => { messages.notificationShown(event.sender, event.senderFrame) })
  ipc.on(MESSAGES_DOCUMENT_CLICKED_CHANNEL, (event) => { messages.documentClicked(event.sender, event.senderFrame) })
}
