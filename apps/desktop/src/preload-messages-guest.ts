/**
 * VibeDev Messages: preload of the chat guest's main frame, registered on each Messages partition. It tells the shell
 * when the page creates a notification and when the person clicks one, the document or a link in it, and nothing else;
 * the main process accepts these only from the Element document of a current guest. It exposes nothing to the page.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { MESSAGES_NOTIFICATION_CLICKED_CHANNEL, MESSAGES_NOTIFICATION_SHOWN_CHANNEL, wrapChatNotifications } from './messages-attention.ts'
import { MESSAGES_DOCUMENT_CLICKED_CHANNEL, MESSAGES_LINK_CLICKED_CHANNEL, watchChatClicks } from './messages-guest-protocol.ts'

contextBridge.executeInMainWorld({
  func: wrapChatNotifications,
  args: [
    () => { ipcRenderer.send(MESSAGES_NOTIFICATION_CLICKED_CHANNEL) },
    () => { ipcRenderer.send(MESSAGES_NOTIFICATION_SHOWN_CHANNEL) },
  ],
})
watchChatClicks(window, {
  clicked: () => { ipcRenderer.send(MESSAGES_DOCUMENT_CLICKED_CHANNEL) },
  link: (href) => { ipcRenderer.send(MESSAGES_LINK_CLICKED_CHANNEL, href) },
})
