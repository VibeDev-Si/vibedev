// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installCaptionMenu } from '../src/preload-menu.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { en, zh } from '../src/locale.ts'

const invoke = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<void>>())
const on = vi.hoisted(() => vi.fn<(channel: string, listener: () => void) => void>())
const off = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { invoke, on, off } }))
let menu: ReturnType<typeof installCaptionMenu> | undefined

beforeEach(() => {
  const appSeat = document.createElement('div')
  appSeat.dataset.shellOverlay = ''
  document.body.append(appSeat)
  document.documentElement.lang = 'en'
  invoke.mockResolvedValue(undefined)
})

it('keeps caption menus absent until the application frame replaces loading', async () => {
  document.body.replaceChildren()
  menu = installCaptionMenu()
  const loading = document.createElement('div')
  loading.dataset.dshBoot = ''
  document.body.append(loading)
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
  expect(document.querySelector('[data-windows-menu]')).toBeNull()
  const appSeat = document.createElement('div')
  appSeat.dataset.shellOverlay = ''
  loading.replaceWith(appSeat)
  await vi.waitFor(() => { expect(document.querySelector('[data-windows-menu]')).not.toBeNull() })
})

it('does not mount menus after a loading document is disposed', async () => {
  document.body.replaceChildren()
  menu = installCaptionMenu()
  menu.dispose()
  const appSeat = document.createElement('div')
  appSeat.dataset.shellOverlay = ''
  document.body.append(appSeat)
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
  expect(document.querySelector('[data-windows-menu]')).toBeNull()
})
afterEach(() => {
  menu?.dispose()
  menu = undefined
  document.body.replaceChildren()
  document.documentElement.lang = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('localizes the single icon entry and removes the menu on disposal', () => {
  menu = installCaptionMenu()
  const host = document.querySelector('[data-windows-menu]')!
  const bar = host.shadowRoot!.querySelector('[role=menubar]')!
  expect(bar.querySelectorAll('button')).toHaveLength(1)
  expect(bar.outerHTML).toMatchSnapshot('english')
  document.documentElement.lang = 'zh-CN'
  menu.update()
  expect(bar.outerHTML).toMatchSnapshot('chinese')
  menu.dispose()
  menu = undefined
  expect(document.querySelector('[data-windows-menu]')).toBeNull()
})

it('draws the VibeDev mark in a 32 by 28 px button named after the application menu', () => {
  menu = installCaptionMenu()
  const shadow = document.querySelector('[data-windows-menu]')!.shadowRoot!
  const bar = shadow.querySelector('[role=menubar]')!
  const button = shadow.querySelector('button')!
  expect(bar.getAttribute('aria-label')).toBe(en.menuBar)
  expect(button.getAttribute('aria-label')).toBe(en.application)
  expect(button.title).toBe(en.application)
  expect(button.textContent).toBe('')
  const svg = button.querySelector('svg')!
  expect([svg.getAttribute('viewBox'), svg.getAttribute('width'), svg.getAttribute('height')]).toEqual(['0 0 24 24', '16', '16'])
  const path = svg.querySelector('path')!
  expect(path.getAttribute('d')).toBe('M4 5l8 14 8-14')
  expect([path.getAttribute('stroke'), path.getAttribute('stroke-width'), path.getAttribute('stroke-linecap'),
    path.getAttribute('stroke-linejoin'), path.getAttribute('fill')]).toEqual(['currentColor', '2.4', 'round', 'round', 'none'])
  const css = shadow.querySelector('style')!.textContent
  expect(css).toMatch(/button \{[^}]*width: 32px; height: 28px/u)
  document.documentElement.lang = 'zh-CN'
  menu.update()
  expect(button.getAttribute('aria-label')).toBe(zh.application)
  expect(button.title).toBe(zh.application)
  expect(bar.getAttribute('aria-label')).toBe(zh.menuBar)
})

it('opens the native menu without stealing pointer focus and resets popup state when closed', async () => {
  let close!: () => void
  invoke.mockImplementation(() => new Promise<void>((resolve) => { close = resolve }))
  menu = installCaptionMenu()
  const button = document.querySelector('[data-windows-menu]')!.shadowRoot!.querySelector('button')!
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(48, 6, 32, 28))
  const pointer = new MouseEvent('pointerdown', { cancelable: true })
  button.dispatchEvent(pointer)
  expect(pointer.defaultPrevented).toBe(true)
  const mouse = new MouseEvent('mousedown', { cancelable: true })
  button.dispatchEvent(mouse)
  expect(mouse.defaultPrevented).toBe(true)
  button.click()
  expect(invoke).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.windowsMenu, 'application', 48, 34)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  // A second activation while the popup is open does not ask for another one.
  button.click()
  expect(invoke).toHaveBeenCalledOnce()
  close()
  await vi.waitFor(() => { expect(button.getAttribute('aria-expanded')).toBe('false') })
})

it('opens the menu with ArrowDown and keeps arrow keys sideways for the page', () => {
  menu = installCaptionMenu()
  const button = document.querySelector('[data-windows-menu]')!.shadowRoot!.querySelector('button')!
  for (const key of ['ArrowLeft', 'ArrowRight']) {
    const sideways = new KeyboardEvent('keydown', { key, cancelable: true })
    button.dispatchEvent(sideways)
    expect(sideways.defaultPrevented).toBe(false)
  }
  expect(invoke).not.toHaveBeenCalled()
  expect(button.tabIndex).toBe(0)
  const down = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true })
  button.dispatchEvent(down)
  expect(down.defaultPrevented).toBe(true)
  expect(invoke).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.windowsMenu, 'application', 0, 0)
})

it('restores a text input and its selection before opening a keyboard menu', async () => {
  const input = document.createElement('input')
  input.value = 'editor text'
  document.body.append(input)
  menu = installCaptionMenu()
  const button = document.querySelector('[data-windows-menu]')!.shadowRoot!.querySelector('button')!
  input.focus()
  input.setSelectionRange(2, 6, 'backward')
  button.focus()
  input.setSelectionRange(0, 0)
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }))
  expect(document.activeElement).toBe(input)
  expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([2, 6, 'backward'])
  await vi.waitFor(() => { expect(button.getAttribute('aria-expanded')).toBe('false') })
})

it('reports a failed popup request and clears the active menu', async () => {
  const error = new Error('popup rejected')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  invoke.mockRejectedValue(error)
  menu = installCaptionMenu()
  const button = document.querySelector('[data-windows-menu]')!.shadowRoot!.querySelector('button')!
  button.click()
  await vi.waitFor(() => { expect(log).toHaveBeenCalledWith('Desktop caption menu failed', error) })
  expect(button.getAttribute('aria-expanded')).toBe('false')
})

it('restores a contenteditable selection before opening the menu with the keyboard', async () => {
  const editor = document.createElement('div')
  editor.contentEditable = 'true'
  editor.setAttribute('contenteditable', 'true')
  editor.tabIndex = 0
  editor.textContent = 'editable text'
  document.body.append(editor)
  menu = installCaptionMenu()
  const button = document.querySelector('[data-windows-menu]')!.shadowRoot!.querySelector('button')!
  editor.focus()
  const range = document.createRange()
  range.setStart(editor.firstChild!, 2)
  range.setEnd(editor.firstChild!, 8)
  document.getSelection()!.removeAllRanges()
  document.getSelection()!.addRange(range)
  button.focus()
  document.getSelection()!.removeAllRanges()
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }))
  expect(document.activeElement).toBe(editor)
  expect(document.getSelection()!.toString()).toBe('itable')
  await vi.waitFor(() => { expect(button.getAttribute('aria-expanded')).toBe('false') })
})

it('hides the caption menu when the document enters native fullscreen', () => {
  menu = installCaptionMenu()
  const style = document.querySelector('[data-windows-menu]')!.shadowRoot!.querySelector('style')!
  expect(style.textContent).toContain(':host-context(html[data-fullscreen]) { display: none; }')
})

it('targets only the focused Linux terminal and drops selection requests after focus leaves', () => {
  vi.stubGlobal('process', { ...process, platform: 'linux' })
  menu = installCaptionMenu()
  const input = document.createElement('textarea')
  input.dataset.terminalInput = ''
  document.body.append(input)
  const select = vi.fn()
  input.addEventListener('dsh-terminal-select-all', select)
  input.focus()
  document.querySelector('[data-windows-menu]')!.shadowRoot!.querySelectorAll('button')[1]!.click()
  expect(invoke).toHaveBeenCalledWith(DESKTOP_IPC.windowsMenu, 'terminal', 0, 0)
  const listener = on.mock.calls[0]![1]
  listener()
  input.blur()
  listener()
  expect(select).toHaveBeenCalledOnce()
  menu.dispose()
  menu = undefined
  expect(off).toHaveBeenCalledWith(DESKTOP_IPC.terminalSelectAll, listener)
})
