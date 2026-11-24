/**
 * VibeDev Messages: which screens and windows the screen-share picker offers (messages-share-picker.ts). A pure function
 * of what `desktopCapturer.getSources()` reports, so the rules are tested without Electron.
 */

/** Screens the picker offers at most. */
export const SHARE_PICKER_SCREENS = 6
/** Windows the picker offers at most. */
export const SHARE_PICKER_WINDOWS = 60
/**
 * The box desktopCapturer scales each thumbnail into, keeping its aspect ratio: a 16:9 screen comes out 480×270 and a
 * tall window at most 300 high. Twice the picker's tile (about 176 px wide), so it stays sharp at 200% scaling.
 */
export const SHARE_THUMBNAIL_SIZE = { width: 480, height: 300 } as const

/**
 * Windows of VibeDev's own native companions that are never offered. The VibeDev Island (dsh-island, its Windows body
 * `daozai/`, Rust egui/eframe) draws transparent, undecorated, always-on-top layered pop-ups (`WS_POPUP` with
 * `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`, `with_transparent(true)`); choosing the island in the picker crashed the whole
 * application inside Chromium's desktop capture, without a Crashpad dump. These are its titles: `VibeDev Island` is
 * `vibedev_link::WINDOW_TITLE`, the bar's own window, and `VibeDev 岛屿 · 翻译` is its transparent translation pop-up
 * (`vibedev_work/tools.rs`). The island's decorated settings window is an ordinary window and stays.
 */
export const OWN_UNCAPTURABLE_WINDOW_TITLES: ReadonlySet<string> = new Set(['VibeDev Island', 'VibeDev 岛屿 · 翻译'])

/**
 * Titles that an island pop-up shares with this application's own windows: the island's transparent session panel is
 * titled `VibeDev` (`vibedev_work.rs`), like the main window. A window with such a title is offered only when it is one
 * of this process's Electron windows (`BrowserWindow.getMediaSourceId()`), so people can still share VibeDev itself.
 */
export const OWN_SHARED_WINDOW_TITLES: ReadonlySet<string> = new Set(['VibeDev'])

/**
 * Windows titled like a window class rather than an application: helper windows of the shell, the input method and the
 * text services framework that Windows reports as top-level windows. `StatusBarWnd`, `MSCTFIME UI` and `Default IME` are
 * typical: an IME's status bar and its per-thread helpers, invisible or a few pixels large, that share nothing useful.
 */
export const SYSTEM_WINDOW_TITLES: ReadonlySet<string> = new Set([
  'StatusBarWnd', 'MSCTFIME UI', 'Default IME', 'Program Manager', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Progman',
  'WorkerW', 'CiceroUIWndFrame', 'TF_FloatingLangBar_WndTitle', 'Windows Input Experience', 'Microsoft Text Input Application',
])

/** What the picker needs of one `Electron.DesktopCapturerSource`. */
export interface ShareSourceCandidate {
  readonly id: string
  readonly name: string
  readonly thumbnail: { isEmpty(): boolean; toDataURL(): string }
}

/** One screen or window the picker offers. */
export interface MessagesShareSource {
  /** desktopCapturer id: `screen:…` or `window:…`. */
  readonly id: string
  /** Name as the system reports it, on one line; screens are labelled by the picker itself. */
  readonly name: string
  readonly kind: 'screen' | 'window'
  /** PNG data URL of the source's thumbnail, made by the main process; the picker loads nothing else. */
  readonly thumbnail: string
}

/** @param name - a source's name. @returns it on one line, without control characters or surrounding space. */
export function shareSourceName(name: string): string {
  return name.replaceAll(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
}

/**
 * Choose what the picker offers, screens first and in the order reported:
 * - a window without a name (screens are labelled by number and keep theirs);
 * - a window of VibeDev's native companions (OWN_UNCAPTURABLE_WINDOW_TITLES), or one titled like this application's
 *   windows that is none of them (OWN_SHARED_WINDOW_TITLES);
 * - a window titled like a window class (SYSTEM_WINDOW_TITLES);
 * - a source with an empty thumbnail: Chromium could not capture a frame of it, so it is treated as not capturable. This
 *   is a best-effort proxy that keeps away sources that already fail, not a guarantee that a listed source captures —
 *   VibeDev's own uncapturable windows are excluded by name above for that reason;
 * - a repeated id, and screens beyond SHARE_PICKER_SCREENS and windows beyond SHARE_PICKER_WINDOWS.
 * Names are matched exactly, after shareSourceName().
 * @param sources - what desktopCapturer reported.
 * @param ownWindows - media source ids of this process's Electron windows.
 * @returns the sources to offer, with their thumbnails as data URLs.
 */
export function selectShareSources(sources: readonly ShareSourceCandidate[],
  ownWindows: ReadonlySet<string> = new Set()): MessagesShareSource[] {
  const seen = new Set<string>()
  const screens: MessagesShareSource[] = []
  const windows: MessagesShareSource[] = []
  for (const source of sources) {
    if (seen.has(source.id)) continue
    seen.add(source.id)
    const kind = source.id.startsWith('screen:') ? 'screen' : 'window'
    const list = kind === 'screen' ? screens : windows
    if (list.length >= (kind === 'screen' ? SHARE_PICKER_SCREENS : SHARE_PICKER_WINDOWS)) continue
    const name = shareSourceName(source.name)
    if (kind === 'window' && (name === '' || OWN_UNCAPTURABLE_WINDOW_TITLES.has(name) || SYSTEM_WINDOW_TITLES.has(name)
      || (OWN_SHARED_WINDOW_TITLES.has(name) && !ownWindows.has(source.id)))) continue
    if (source.thumbnail.isEmpty()) continue
    list.push({ id: source.id, name, kind, thumbnail: source.thumbnail.toDataURL() })
  }
  return [...screens, ...windows]
}
