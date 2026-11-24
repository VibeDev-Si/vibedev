/** The Messages screen-share picker window, against a fake Electron: answers, cancellation, timeout and cleanup. */
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { SHARE_PICKER_IPC, SHARE_PICKER_PAGE, type SharePickerView } from '../src/messages-share-picker-api.ts'
import { DesktopSharePicker, SHARE_PICKER_TIMEOUT_MS, sharePickerView, type SharePickerRequest } from '../src/messages-share-picker.ts'
import type { MessagesShareSource } from '../src/messages-sources.ts'

const fixture = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const windows: FakeWindow[] = []
  const load = { failure: false }
  class FakeWindow extends EventEmitter {
    destroyed = false
    readonly show = vi.fn()
    readonly focus = vi.fn()
    readonly setMenu = vi.fn()
    readonly webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: 'dsh-app://shell/share-picker.html' },
      setWindowOpenHandler: vi.fn<(handler: () => { action: 'deny' }) => void>(),
      loadURL: vi.fn(async (_url: string) => { if (load.failure) throw new Error('load failed') }),
    })
    constructor(readonly options: Record<string, unknown>) { super(); windows.push(this) }
    isDestroyed() { return this.destroyed }
    destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('closed') }
  }
  class FakeParent extends EventEmitter {
    isDestroyed() { return false }
  }
  return { handlers, windows, load, FakeWindow, FakeParent }
})
vi.mock('electron', () => ({
  BrowserWindow: fixture.FakeWindow,
  nativeTheme: { shouldUseDarkColors: false },
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => unknown) => {
      if (fixture.handlers.has(name)) throw new Error(`second handler for ${name}`)
      fixture.handlers.set(name, fn)
    },
    removeHandler: (name: string) => fixture.handlers.delete(name),
  },
}))

afterEach(() => {
  vi.useRealTimers()
  fixture.windows.length = 0
  fixture.handlers.clear()
  fixture.load.failure = false
})

const sources: MessagesShareSource[] = [
  { id: 'screen:0:0', name: 'Screen 1', kind: 'screen', thumbnail: 'data:image/png;base64,AA==' },
  { id: 'screen:1:0', name: 'Screen 2', kind: 'screen', thumbnail: 'data:image/png;base64,AQ==' },
  { id: 'window:7:0', name: 'Editor', kind: 'window', thumbnail: 'data:image/png;base64,Ag==' },
]

function setup(options: { parent?: InstanceType<typeof fixture.FakeParent> | undefined; timeoutMs?: number } = {}) {
  const parent = 'parent' in options ? options.parent : new fixture.FakeParent()
  const picker = new DesktopSharePicker({ preload: 'preload-share-picker.cjs', locale: () => resolveDesktopLocale('zh-CN'),
    parent: () => parent as BrowserWindow | undefined, ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs } })
  const state = { current: true }
  const request: SharePickerRequest = { site: 'chat.example.org', sources, current: () => state.current }
  const invoke = (channel: string, ...args: unknown[]) => {
    const window = fixture.windows.at(-1)!
    return fixture.handlers.get(channel)!({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ...args)
  }
  return { parent, picker, request, state, invoke }
}

describe('share picker view', () => {
  it('labels screens by number and windows by name, in the shell language', () => {
    const view = sharePickerView(resolveDesktopLocale('zh-CN'), { site: 'chat.example.org', sources })
    expect(view).toMatchObject({ locale: 'zh-CN', title: '选择要共享的窗口', heading: '选择要共享给 chat.example.org 的屏幕或窗口',
      screensLabel: '屏幕', windowsLabel: '窗口', shareLabel: '共享', cancelLabel: '取消' })
    expect(view.items.map(item => item.label)).toEqual(['整个屏幕 1', '整个屏幕 2', 'Editor'])
    expect(sharePickerView(resolveDesktopLocale('en'), { site: 'x', sources: [sources[0]!] }).items[0]!.label).toBe('Entire screen')
  })
})

describe('share picker window', () => {
  it('opens a modal, menu-less, sandboxed window on the shell page and returns the chosen id', async () => {
    const f = setup()
    const pending = f.picker.pick(f.request)
    const window = fixture.windows[0]!
    expect(window.options).toMatchObject({ parent: f.parent, modal: true, show: false, center: true, resizable: true,
      title: '选择要共享的窗口', webPreferences: { preload: 'preload-share-picker.cjs', sandbox: true, contextIsolation: true,
        nodeIntegration: false } })
    expect(window.setMenu).toHaveBeenCalledWith(null)
    expect(window.webContents.loadURL).toHaveBeenCalledWith(SHARE_PICKER_PAGE)
    await vi.waitFor(() => { expect(window.show).toHaveBeenCalledOnce() })
    const view = f.invoke(SHARE_PICKER_IPC.view) as SharePickerView
    expect(view.items.map(item => item.id)).toEqual(['screen:0:0', 'screen:1:0', 'window:7:0'])
    expect(view.items[2]!.thumbnail).toBe('data:image/png;base64,Ag==')
    f.invoke(SHARE_PICKER_IPC.choose, 'window:7:0')
    await expect(pending).resolves.toBe('window:7:0')
    // Closed, with its handlers and listeners gone.
    expect(window.destroyed).toBe(true)
    expect(fixture.handlers.size).toBe(0)
    expect(f.parent!.listenerCount('closed')).toBe(0)
    expect(f.picker.isOpen).toBe(false)
  })

  it('accepts answers only from its own page and only for offered ids', async () => {
    const f = setup()
    const pending = f.picker.pick(f.request)
    const window = fixture.windows[0]!
    const choose = fixture.handlers.get(SHARE_PICKER_IPC.choose)!
    expect(() => choose({ sender: {}, senderFrame: window.webContents.mainFrame }, 'screen:0:0')).toThrow(/unowned/)
    expect(() => choose({ sender: window.webContents, senderFrame: { url: SHARE_PICKER_PAGE } }, 'screen:0:0')).toThrow(/unowned/)
    for (const answer of ['window:99:0', 3, undefined, { id: 'screen:0:0' }]) {
      expect(() => f.invoke(SHARE_PICKER_IPC.choose, answer)).toThrow(/invalid/)
    }
    expect(f.picker.isOpen).toBe(true)
    f.invoke(SHARE_PICKER_IPC.choose, null)
    await expect(pending).resolves.toBeUndefined()
  })

  it('returns nothing when cancelled, when the window or its owner closes, or when the document fails', async () => {
    const cancelled = setup()
    const first = cancelled.picker.pick(cancelled.request)
    cancelled.invoke(SHARE_PICKER_IPC.choose, null)
    await expect(first).resolves.toBeUndefined()

    const closed = setup()
    const second = closed.picker.pick(closed.request)
    fixture.windows.at(-1)!.destroy()
    await expect(second).resolves.toBeUndefined()
    expect(fixture.handlers.size).toBe(0)

    const orphaned = setup()
    const third = orphaned.picker.pick(orphaned.request)
    orphaned.parent!.emit('closed')
    await expect(third).resolves.toBeUndefined()
    expect(fixture.windows.at(-1)!.destroyed).toBe(true)

    for (const event of ['render-process-gone', 'preload-error'] as const) {
      const failed = setup()
      const answer = failed.picker.pick(failed.request)
      fixture.windows.at(-1)!.webContents.emit(event)
      await expect(answer).resolves.toBeUndefined()
    }
    fixture.load.failure = true
    const unloaded = setup()
    await expect(unloaded.picker.pick(unloaded.request)).resolves.toBeUndefined()
    expect(fixture.windows.at(-1)!.show).not.toHaveBeenCalled()
    expect(fixture.handlers.size).toBe(0)
  })

  it('closes after the timeout, sharing nothing', async () => {
    vi.useFakeTimers()
    const f = setup()
    const pending = f.picker.pick(f.request)
    await vi.advanceTimersByTimeAsync(SHARE_PICKER_TIMEOUT_MS - 1)
    expect(f.picker.isOpen).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBeUndefined()
    expect(fixture.windows[0]!.destroyed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('opens no window for a guest that is no longer current, and closes once the guest leaves', async () => {
    const gone = setup()
    gone.state.current = false
    await expect(gone.picker.pick(gone.request)).resolves.toBeUndefined()
    expect(fixture.windows).toHaveLength(0)

    vi.useFakeTimers()
    const leaving = setup()
    const pending = leaving.picker.pick(leaving.request)
    leaving.state.current = false
    await vi.advanceTimersByTimeAsync(500)
    await expect(pending).resolves.toBeUndefined()
    expect(fixture.windows[0]!.destroyed).toBe(true)

    // An answer that arrives after the guest left counts for nothing.
    const late = setup()
    const answer = late.picker.pick(late.request)
    late.state.current = false
    late.invoke(SHARE_PICKER_IPC.choose, 'screen:0:0')
    await expect(answer).resolves.toBeUndefined()
  })

  it('shows one picker at a time and none without sources or an owner window', async () => {
    const f = setup()
    const first = f.picker.pick(f.request)
    await expect(f.picker.pick(f.request)).resolves.toBeUndefined()
    expect(fixture.windows).toHaveLength(1)
    f.picker.cancel()
    await expect(first).resolves.toBeUndefined()
    await expect(f.picker.pick({ ...f.request, sources: [] })).resolves.toBeUndefined()
    const orphan = setup({ parent: undefined })
    await expect(orphan.picker.pick(orphan.request)).resolves.toBeUndefined()
    expect(fixture.windows).toHaveLength(1)
  })

  it('keeps its document on the shell page and opens no other window', () => {
    const f = setup()
    void f.picker.pick(f.request)
    const contents = fixture.windows[0]!.webContents
    const navigation = { preventDefault: vi.fn() }
    contents.emit('will-navigate', navigation, 'https://example.org/')
    expect(navigation.preventDefault).toHaveBeenCalledOnce()
    const own = { preventDefault: vi.fn() }
    contents.emit('will-navigate', own, SHARE_PICKER_PAGE)
    expect(own.preventDefault).not.toHaveBeenCalled()
    expect(contents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    f.picker.cancel()
  })
})
