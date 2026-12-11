/** VibeDev: native Messages bridge of the primary application document; the main process validates every call. */
import { ipcRenderer } from 'electron'
import type { DesktopBrowserLeaseId } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import {
  DESKTOP_IPC,
  type DesktopMessagesAccountState,
  type DesktopMessagesBridge,
  type DesktopMessagesConfig,
  type DesktopMessagesOpenRequest,
  type DesktopMessagesReservation,
  type DesktopMessagesSupportResult,
} from './ipc.ts'

/**
 * Invoke one Messages channel. Electron prefixes a handler's error with `Error invoking remote method '<channel>': `
 * and the error's name; the bridge rejects with the shell's own message, which is localized where people see it.
 */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return await ipcRenderer.invoke(channel, ...args) as T
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const prefix = `Error invoking remote method '${channel}': `
    throw /* plain-error: The bridge rejects with the shell's own message; Electron's invoke carries no name or code. */ new Error(message.startsWith(prefix) ? message.slice(prefix.length).replace(/^Error: /u, '') : message)
  }
}

/**
 * Create the bridge exposed as `dshDesktop.messages`.
 * @returns Operations forwarded over the private Messages IPC channels.
 */
export function createDesktopMessagesBridge(): DesktopMessagesBridge {
  return {
    version: 2,
    getConfig: () => invoke<DesktopMessagesConfig>(DESKTOP_IPC.messagesConfig),
    getAccountState: () => invoke<DesktopMessagesAccountState>(DESKTOP_IPC.messagesAccountState),
    acquire: () => invoke<DesktopMessagesReservation>(DESKTOP_IPC.messagesAcquire),
    release: lease => invoke<void>(DESKTOP_IPC.messagesRelease, lease),
    contactSupport: lease => invoke<DesktopMessagesSupportResult>(DESKTOP_IPC.messagesContactSupport, lease),
    clearData: () => invoke<{ readonly cleared: boolean }>(DESKTOP_IPC.messagesClearData),
    onAccountChanged(listener) {
      const changed = (): void => { listener() }
      ipcRenderer.on(DESKTOP_IPC.messagesAccountChanged, changed)
      return () => { ipcRenderer.off(DESKTOP_IPC.messagesAccountChanged, changed) }
    },
    onIdentityMismatch(listener) {
      const mismatch = (_event: Electron.IpcRendererEvent, lease: unknown): void => {
        if (typeof lease === 'string') listener(lease as DesktopBrowserLeaseId)
      }
      ipcRenderer.on(DESKTOP_IPC.messagesIdentityMismatch, mismatch)
      return () => { ipcRenderer.off(DESKTOP_IPC.messagesIdentityMismatch, mismatch) }
    },
    onOpenRequest(listener) {
      const open = (_event: Electron.IpcRendererEvent, request: unknown): void => {
        if (typeof request === 'object' && request !== null && 'reason' in request && request.reason === 'notification') {
          const known: DesktopMessagesOpenRequest = { reason: 'notification' }
          listener(known)
        }
      }
      ipcRenderer.on(DESKTOP_IPC.messagesOpenRequested, open)
      return () => { ipcRenderer.off(DESKTOP_IPC.messagesOpenRequested, open) }
    },
  }
}
