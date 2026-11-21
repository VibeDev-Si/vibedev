/**
 * VibeDev Messages in the desktop shell: Element guests bound to the signed-in VibeDev account, their one-time
 * authorization, links, support room and data removal, and the IPC behind `dshDesktop.messages`. The shell creates
 * this only when the build configures a Messages deployment.
 */
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import type { DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { DesktopBrowserGuests, DesktopGuestPolicy } from './browser-guests.ts'
import { shellGuestMethods } from './guest-guard.ts'
import {
  DESKTOP_IPC,
  type DesktopMessagesAccountState,
  type DesktopMessagesConfig,
  type DesktopMessagesReservation,
  type DesktopMessagesSupportResult,
} from './ipc.ts'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import { MessagesConsent, type MessagesConsentRequest, type MessagesConsentResult, type MessagesDialog } from './messages-consent.ts'
import type { MessagesDeployment } from './messages-deployment.ts'
import { guardMessagesGuest } from './messages-guest.ts'
import { isMessagesChatDocument, messagesExternalUrl, messagesNavigationAllowed, messagesPartition } from './messages-policy.ts'
import type { MessagesSessionGuests } from './messages-session.ts'
import { messagesLogoutScript, messagesSupportOutcome, messagesSupportScript } from './messages-support.ts'
import type { VibeDevIdentity, VibeDevIdentityRead } from './vibedev-account-backend.ts'

/** Main-process deadline of the support script, above its own 14 s request timeout. */
const SUPPORT_TIMEOUT_MS = 20_000
/** Deadline of the Matrix sign-out before data removal goes on without it. */
const LOGOUT_TIMEOUT_MS = 8_000

/** An identity read and the Host start it came from; reads of a later start replace those of an earlier one. */
export interface DesktopMessagesIdentityRead {
  readonly generation: number
  readonly read: VibeDevIdentityRead
}

/** Shell services Messages uses. */
export interface DesktopMessagesHost {
  readonly deployment: MessagesDeployment
  readonly guests: Pick<DesktopBrowserGuests, 'reserve' | 'release' | 'attachedGuest' | 'holds'>
  locale(): DesktopLocale
  readonly ask: MessagesDialog
  /** @returns a fresh identity read, or undefined while no Host serves the VibeDev account. */
  readIdentity(): Promise<DesktopMessagesIdentityRead | undefined>
  /** @returns whether the Host offers the consent service now; false on any failure. */
  consentAvailable(): Promise<boolean>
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
  /** @param partition - Electron partition name. @returns after the partition's chat data is removed; rejects on failure. */
  clear(partition: string): Promise<void>
  /** @param url - HTTP(S) URL the person chose to open. */
  openExternal(url: string): Promise<void>
  /** Tell the primary application document that the known VibeDev account changed. */
  accountChanged(): void
}

interface MessagesLease {
  readonly owner: WebContents
  readonly subject: string
  mismatchReported: boolean
}

function navigationFailed(error: unknown): void {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown'
  console.warn(`desktop messages: guest navigation did not finish (${code})`)
}

function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(`desktop messages: no answer within ${String(milliseconds)} ms`)) }, milliseconds)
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
  private readonly consent: MessagesConsent
  private generation = -1
  private sequence = -1
  private current: VibeDevIdentity = { kind: 'unknown' }
  /** The last signed-in or signed-out answer; an unknown read keeps it. */
  private known: VibeDevIdentity | undefined

  /** @param host - shell services and the deployment. */
  constructor(private readonly host: DesktopMessagesHost) {
    this.consent = new MessagesConsent({
      deployment: host.deployment,
      locale: () => host.locale(),
      available: () => host.consentAvailable(),
      resolve: request => host.resolveConsent(request),
      account: subject => this.account(subject),
      ask: options => host.ask(options),
    })
  }

  /**
   * Apply an identity read. Only a newer read than the last applied one counts. A change of the known account
   * releases the leases of other accounts and notifies the application; an unknown read changes nothing.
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
    if (before !== undefined && sameAccount(before, next)) return
    const subject = next.kind === 'signed-in' ? next.subject : undefined
    void this.releaseWhere(lease => lease.subject !== subject)
    this.host.accountChanged()
  }

  /** @returns the chat site of the deployment. */
  config(): DesktopMessagesConfig {
    const { chatUrl, communityRoomAlias } = this.host.deployment
    return { chatUrl, ...communityRoomAlias === undefined ? {} : { communityRoomAlias } }
  }

  /** @returns the account state after a fresh read; unknown leaves `signedIn` absent. */
  async accountState(): Promise<DesktopMessagesAccountState> {
    const identity = await this.refresh()
    return identity.kind === 'unknown' ? {} : { signedIn: identity.kind === 'signed-in' }
  }

  /**
   * Reserve the one Element guest of the signed-in account; an earlier Messages guest is released first.
   * @param owner - the primary application document.
   * @returns the reservation.
   * @throws Error with localized text while the account is signed out or unknown.
   */
  async acquire(owner: WebContents): Promise<DesktopMessagesReservation> {
    const identity = await this.refresh()
    const messages = this.host.locale().messages
    if (identity.kind === 'signed-out') throw new Error(messages.messagesSignInRequired)
    if (identity.kind === 'unknown') throw new Error(messages.messagesAccountUnavailable)
    const { deployment, guests } = this.host
    const { subject } = identity
    const partition = messagesPartition(deployment, subject)
    if (!this.configured.has(partition)) {
      this.host.configure(partition, subject, {
        approved: contents => this.approved(subject, contents),
        mismatch: (contents) => { this.mismatch(contents) },
      })
      this.configured.add(partition)
    }
    await this.releaseWhere(() => true)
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
      guardMessagesGuest(contents, this.host.deployment)
      return
    }
  }

  /**
   * @param owner - the primary application document.
   * @param id - a Messages lease from the bridge; another lease or a released one is ignored.
   * @returns after the guest is destroyed.
   */
  async release(owner: WebContents, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw new Error('desktop messages: invalid lease')
    const lease = id as DesktopBrowserLeaseId
    if (!this.held().has(lease)) return
    await this.host.guests.release(owner, lease)
    this.leases.delete(lease)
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
    if (typeof id !== 'string') throw new Error('desktop messages: invalid lease')
    const lease = id as DesktopBrowserLeaseId
    const entry = this.held().get(lease)
    if (entry === undefined) return { status: 'failed' }
    if (entry.owner !== owner) throw new Error('desktop messages: the lease belongs to another window')
    const { deployment, guests } = this.host
    if (deployment.supportPath === undefined) return { status: 'unavailable' }
    const guest = guests.attachedGuest(owner, lease)
    if (guest === undefined) return { status: 'failed' }
    if (!isMessagesChatDocument(deployment, guest.getURL())) return { status: 'sign-in' }
    let value: unknown
    try {
      value = await within<unknown>(shellGuestMethods(guest).executeJavaScript(messagesSupportScript(deployment, deployment.supportPath)),
        SUPPORT_TIMEOUT_MS)
    } catch (error) {
      console.warn('desktop messages: the support request did not finish', error instanceof Error ? error.message : 'unknown error')
      return { status: 'failed' }
    }
    if (guests.attachedGuest(owner, lease) !== guest || !isMessagesChatDocument(deployment, guest.getURL())) return { status: 'failed' }
    const outcome = messagesSupportOutcome(deployment, value)
    if (outcome.status !== 'ready') return { status: outcome.status }
    try {
      await shellGuestMethods(guest).loadURL(`${deployment.chatUrl}#/room/${encodeURIComponent(outcome.roomId)}`)
    } catch (error) {
      navigationFailed(error)
      return { status: 'failed' }
    }
    return { status: 'ready' }
  }

  /**
   * After a native confirmation, sign the current account's chat out, close its guests and remove its partition data.
   * @param _owner - the primary application document that asked.
   * @returns whether the data was removed; false when the person cancelled, no account is signed in, or removal failed
   * (the shell then reports the failure itself).
   */
  async clearData(_owner: WebContents): Promise<{ readonly cleared: boolean }> {
    const identity = await this.refresh()
    if (identity.kind !== 'signed-in') return { cleared: false }
    const { subject } = identity
    const { deployment, guests } = this.host
    const messages = this.host.locale().messages
    const choice = await this.host.ask({
      title: messages.messagesTitle,
      message: messages.messagesClearMessage,
      detail: formatDesktopMessage(messages.messagesClearDetail, { account: this.account(subject) }),
      buttons: [messages.messagesClearConfirm, messages.messagesCancel],
      cancelId: 1,
    })
    if (choice !== 0) return { cleared: false }
    for (const [lease, entry] of this.held()) {
      const guest = entry.subject === subject ? guests.attachedGuest(entry.owner, lease) : undefined
      if (guest === undefined || !isMessagesChatDocument(deployment, guest.getURL())) continue
      // The homeserver forgets this device when Element signs out; removal goes on if it cannot.
      const logout = shellGuestMethods(guest).executeJavaScript(messagesLogoutScript())
      await within<unknown>(logout, LOGOUT_TIMEOUT_MS).catch((error: unknown) => {
        console.warn('desktop messages: the chat sign-out did not finish', error instanceof Error ? error.message : 'unknown error')
      })
    }
    await this.releaseWhere(entry => entry.subject === subject)
    try {
      await this.host.clear(messagesPartition(deployment, subject))
    } catch (error) {
      console.error('desktop messages: clearing Messages data failed', error)
      await this.host.ask({ title: messages.messagesTitle, message: messages.messagesClearFailed, detail: '',
        buttons: [messages.updateAcknowledge], cancelId: 0 })
      return { cleared: false }
    }
    return { cleared: true }
  }

  private async refresh(): Promise<VibeDevIdentity> {
    const read = await this.host.readIdentity()
    if (read !== undefined) this.observe(read)
    return read === undefined ? { kind: 'unknown' } : this.current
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

  private mismatch(contents: WebContents): void {
    for (const [lease, entry] of this.held()) {
      if (this.host.guests.attachedGuest(entry.owner, lease)?.id !== contents.id || entry.mismatchReported) continue
      entry.mismatchReported = true
      if (!entry.owner.isDestroyed()) entry.owner.send(DESKTOP_IPC.messagesIdentityMismatch, lease)
    }
  }

  private async releaseWhere(selected: (lease: MessagesLease) => boolean): Promise<void> {
    await Promise.all([...this.held()].filter(([, entry]) => selected(entry)).map(async ([lease, entry]) => {
      this.leases.delete(lease)
      await this.host.guests.release(entry.owner, lease).catch((error: unknown) => {
        console.error('desktop messages: releasing a chat guest failed', error)
      })
    }))
  }

  private async openLink(guest: WebContents, url: string, live: () => boolean): Promise<void> {
    const target = messagesExternalUrl(url)
    if (target === undefined || !live()) return
    if (isMessagesChatDocument(this.host.deployment, target)) {
      void shellGuestMethods(guest).loadURL(target).catch(navigationFailed)
      return
    }
    // One question per guest at a time: a page cannot queue prompts by opening windows in a loop.
    if (this.linkPrompts.has(guest)) return
    this.linkPrompts.add(guest)
    try {
      const messages = this.host.locale().messages
      const choice = await this.host.ask({ title: messages.messagesTitle, message: messages.messagesLinkMessage,
        detail: target.slice(0, 2048), buttons: [messages.messagesLinkOpen, messages.messagesCancel], cancelId: 1 })
      if (choice === 0 && live()) await this.host.openExternal(target)
    } catch (error) {
      console.error('desktop messages: opening a link failed', error)
    } finally {
      this.linkPrompts.delete(guest)
    }
  }
}

/**
 * Register the Messages bridge's IPC handlers; every handler first authenticates the primary application frame.
 * @param ipc - main-process IPC.
 * @param messages - the Messages controller.
 * @param sender - returns the authenticated sender, or throws for any other frame.
 */
export function installDesktopMessagesIpc(ipc: Pick<IpcMain, 'handle'>, messages: DesktopMessagesController,
  sender: (event: IpcMainInvokeEvent) => WebContents): void {
  ipc.handle(DESKTOP_IPC.messagesConfig, (event) => { sender(event); return messages.config() })
  ipc.handle(DESKTOP_IPC.messagesAccountState, (event) => { sender(event); return messages.accountState() })
  ipc.handle(DESKTOP_IPC.messagesAcquire, event => messages.acquire(sender(event)))
  ipc.handle(DESKTOP_IPC.messagesRelease, (event, lease: unknown) => messages.release(sender(event), lease))
  ipc.handle(DESKTOP_IPC.messagesContactSupport, (event, lease: unknown) => messages.contactSupport(sender(event), lease))
  ipc.handle(DESKTOP_IPC.messagesClearData, event => messages.clearData(sender(event)))
}
