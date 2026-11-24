/** Isolated bridge of the Messages screen-share picker: read the shell's view, answer with an offered id or cancel. */
import { contextBridge, ipcRenderer } from 'electron'
import { SHARE_PICKER_IPC, SHARE_PICKER_PAGE, type SharePickerApi, type SharePickerView } from './messages-share-picker-api.ts'

const api: SharePickerApi = {
  view: () => ipcRenderer.invoke(SHARE_PICKER_IPC.view) as Promise<SharePickerView | null>,
  choose: id => ipcRenderer.invoke(SHARE_PICKER_IPC.choose, id) as Promise<void>,
}
if (location.href === SHARE_PICKER_PAGE) contextBridge.exposeInMainWorld('dshSharePicker', api)
