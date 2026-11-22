/**
 * VibeDev Messages: preload of the chat guest's main frame, registered on each Messages partition. It sends one message
 * to the shell when the person clicks a notification of the page, and nothing else; the main process accepts it only
 * from the Element document of a current guest. It exposes nothing to the page.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { MESSAGES_NOTIFICATION_CLICKED_CHANNEL, wrapChatNotifications } from './messages-attention.ts'

contextBridge.executeInMainWorld({
  func: wrapChatNotifications,
  args: [() => { ipcRenderer.send(MESSAGES_NOTIFICATION_CLICKED_CHANNEL) }],
})
