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

/**
 * Script asking the deployment's support endpoint for the account's support room.
 * @param deployment - Validated deployment with a `supportPath`.
 * @param supportPath - The deployment's support endpoint path.
 * @returns Script source for `executeJavaScript`; it resolves to `{ status, roomId? }`.
 */
export function messagesSupportScript(deployment: MessagesDeployment, supportPath: string): string {
  return `(async () => {
  if (location.origin !== ${JSON.stringify(new URL(deployment.chatUrl).origin)}) return { status: 'sign-in' }
  const client = window.mxMatrixClientPeg?.get?.()
  if (client?.getHomeserverUrl?.()?.replace(/\\/$/, '') !== ${JSON.stringify(deployment.homeserverUrl)}) return { status: 'sign-in' }
  const token = client.getAccessToken?.()
  if (!token) return { status: 'sign-in' }
  try {
    const reply = await fetch(${JSON.stringify(supportPath)}, {
      method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(14000),
    })
    if (reply.status === 200) return { status: 'ready', roomId: (await reply.json()).room_id }
    if (reply.status === 202) return { status: 'pending' }
    if (reply.status === 401) return { status: 'sign-in' }
    if (reply.status === 403) return { status: 'unavailable' }
  } catch (_error) {
    // A network failure, timeout, or malformed reply reads as failed below.
  }
  return { status: 'failed' }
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
