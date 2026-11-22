/**
 * VibeDev Messages: preload of the chat guest's main frame, registered on each Messages partition. It tells the shell
 * when the person clicks a notification of the page or a link in it, and nothing else; the main process accepts both only
 * from the Element document of a current guest. It exposes nothing to the page.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { MESSAGES_NOTIFICATION_CLICKED_CHANNEL, MESSAGES_NOTIFICATION_SHOWN_CHANNEL, wrapChatNotifications } from './messages-attention.ts'
import { MESSAGES_LINK_CLICKED_CHANNEL, watchChatLinkClicks } from './messages-guest-protocol.ts'

contextBridge.executeInMainWorld({
  func: wrapChatNotifications,
  args: [
    () => { ipcRenderer.send(MESSAGES_NOTIFICATION_CLICKED_CHANNEL) },
    () => { ipcRenderer.send(MESSAGES_NOTIFICATION_SHOWN_CHANNEL) },
  ],
})
watchChatLinkClicks(window, (href) => { ipcRenderer.send(MESSAGES_LINK_CLICKED_CHANNEL, href) })
