/** Element's unread count, the Messages user agent token, and the chat document's notification wrapper. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import {
  MESSAGES_NOTIFICATION_CLICKED_CHANNEL,
  MESSAGES_USER_AGENT_TOKEN,
  messagesUnreadCount,
  messagesUserAgent,
  wrapChatNotifications,
} from '../src/messages-attention.ts'

afterEach(() => { vi.unstubAllGlobals() })

describe('unread count', () => {
  it.each([
    ['VibeDev 聊天', 0],
    ['VibeDev 聊天 [3]', 3],
    ['VibeDev 聊天 [3] | 产品讨论', 3],
    ['VibeDev 聊天 * | 产品讨论', 0],
    ['VibeDev 聊天 [离线] [12] | 产品讨论', 12],
    ['VibeDev 聊天 [离线] | 产品讨论', 0],
    ['VibeDev 聊天  | 群 [5]', 0],
    ['VibeDev 聊天 [2] | 群 [5]', 2],
  ])('reads %j as %i', (title, count) => {
    expect(messagesUnreadCount(title)).toBe(count)
  })
})

describe('user agent', () => {
  it('appends the token once', () => {
    const base = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) app-desktop/0.2.3 Chrome/140.0 Electron/44.7.0 Safari/537.36'
    const marked = messagesUserAgent(base)
    expect(marked).toBe(`${base} ${MESSAGES_USER_AGENT_TOKEN}`)
    expect(MESSAGES_USER_AGENT_TOKEN).toBe('VibeDevMessages/1')
    expect(messagesUserAgent(marked)).toBe(marked)
  })
})

describe('notification wrapper', () => {
  it('sends on the channel the main process listens to', () => {
    expect(MESSAGES_NOTIFICATION_CLICKED_CHANNEL).toBe(DESKTOP_IPC.messagesNotificationClicked)
  })

  class FakeNotification extends EventTarget {
    static permission = 'granted'
    static requestPermission = vi.fn(async () => 'granted')
    onclick: ((event: Event) => void) | null = null
    constructor(readonly title: string, readonly options?: NotificationOptions) {
      super()
      this.addEventListener('click', (event) => { this.onclick?.(event) })
    }
  }

  it('tells the shell about a click and keeps the page\'s handler and the static members', () => {
    vi.stubGlobal('Notification', FakeNotification)
    const clicked = vi.fn()
    wrapChatNotifications(clicked)
    const Wrapped = globalThis.Notification as unknown as typeof FakeNotification
    expect(Wrapped).not.toBe(FakeNotification)
    expect(Wrapped.permission).toBe('granted')
    expect(Wrapped.requestPermission).toBe(FakeNotification.requestPermission)
    const page = vi.fn()
    const notification = new Wrapped('Ada', { body: 'hello' })
    notification.onclick = page
    expect(notification).toBeInstanceOf(FakeNotification)
    expect(notification.title).toBe('Ada')
    notification.dispatchEvent(new Event('click'))
    expect(clicked).toHaveBeenCalledOnce()
    expect(page).toHaveBeenCalledOnce()
    notification.dispatchEvent(new Event('close'))
    expect(clicked).toHaveBeenCalledOnce()
  })

  it('leaves a document without notifications alone', () => {
    vi.stubGlobal('Notification', undefined)
    wrapChatNotifications(vi.fn())
    expect(globalThis.Notification).toBeUndefined()
  })

  it('uses nothing but its argument and the page\'s globals, as executeInMainWorld serializes it', () => {
    vi.stubGlobal('Notification', FakeNotification)
    const clicked = vi.fn()
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the shape executeInMainWorld evaluates.
    const evaluate = new Function(`return (${wrapChatNotifications.toString()})`) as () => typeof wrapChatNotifications
    const serialized = evaluate()
    serialized(clicked)
    const Wrapped = globalThis.Notification as unknown as typeof FakeNotification
    new Wrapped('Ada').dispatchEvent(new Event('click'))
    expect(clicked).toHaveBeenCalledOnce()
  })
})
