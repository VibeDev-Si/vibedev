/**
 * One-time chat authorization: when the gateway redirects a Messages guest to the VibeDev authorization page, the
 * shell asks the person natively and lets the VibeDev account plugin answer with the app's account. Without that
 * service the authorization page loads as an ordinary web page; when the native path fails, the person can still
 * continue there.
 */
import type { WebContents } from 'electron'
import type { ShellGuestMethods } from './guest-guard.ts'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import type { MessagesDeployment } from './messages-deployment.ts'
import { messagesConsentCallback, messagesConsentHandle, messagesMatrixUserId } from './messages-policy.ts'

/** What the shell asks the account plugin to answer for one authorization request. */
export interface MessagesConsentRequest {
  /** VibeDev user id the guest's partition belongs to. */
  readonly subject: string
  /** Handle of the gateway's pending authorization request. */
  readonly handle: string
  readonly approve: boolean
}

/** The account plugin's answer (`vibedevDesktopChatConsent`), or `unavailable` when the Host offers no such service. */
export type MessagesConsentResult =
  | { readonly status: 'redirect'; readonly url: string }
  | { readonly status: 'signed-out' | 'mismatch' | 'rejected' | 'failed' | 'unavailable' }

const STATUSES = new Set(['signed-out', 'mismatch', 'rejected', 'failed', 'unavailable'])

/**
 * Read a consent answer that crossed the Host process boundary; the redirect target is checked against the
 * deployment later, with the person's choice.
 * @param value - The `result` of a Host reply.
 * @returns The answer, or `failed` when the value is not one.
 */
export function parseMessagesConsentResult(value: unknown): MessagesConsentResult {
  if (typeof value !== 'object' || value === null || !('status' in value)) return { status: 'failed' }
  if (value.status === 'redirect') {
    return 'url' in value && typeof value.url === 'string' && value.url.length <= 1024
      ? { status: 'redirect', url: value.url } : { status: 'failed' }
  }
  return typeof value.status === 'string' && STATUSES.has(value.status)
    ? { status: value.status as Exclude<MessagesConsentResult['status'], 'redirect'> } : { status: 'failed' }
}

/** Dialog content shown over the application window. */
export interface MessagesDialogOptions {
  readonly title: string
  readonly message: string
  readonly detail: string
  readonly buttons: readonly string[]
  readonly cancelId: number
}

/**
 * Shows one dialog. Resolves to the chosen button, `cancelId` when the person dismissed it, and undefined when nobody
 * answered: the shell could not show it (a mandatory update, no application window) or closed it itself.
 */
export type MessagesDialog = (options: MessagesDialogOptions) => Promise<number | undefined>

/** What the authorization needs from the shell. */
export interface MessagesConsentHost {
  readonly deployment: MessagesDeployment
  locale(): DesktopLocale
  /** @returns whether the Host offers the consent service, or undefined when the Host did not answer. */
  available(): Promise<boolean | undefined>
  /** @param request - the person's answer. @returns the plugin's answer; never rejects. */
  resolve(request: MessagesConsentRequest): Promise<MessagesConsentResult>
  /** @param subject - VibeDev user id. @returns how the confirmation names that account. */
  account(subject: string): string
  readonly ask: MessagesDialog
  /** @param guest - a Messages guest. @returns the methods the shell keeps for its own calls on it. */
  shellMethods(guest: WebContents): ShellGuestMethods
}

/** Detail of the dialog that offers web authorization, per answer; a redirect lands here only when it is not the callback. */
const FAILURE_DETAIL = {
  redirect: 'messagesConsentFailedDetail',
  failed: 'messagesConsentFailedDetail',
  unavailable: 'messagesConsentFailedDetail',
  rejected: 'messagesConsentRejectedDetail',
  'signed-out': 'messagesConsentSignedOutDetail',
  mismatch: 'messagesConsentMismatchDetail',
} as const satisfies Record<MessagesConsentResult['status'], keyof DesktopLocale['messages']>

/**
 * Log a guest navigation the shell started that did not finish; the URL may carry a one-time code, so only the error
 * code is logged.
 * @param error - the rejection of `loadURL`.
 */
export function guestNavigationFailed(error: unknown): void {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown'
  console.warn(`desktop messages: guest navigation did not finish (${code})`)
}

/** Runs at most one authorization per guest and remembers a person's choice of web authorization for that request. */
export class MessagesConsent {
  private readonly running = new WeakSet<WebContents>()
  private readonly webAuthorization = new WeakMap<WebContents, string>()

  /** @param host - shell services and the deployment. */
  constructor(private readonly host: MessagesConsentHost) {}

  /**
   * Decide a main-frame navigation of a Messages guest.
   * @param guest - the attached guest.
   * @param subject - VibeDev user id of the guest's lease.
   * @param url - navigation target.
   * @param live - whether the guest still belongs to a current lease of that user; checked after every wait.
   * @returns true when the target is the authorization page and the shell takes the request over; the caller stops
   * the navigation. False leaves the navigation to the navigation rules.
   */
  intercept(guest: WebContents, subject: string, url: string, live: () => boolean): boolean {
    const handle = messagesConsentHandle(this.host.deployment, url)
    if (handle === undefined || this.webAuthorization.get(guest) === handle) return false
    if (!this.running.has(guest)) {
      this.running.add(guest)
      void this.authorize(guest, subject, handle, url, live)
        .catch((error: unknown) => { console.error('desktop messages: authorization failed', error) })
        .finally(() => { this.running.delete(guest) })
    }
    return true
  }

  private async authorize(guest: WebContents, subject: string, handle: string, url: string, live: () => boolean): Promise<void> {
    const { deployment } = this.host
    // The guest refuses its element everything but Element; the authorization pages load through the shell's own method.
    const load = (target: string): void => { void this.host.shellMethods(guest).loadURL(target).catch(guestNavigationFailed) }
    const web = (): void => {
      this.webAuthorization.set(guest, handle)
      load(url)
    }
    const signIn = (): void => { load(`${deployment.chatUrl}#/login`) }
    // A Host that does not answer is asked once more before the web page takes over, and the reason is logged.
    const available = await this.host.available() ?? await this.host.available()
    if (available !== true) {
      if (available === undefined) console.warn('desktop messages: the Host did not report the consent service; using web authorization')
      if (live()) web()
      return
    }
    if (!live()) return
    const messages = this.host.locale().messages
    const answer = await this.host.ask({
      title: messages.messagesTitle,
      message: messages.messagesConsentMessage,
      detail: formatDesktopMessage(messages.messagesConsentDetail, {
        account: this.host.account(subject),
        matrixId: messagesMatrixUserId(deployment, subject),
        site: new URL(deployment.chatUrl).host,
      }),
      buttons: [messages.messagesConsentAllow, messages.messagesCancel],
      cancelId: 1,
    })
    if (!live()) return
    // Nobody decided (a mandatory update, no window): no answer is sent for the person, and the chat asks again later.
    if (answer === undefined) { signIn(); return }
    const approve = answer === 0
    const result = await this.host.resolve({ subject, handle, approve })
    if (!live()) return
    // A refusal returns to Element's sign-in page instead of Synapse's error page, whatever the plugin answered.
    if (!approve) { signIn(); return }
    const callback = result.status === 'redirect' ? messagesConsentCallback(deployment, result.url, true) : undefined
    if (callback !== undefined) { load(callback); return }
    if (result.status === 'unavailable') { web(); return }
    const choice = await this.host.ask({
      title: messages.messagesTitle,
      message: messages.messagesConsentFailed,
      detail: messages[FAILURE_DETAIL[result.status]],
      buttons: [messages.messagesUseWebAuthorization, messages.messagesCancel],
      cancelId: 1,
    })
    if (!live()) return
    if (choice === 0) web()
    else signIn()
  }
}
