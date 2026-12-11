/**
 * VibeDev Messages: the screen-share picker, a small shell window that shows each screen and window the main process
 * offers (messages-sources.ts) with its thumbnail. The document only displays what the main process hands it and answers
 * with one of the offered ids; it captures nothing and loads nothing from the network.
 */
import { BrowserWindow, ipcMain, nativeTheme, type IpcMainInvokeEvent } from 'electron'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import { SHARE_PICKER_IPC, SHARE_PICKER_PAGE, type SharePickerView } from './messages-share-picker-api.ts'
import type { MessagesShareSource } from './messages-sources.ts'

/** A picker nobody answers closes after this long, sharing nothing, so a share request never hangs. */
export const SHARE_PICKER_TIMEOUT_MS = 120_000

/** How often an open picker checks that the requesting guest is still current. */
const CURRENT_POLL_MS = 500

/** One request for the picker. */
export interface SharePickerRequest {
  /** Host of the chat site, named in the heading. */
  readonly site: string
  readonly sources: readonly MessagesShareSource[]
  /** Whether the frame that asked may still share; the picker closes, sharing nothing, once it may not. */
  readonly current: () => boolean
}

/**
 * @param locale - shell copy.
 * @param request - the sources and the site.
 * @returns the picker's view: screens labelled by number, windows by their name.
 */
export function sharePickerView(locale: DesktopLocale, request: Pick<SharePickerRequest, 'site' | 'sources'>): SharePickerView {
  const { messages } = locale
  const screens = request.sources.filter(source => source.kind === 'screen')
  let screen = 0
  return {
    locale: locale.id,
    title: messages.messagesShareWindowMessage,
    heading: formatDesktopMessage(messages.messagesShareMessage, { site: request.site }),
    screensLabel: messages.messagesShareScreens,
    windowsLabel: messages.messagesShareWindowList,
    shareLabel: messages.messagesShareConfirm,
    cancelLabel: messages.messagesCancel,
    items: request.sources.map(source => ({
      id: source.id,
      kind: source.kind,
      label: source.kind === 'window' ? source.name : screens.length === 1 ? messages.messagesShareScreen
        : formatDesktopMessage(messages.messagesShareScreenNumbered, { number: String(++screen) }),
      thumbnail: source.thumbnail,
    })),
  }
}

/** Shell services of the picker. */
export interface SharePickerHost {
  /** Bundled isolated preload (preload-share-picker.ts). */
  readonly preload: string
  locale(): DesktopLocale
  /** @returns the window the picker is modal to, when it can show one. */
  parent(): BrowserWindow | undefined
  /** Milliseconds before an unanswered picker closes; SHARE_PICKER_TIMEOUT_MS by default. */
  readonly timeoutMs?: number
}

/**
 * Shows one picker at a time for the whole process; a request while one is open is answered with nothing.
 */
export class DesktopSharePicker {
  private active: { readonly window: BrowserWindow; readonly finish: (id: string | undefined) => void } | undefined

  constructor(private readonly host: SharePickerHost) {}

  /** Whether a picker is open now. */
  get isOpen(): boolean { return this.active !== undefined }

  /**
   * Show the picker, modal to the application window.
   * @param request - what to offer, and the check that the requesting guest is still current.
   * @returns the chosen source's id; undefined for Cancel, Escape, closing the window, the timeout, the guest leaving,
   * another picker being open, no window to show it in, or a document that failed.
   */
  pick(request: SharePickerRequest): Promise<string | undefined> {
    const parent = this.host.parent()
    if (this.active !== undefined || request.sources.length === 0 || parent === undefined || parent.isDestroyed()
      || !request.current()) return Promise.resolve(undefined)
    const view = sharePickerView(this.host.locale(), request)
    const offered = new Set(view.items.map(item => item.id))
    const window = new BrowserWindow({
      parent, modal: true, show: false, center: true, width: 820, height: 600, minWidth: 480, minHeight: 360,
      resizable: true, minimizable: false, maximizable: true, fullscreenable: false, autoHideMenuBar: true,
      title: view.title, backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb',
      webPreferences: { preload: this.host.preload, nodeIntegration: false, contextIsolation: true, sandbox: true,
        webSecurity: true, webviewTag: false, spellcheck: false, devTools: false },
    })
    window.setMenu(null)
    const contents = window.webContents
    return new Promise((resolve) => {
      // Both only call finish(), which runs on a later turn, after every declaration below.
      const timer = setTimeout(() => { finish(undefined) }, this.host.timeoutMs ?? SHARE_PICKER_TIMEOUT_MS)
      const watch = setInterval(() => { if (!request.current()) finish(undefined) }, CURRENT_POLL_MS)
      const finish = (id: string | undefined): void => {
        if (this.active?.window !== window) return
        this.active = undefined
        clearTimeout(timer)
        clearInterval(watch)
        ipcMain.removeHandler(SHARE_PICKER_IPC.view)
        ipcMain.removeHandler(SHARE_PICKER_IPC.choose)
        parent.off('closed', parentClosed)
        if (!window.isDestroyed()) window.destroy()
        // An answer counts only while the guest that asked may still share.
        resolve(id !== undefined && offered.has(id) && request.current() ? id : undefined)
      }
      const parentClosed = (): void => { finish(undefined) }
      const owned = (event: IpcMainInvokeEvent): void => {
        if (this.active?.window !== window || window.isDestroyed() || event.sender !== contents
          || event.senderFrame !== contents.mainFrame || event.senderFrame.url !== SHARE_PICKER_PAGE) {
          throw /* plain-error: Rejects IPC from any renderer but the picker page; Electron's invoke carries only the message. */ new Error('desktop messages: rejected an unowned share picker renderer')
        }
      }
      this.active = { window, finish }
      ipcMain.handle(SHARE_PICKER_IPC.view, (event) => { owned(event); return view })
      ipcMain.handle(SHARE_PICKER_IPC.choose, (event, id: unknown) => {
        owned(event)
        if (id !== null && (typeof id !== 'string' || !offered.has(id))) throw /* plain-error: Rejects an answer the picker did not offer; Electron's invoke carries only the message. */ new Error('desktop messages: invalid share picker answer')
        finish(id ?? undefined)
      })
      parent.once('closed', parentClosed)
      window.once('closed', () => { finish(undefined) })
      contents.once('render-process-gone', () => { finish(undefined) })
      contents.once('preload-error', () => { finish(undefined) })
      contents.on('will-navigate', (event, url) => { if (url !== SHARE_PICKER_PAGE) event.preventDefault() })
      contents.on('will-redirect', (event) => { event.preventDefault() })
      contents.on('will-attach-webview', (event) => { event.preventDefault() })
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      window.on('page-title-updated', (event) => { event.preventDefault() })
      void contents.loadURL(SHARE_PICKER_PAGE).then(() => {
        if (this.active?.window !== window || window.isDestroyed()) return
        window.show()
        window.focus()
      }, () => { finish(undefined) })
    })
  }

  /** Close an open picker, sharing nothing. */
  cancel(): void { this.active?.finish(undefined) }
}
