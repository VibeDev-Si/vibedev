/**
 * VibeDev Messages: how the chat reaches the person while VibeDev is in the background. Element's own notification
 * settings decide which messages notify; the shell lets the Element document show system notifications, brings the
 * application back when one is clicked, and turns Element's unread count into a flashing taskbar button (Windows,
 * Linux) or a Dock badge (macOS).
 */

/** IPC channel of the chat guest's preload (preload-messages-guest.ts): the person clicked a notification of the chat. */
export const MESSAGES_NOTIFICATION_CLICKED_CHANNEL = 'dsh-desktop:messages-notification-clicked'
/** IPC channel of the chat guest's preload: the Element document created a notification, which the system shows. */
export const MESSAGES_NOTIFICATION_SHOWN_CHANNEL = 'dsh-desktop:messages-notification-shown'

/**
 * Product token the Messages partitions add to their user agent, so that the chat site can tell this desktop, which
 * allows notifications, from earlier ones, which refuse them (`VibeDevMessages/<version>`). The number changes only
 * when what the desktop offers the chat site changes in a way the site must tell apart.
 */
export const MESSAGES_USER_AGENT_TOKEN = 'VibeDevMessages/1'

/**
 * @param userAgent - the partition's current user agent.
 * @returns the user agent with {@link MESSAGES_USER_AGENT_TOKEN} appended once.
 */
export function messagesUserAgent(userAgent: string): string {
  return /(?:^|\s)VibeDevMessages\/\d+(?:\s|$)/u.test(userAgent) ? userAgent : `${userAgent} ${MESSAGES_USER_AGENT_TOKEN}`
}

/**
 * Element's count of rooms with unread notifications, from its document title: `<brand> [3] | <room>`, `<brand> [3]`,
 * `<brand> [Offline] [3] | <room>`, or `<brand> * | <room>` for unread activity that does not notify. Only the part before
 * the room name is read, so a room named `[5]` changes nothing.
 * @param title - the Element document's title.
 * @returns the count; 0 when the title holds none.
 */
export function messagesUnreadCount(title: string): number {
  const status = title.split(' | ', 1)[0] ?? ''
  const counts = [...status.matchAll(/\[(\d{1,6})\]/gu)]
  const last = counts.at(-1)
  return last === undefined ? 0 : Number(last[1])
}

/**
 * Replace the chat document's `Notification` constructor with a subclass that also tells the shell when the person
 * clicks a notification. Only a trusted click counts, the one the browser dispatches for a shown notification;
 * `dispatchEvent()` never makes one, and the listener is added with `addEventListener` kept before any page script runs.
 * The preload runs it in the page's own world through `contextBridge.executeInMainWorld`, which
 * serializes the function: it uses nothing but its argument and the page's globals. The subclass keeps the static
 * members (`permission`, `requestPermission`) and the page's own `onclick`, which Element uses to focus its window and
 * open the room.
 * @param clicked - tells the shell; a function the context bridge passes from the preload's world.
 * @param shown - tells the shell that a notification was created; the shell hears one click per notification.
 */
export function wrapChatNotifications(clicked: () => void, shown?: () => void): void {
  const original = globalThis.Notification as typeof Notification | undefined
  if (typeof original !== 'function') return
  // Kept unbound on purpose: it is applied to each notification below, before a page script could replace it.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const listen = EventTarget.prototype.addEventListener
  const apply = Reflect.apply
  class ChatNotification extends original {
    constructor(title: string, options?: NotificationOptions) {
      super(title, options)
      apply(listen, this, ['click', (event: Event) => { if (event.isTrusted) clicked() }])
      shown?.()
    }
  }
  Object.defineProperty(globalThis, 'Notification', { value: ChatNotification, writable: true, configurable: true, enumerable: false })
}
