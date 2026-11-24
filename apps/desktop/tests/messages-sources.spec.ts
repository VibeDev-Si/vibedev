/** Which screens and windows the Messages screen-share picker offers. */
import { describe, expect, it, vi } from 'vitest'
import {
  OWN_UNCAPTURABLE_WINDOW_TITLES,
  SHARE_PICKER_SCREENS,
  SHARE_PICKER_WINDOWS,
  SYSTEM_WINDOW_TITLES,
  selectShareSources,
  type ShareSourceCandidate,
} from '../src/messages-sources.ts'

/** A desktopCapturer source whose thumbnail is the given data, or empty. */
function source(id: string, name: string, empty = false) {
  const toDataURL = vi.fn(() => `data:image/png;base64,${Buffer.from(id).toString('base64')}`)
  return { id, name, thumbnail: { isEmpty: () => empty, toDataURL } } satisfies ShareSourceCandidate
}
const ids = (sources: readonly { readonly id: string }[]) => sources.map(entry => entry.id)

describe('share sources', () => {
  it('keeps screens and application windows with their thumbnails, screens first', () => {
    expect(selectShareSources([source('window:7:0', ' Editor\n— notes '), source('screen:0:0', 'Entire screen')])).toEqual([
      { id: 'screen:0:0', name: 'Entire screen', kind: 'screen', thumbnail: `data:image/png;base64,${Buffer.from('screen:0:0').toString('base64')}` },
      { id: 'window:7:0', name: 'Editor — notes', kind: 'window', thumbnail: `data:image/png;base64,${Buffer.from('window:7:0').toString('base64')}` },
    ])
  })

  it('drops windows without a name, VibeDev Island and its pop-ups, and windows titled like a window class', () => {
    const kept = selectShareSources([
      source('window:1:0', ''), source('window:2:0', '  \t'), source('window:3:0', 'VibeDev Island'),
      source('window:4:0', 'VibeDev \u5c9b\u5c7f \u00b7 \u7ffb\u8bd1'), source('window:5:0', 'StatusBarWnd'),
      source('window:6:0', 'MSCTFIME UI'), source('window:7:0', 'Default IME'), source('window:8:0', 'Program Manager'),
      source('window:9:0', 'Shell_TrayWnd'), source('window:10:0', 'Notes'), source('window:11:0', 'VibeDev Island notes'),
    ])
    expect(ids(kept)).toEqual(['window:10:0', 'window:11:0'])
    for (const title of ['VibeDev Island']) expect(OWN_UNCAPTURABLE_WINDOW_TITLES.has(title)).toBe(true)
    for (const title of ['StatusBarWnd', 'MSCTFIME UI', 'Default IME', 'Program Manager', 'Shell_TrayWnd']) {
      expect(SYSTEM_WINDOW_TITLES.has(title)).toBe(true)
    }
  })

  it('keeps a screen whose name is empty, since the picker labels screens itself', () => {
    expect(ids(selectShareSources([source('screen:0:0', '')]))).toEqual(['screen:0:0'])
  })

  it('offers a window titled VibeDev only when it is one of this application\'s windows', () => {
    const sources = [source('window:1:0', 'VibeDev'), source('window:2:0', 'VibeDev')]
    expect(ids(selectShareSources(sources))).toEqual([])
    expect(ids(selectShareSources(sources, new Set(['window:2:0'])))).toEqual(['window:2:0'])
    // VibeDev Island stays out even under an id the application would claim.
    expect(ids(selectShareSources([source('window:3:0', 'VibeDev Island')], new Set(['window:3:0'])))).toEqual([])
  })

  it('drops sources with an empty thumbnail without encoding them', () => {
    const empty = source('window:1:0', 'Minimized', true)
    const screen = source('screen:0:0', 'Entire screen', true)
    expect(selectShareSources([screen, empty, source('window:2:0', 'Notes')]).map(entry => entry.id)).toEqual(['window:2:0'])
    expect(empty.thumbnail.toDataURL).not.toHaveBeenCalled()
  })

  it('drops repeated ids and limits screens and windows, encoding only what it keeps', () => {
    const screens = Array.from({ length: SHARE_PICKER_SCREENS + 2 }, (_value, index) => source(`screen:${String(index)}:0`, `Screen ${String(index)}`))
    const windows = Array.from({ length: SHARE_PICKER_WINDOWS + 5 }, (_value, index) => source(`window:${String(index)}:0`, `Window ${String(index)}`))
    const kept = selectShareSources([windows[0]!, windows[0]!, ...windows.slice(1), ...screens])
    expect(kept.filter(entry => entry.kind === 'screen')).toHaveLength(SHARE_PICKER_SCREENS)
    expect(kept.filter(entry => entry.kind === 'window')).toHaveLength(SHARE_PICKER_WINDOWS)
    expect(kept.slice(0, SHARE_PICKER_SCREENS).every(entry => entry.kind === 'screen')).toBe(true)
    expect(new Set(ids(kept)).size).toBe(kept.length)
    expect(windows[0]!.thumbnail.toDataURL).toHaveBeenCalledOnce()
    expect(windows.at(-1)!.thumbnail.toDataURL).not.toHaveBeenCalled()
    expect(screens.at(-1)!.thumbnail.toDataURL).not.toHaveBeenCalled()
  })

  it('counts the limit after filtering, so dropped windows leave room for others', () => {
    const hidden = Array.from({ length: SHARE_PICKER_WINDOWS }, (_value, index) => source(`window:h${String(index)}:0`, 'Default IME'))
    expect(ids(selectShareSources([...hidden, source('window:1:0', 'Notes')]))).toEqual(['window:1:0'])
  })
})
