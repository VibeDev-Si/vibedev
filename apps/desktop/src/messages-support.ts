/**
 * Scripts the shell runs in the Element document of a Messages guest. They use Element's own Matrix client and
 * return only a status, a room id, or whether a sign-out was sent; the access token never leaves the guest.
 */
import type { MessagesDeployment } from './messages-deployment.ts'
import { isMessagesSupportRoom } from './messages-policy.ts'

/** Support room outcome; `ready` carries the room to open. */
export type MessagesSupportOutcome =
  | { readonly status: 'ready'; readonly roomId: string }
  | { readonly status: 'pending' | 'sign-in' | 'unavailable' | 'failed' }

/** How long the support script waits for the support endpoint's answer. */
export const MESSAGES_SUPPORT_REQUEST_MS = 14_000
/** How long it then waits for Element to learn of the support room, before opening it anyway. */
export const MESSAGES_SUPPORT_ROOM_WAIT_MS = 10_000
/**
 * The support script answers at most this long after it starts, whatever its steps take; a join still running then
 * goes on in Element. The main process waits a little longer (`messages.ts`).
 */
export const MESSAGES_SUPPORT_BUDGET_MS = 18_000
/** Pause between two looks at Element's rooms while the script waits for the support room. */
const ROOM_POLL_MS = 200

/**
 * Script asking the deployment's support endpoint for the account's support room. The service invites the account
 * before it answers, but Element learns of the invitation only from its next sync, and a room it does not know yet
 * opens on its "cannot be previewed" page. So once the endpoint names the room, the script waits up to
 * {@link MESSAGES_SUPPORT_ROOM_WAIT_MS} until Element knows it, by looking at Element's own client every
 * {@link ROOM_POLL_MS}, and accepts the invitation with that client: asking for support is asking to enter. When the
 * room does not appear in time or the join fails, it still answers `ready`, and the room opens as before.
 * @param deployment - Validated deployment with a `supportPath`.
 * @param supportPath - The deployment's support endpoint path.
 * @returns Script source for `executeJavaScript`; it resolves to `{ status, roomId? }` within
 * {@link MESSAGES_SUPPORT_BUDGET_MS}.
 */
export function messagesSupportScript(deployment: MessagesDeployment, supportPath: string): string {
  return `(async () => {
  if (location.origin !== ${JSON.stringify(new URL(deployment.chatUrl).origin)}) return { status: 'sign-in' }
  const client = window.mxMatrixClientPeg?.get?.()
  if (client?.getHomeserverUrl?.()?.replace(/\\/$/, '') !== ${JSON.stringify(deployment.homeserverUrl)}) return { status: 'sign-in' }
  const token = client.getAccessToken?.()
  if (!token) return { status: 'sign-in' }
  const end = Date.now() + ${String(MESSAGES_SUPPORT_BUDGET_MS)}
  let roomId
  try {
    const reply = await fetch(${JSON.stringify(supportPath)}, {
      method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(${String(MESSAGES_SUPPORT_REQUEST_MS)}),
    })
    if (reply.status === 202) return { status: 'pending' }
    if (reply.status === 401) return { status: 'sign-in' }
    if (reply.status === 403) return { status: 'unavailable' }
    if (reply.status !== 200) return { status: 'failed' }
    roomId = (await reply.json()).room_id
  } catch (_error) {
    // A network failure, timeout, or malformed reply.
    return { status: 'failed' }
  }
  if (typeof roomId === 'string') {
    const pause = ms => new Promise(resolve => { setTimeout(resolve, ms) })
    const membership = () => {
      try {
        return client.getRoom?.(roomId)?.getMyMembership?.()
      } catch (_error) {
        return undefined
      }
    }
    const waitEnd = Math.min(Date.now() + ${String(MESSAGES_SUPPORT_ROOM_WAIT_MS)}, end)
    while (membership() !== 'invite' && membership() !== 'join' && Date.now() < waitEnd) await pause(${String(ROOM_POLL_MS)})
    if (membership() === 'invite') {
      // A join that fails or outlasts the budget leaves the room to open as before.
      const joining = Promise.resolve().then(() => client.joinRoom(roomId)).catch(() => undefined)
      await Promise.race([joining, pause(Math.max(0, end - Date.now()))])
    }
  }
  return { status: 'ready', roomId }
})()`
}

/**
 * Script that ends Element's Matrix session on the homeserver before its storage is removed.
 * @returns Script source; it resolves to whether a client existed and its logout request finished.
 */
export function messagesLogoutScript(): string {
  return `(async () => {
  const client = window.mxMatrixClientPeg?.get?.()
  if (!client) return false
  await client.logout(true)
  return true
})()`
}

/**
 * Read the support script's answer; anything but a known status or a valid room id is a failure.
 * @param deployment - Validated deployment.
 * @param value - Value the script resolved to.
 * @returns The outcome.
 */
export function messagesSupportOutcome(deployment: MessagesDeployment, value: unknown): MessagesSupportOutcome {
  if (typeof value !== 'object' || value === null || !('status' in value)) return { status: 'failed' }
  if (value.status === 'ready') {
    return 'roomId' in value && isMessagesSupportRoom(deployment, value.roomId) ? { status: 'ready', roomId: value.roomId } : { status: 'failed' }
  }
  return value.status === 'pending' || value.status === 'sign-in' || value.status === 'unavailable'
    ? { status: value.status } : { status: 'failed' }
}
