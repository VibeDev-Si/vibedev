/** VibeDev: DevTools of the page in front, toggled from the menu item, F12 and Ctrl+Shift+I. */
import { EventEmitter } from 'node:events'
import type { Input, WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { attachDevToolsShortcut, DevToolsTarget, isDevToolsShortcut, toggleDevTools } from '../src/devtools-shortcut.ts'

function page(opened = false) {
  const state = { opened, destroyed: false }
  const fake = Object.assign(new EventEmitter(), {
    isDestroyed: () => state.destroyed,
    isDevToolsOpened: vi.fn(() => state.opened),
    openDevTools: vi.fn(() => { state.opened = true }),
    closeDevTools: vi.fn(() => { state.opened = false }),
  })
  const off = vi.spyOn(fake, 'off')
  return { fake: fake as unknown as WebContents, state, spies: Object.assign(fake, { off }) }
}

const input = (overrides: Partial<Input>): Input => ({ type: 'keyDown', key: '', code: '', control: false, shift: false,
  alt: false, meta: false, isAutoRepeat: false, ...overrides }) as Input

function press(contents: WebContents, overrides: Partial<Input>, defaultPrevented = false) {
  const event = { defaultPrevented, preventDefault: vi.fn(() => { event.defaultPrevented = true }) }
  contents.emit('before-input-event', event, input(overrides))
  return event.preventDefault
}

describe('isDevToolsShortcut', () => {
  it('accepts F12 alone and Ctrl+Shift+I, and nothing else', () => {
    expect(isDevToolsShortcut(input({ key: 'F12', code: 'F12' }))).toBe(true)
    expect(isDevToolsShortcut(input({ key: 'I', code: 'KeyI', control: true, shift: true }))).toBe(true)
    for (const other of [{ key: 'F12', code: 'F12', shift: true }, { key: 'F12', code: 'F12', control: true },
      { key: 'F12', code: 'F12', isAutoRepeat: true }, { type: 'keyUp' as const, key: 'F12', code: 'F12' },
      { key: 'I', code: 'KeyI', control: true }, { key: 'I', code: 'KeyI', control: true, shift: true, alt: true },
      { key: 'I', code: 'KeyI', control: true, shift: true, meta: true }]) expect(isDevToolsShortcut(input(other))).toBe(false)
  })
})

describe('toggleDevTools', () => {
  it('opens detached DevTools, closes open ones, and ignores a destroyed page', () => {
    const closed = page()
    toggleDevTools(closed.fake)
    expect(closed.spies.openDevTools).toHaveBeenCalledExactlyOnceWith({ mode: 'detach' })
    toggleDevTools(closed.fake)
    expect(closed.spies.closeDevTools).toHaveBeenCalledOnce()
    const gone = page()
    gone.state.destroyed = true
    toggleDevTools(gone.fake)
    expect(gone.spies.openDevTools).not.toHaveBeenCalled()
  })
})

describe('DevToolsTarget', () => {
  it('toggles the page its resolver names now, not the one it named at construction', () => {
    const product = page()
    const remote = page()
    let front: WebContents = product.fake
    const target = new DevToolsTarget(() => front)
    target.toggle()
    expect(product.spies.openDevTools).toHaveBeenCalledOnce()
    front = remote.fake
    target.toggle()
    expect(remote.spies.openDevTools).toHaveBeenCalledOnce()
    expect(product.spies.openDevTools).toHaveBeenCalledOnce()
    target.toggle()
    expect(remote.spies.closeDevTools).toHaveBeenCalledOnce()
    expect(product.spies.closeDevTools).not.toHaveBeenCalled()
  })

  it('replaces its resolver with set and does nothing while there is no page', () => {
    const product = page()
    const remote = page()
    const target = new DevToolsTarget(() => product.fake)
    target.set(() => remote.fake)
    target.toggle()
    expect(remote.spies.openDevTools).toHaveBeenCalledOnce()
    expect(product.spies.openDevTools).not.toHaveBeenCalled()
    target.set(() => undefined)
    expect(() => { target.toggle() }).not.toThrow()
    expect(remote.spies.closeDevTools).not.toHaveBeenCalled()
  })
})

describe('attachDevToolsShortcut', () => {
  it('toggles the page itself by default and consumes the key', () => {
    const contents = page()
    attachDevToolsShortcut(contents.fake)
    const prevented = press(contents.fake, { key: 'F12', code: 'F12' })
    expect(prevented).toHaveBeenCalledOnce()
    expect(contents.spies.openDevTools).toHaveBeenCalledExactlyOnceWith({ mode: 'detach' })
    expect(press(contents.fake, { key: 'I', code: 'KeyI', control: true, shift: true })).toHaveBeenCalledOnce()
    expect(contents.spies.closeDevTools).toHaveBeenCalledOnce()
  })

  it('calls the given toggle instead, so a guest reaches the page in front and never opens its own DevTools', () => {
    const guest = page()
    const front = page()
    const target = new DevToolsTarget(() => front.fake)
    attachDevToolsShortcut(guest.fake, () => { target.toggle() })
    expect(press(guest.fake, { key: 'F12', code: 'F12' })).toHaveBeenCalledOnce()
    expect(press(guest.fake, { key: 'I', code: 'KeyI', control: true, shift: true })).toHaveBeenCalledOnce()
    expect(front.spies.openDevTools).toHaveBeenCalledOnce()
    expect(front.spies.closeDevTools).toHaveBeenCalledOnce()
    expect(guest.spies.openDevTools).not.toHaveBeenCalled()
    expect(guest.spies.closeDevTools).not.toHaveBeenCalled()
  })

  it('leaves consumed keys and other keys alone', () => {
    const contents = page()
    const toggle = vi.fn()
    attachDevToolsShortcut(contents.fake, toggle)
    expect(press(contents.fake, { key: 'F12', code: 'F12' }, true)).not.toHaveBeenCalled()
    expect(press(contents.fake, { key: 'F12', code: 'F12', shift: true })).not.toHaveBeenCalled()
    expect(press(contents.fake, { key: 'a', code: 'KeyA' })).not.toHaveBeenCalled()
    expect(toggle).not.toHaveBeenCalled()
  })

  it('stops listening once disposed, also after the page is destroyed', () => {
    const contents = page()
    const toggle = vi.fn()
    const dispose = attachDevToolsShortcut(contents.fake, toggle)
    dispose()
    expect(press(contents.fake, { key: 'F12', code: 'F12' })).not.toHaveBeenCalled()
    expect(toggle).not.toHaveBeenCalled()
    contents.state.destroyed = true
    contents.spies.off.mockClear()
    expect(() => { dispose() }).not.toThrow()
    expect(contents.spies.off).not.toHaveBeenCalled()
  })
})
