/** The contract between the Messages screen-share picker (messages-share-picker.ts) and its isolated document. */

/** Channels available only to the picker document. */
export const SHARE_PICKER_IPC = { view: 'dsh-share-picker:view', choose: 'dsh-share-picker:choose' } as const

/** The picker document; main.ts's `dsh-app://shell/` route serves it and its assets from `renderer/`. */
export const SHARE_PICKER_PAGE = 'dsh-app://shell/share-picker.html'

/** One tile of the picker. */
export interface SharePickerItem {
  readonly id: string
  readonly kind: 'screen' | 'window'
  /** Text shown under the thumbnail: the window's name, or the shell's own label for a screen. */
  readonly label: string
  /** PNG data URL made by the main process. */
  readonly thumbnail: string
}

/** Everything the picker document shows; made by the main process, never by a guest. */
export interface SharePickerView {
  readonly locale: string
  readonly title: string
  readonly heading: string
  readonly screensLabel: string
  readonly windowsLabel: string
  readonly shareLabel: string
  readonly cancelLabel: string
  readonly items: readonly SharePickerItem[]
}

/** What the picker document may do: read its view, and answer with an offered id, or null to cancel. */
export interface SharePickerApi {
  view(): Promise<SharePickerView | null>
  choose(id: string | null): Promise<void>
}
