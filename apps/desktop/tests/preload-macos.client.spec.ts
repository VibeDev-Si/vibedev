// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { syncMacMachineCaption } from '../src/preload-macos.ts'
import { NO_MACHINES, type MachinesSnapshot } from '../src/machines-protocol.ts'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  on: vi.fn<(key: string, listener: (event: unknown, state: MachinesSnapshot) => void) => void>(),
  removeListener: vi.fn(),
  getZoomFactor: vi.fn(() => 1),
}))
vi.mock('electron', () => ({ ipcRenderer: mocks, webFrame: mocks }))
const state: MachinesSnapshot = { available: true, active: 'desk', session: 'ready', machines: [
  { id: 'cloud', name: 'Cloud One', kind: 'cloud', online: true },
  { id: 'away', name: 'VibeDev Lab', kind: 'computer', online: false },
  { id: 'desk', name: 'VibeDev Desk', kind: 'computer', online: true },
] }
const host = (): HTMLElement => document.querySelector<HTMLElement>('[data-machine-tabs]')!
const el = (selector: string): HTMLElement => host().shadowRoot!.querySelector<HTMLElement>(selector)!
const visible = (): HTMLElement[] => [...host().shadowRoot!.querySelectorAll<HTMLElement>('[role=tab]:not([hidden])')]
const push = (next: MachinesSnapshot): void => { mocks.on.mock.calls[0]![1](undefined, next) }
const mark = 'data-vibedev-mac-caption'
const root = document.documentElement
const disconnect = vi.fn()
let resize: () => void
let width: number
let content: number
const key = (element: HTMLElement, value: string): void => {
  element.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }))
}
beforeEach(() => {
  Object.defineProperty(document, 'fonts', { configurable: true, value: new EventTarget() })
  root.lang = 'zh-CN'
  width = 1100
  content = 500
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe(): void { /* tests change the measured size explicitly */ }
    disconnect = disconnect
  })
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.className === 'caption' ? width : width - 280
  })
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(() => content)
  mocks.invoke.mockResolvedValue(undefined)
  document.body.innerHTML = '<div data-shell-overlay></div>'
})
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  document.body.replaceChildren()
  root.lang = 'en'
  root.removeAttribute('data-fullscreen')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  mocks.getZoomFactor.mockReturnValue(1)
})

it('reserves the caption only with a frame and sign-in, and releases observers and zoom on pagehide', async () => {
  document.body.replaceChildren()
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
  syncMacMachineCaption()
  expect(mocks.on).not.toHaveBeenCalled()
  window.dispatchEvent(new Event('DOMContentLoaded'))
  push(state)
  expect(root.hasAttribute(mark)).toBe(false)
  document.body.innerHTML = '<div data-shell-overlay></div>'
  await vi.waitFor(() => { expect(root.hasAttribute(mark)).toBe(true) })
  expect(root.style.getPropertyValue('--vd-machine-height')).toBe('50px')
  mocks.getZoomFactor.mockReturnValue(1.25)
  window.dispatchEvent(new Event('resize'))
  expect(root.style.getPropertyValue('--vd-machine-height')).toBe('40px')
  expect(root.style.getPropertyValue('--vd-machine-scale')).toBe('0.8')
  root.lang = 'en'
  root.dataset.fullscreen = 'true'
  await vi.waitFor(() => { expect(visible()[0]?.textContent).toBe('This computer') })
  push(NO_MACHINES)
  expect(host().hidden).toBe(true)
  expect(root.hasAttribute(mark)).toBe(false)
  push(state)
  window.dispatchEvent(new Event('pagehide'))
  expect(disconnect).toHaveBeenCalledOnce()
  expect(mocks.removeListener).toHaveBeenCalledWith(DESKTOP_IPC.machinesChanged, mocks.on.mock.calls[0]![1])
  window.dispatchEvent(new Event('resize'))
  push(state)
  expect(host()).toBeNull()
  expect(root.hasAttribute(mark)).toBe(false)
  expect(root.style.getPropertyValue('--vd-machine-height')).toBe('')
})

it('keeps the local and active machines reachable at either overflow threshold, with one keyboard stop', () => {
  syncMacMachineCaption()
  push(state)
  expect(visible().map(tab => tab.textContent)).toEqual(['本机', '云端', 'Lab', 'Desk'])
  expect(el('[data-machine=desk]').title).toBe('VibeDev Desk')
  expect(el('[data-machine=away]').title).toContain('离线')
  const cloud = el('[data-machine=cloud]')
  const desk = el('[data-machine=desk]')
  cloud.focus()
  key(cloud, 'ArrowRight')
  expect(host().shadowRoot!.activeElement).toBe(desk)
  key(desk, 'ArrowLeft')
  expect(host().shadowRoot!.activeElement).toBe(cloud)
  content = 990
  resize()
  const menu = el('[aria-haspopup=menu]')
  expect(host().shadowRoot!.activeElement).toBe(menu)
  expect(visible().map(tab => tab.dataset.machine)).toEqual(['', 'desk'])
  expect(visible().map(tab => tab.tabIndex)).toEqual([-1, 0])
  key(menu, 'Escape')
  expect(host().shadowRoot!.activeElement).toBe(desk)
  key(desk, 'ArrowLeft')
  key(visible()[0]!, ' ')
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesOpen, null)
  content = 250
  width = 649
  push({ ...state, active: null })
  expect(visible().map(tab => tab.dataset.machine)).toEqual([''])
  width = 650
  resize()
  expect(visible()).toHaveLength(4)
})

it('opens one native menu without supplying any device metadata and binds actions to the displayed machine', async () => {
  syncMacMachineCaption()
  push(state)
  const menu = el('[data-icon=menu]')
  expect(menu.title).toBe('我的机器')
  const retry = el('[data-icon=reconnect]')
  expect(retry.title).toBe('重新连接当前机器')
  retry.click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesReconnect, 'desk')
  const pending = Promise.withResolvers<undefined>()
  mocks.invoke.mockReturnValueOnce(pending.promise)
  key(el('[data-machine=desk]'), 'ArrowDown')
  menu.click()
  expect(mocks.invoke.mock.calls.slice(1)).toEqual([[DESKTOP_IPC.machinesReconnect, 'desk'], [DESKTOP_IPC.machinesMenu, 0]])
  expect(menu.getAttribute('aria-expanded')).toBe('true')
  push({ ...state, session: 'connecting' })
  expect(el('[role=status]').textContent).toBe('正在连接…')
  pending.resolve(undefined)
  await vi.waitFor(() => { expect(menu.getAttribute('aria-expanded')).toBe('false') })
  el('[data-icon=new]').click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesAction, 'session.new', 'desk')
  push({ ...state, session: 'error', machines: [], active: null })
  expect(el('[role=status]').textContent).toContain('没能连接')
  expect(menu.hidden).toBe(false)
  host().focus()
  expect(host().shadowRoot!.activeElement).toBe(el('[data-icon=sidebar]'))
  el('[data-icon=sidebar]').click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesAction, 'sidebar.left.toggle', null)
  push({ ...state, session: 'off', machines: [], active: null })
  expect(menu.hidden).toBe(true)
  el('button:not([data-icon])').click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesConnect)
})

it('disambiguates repeated names, multiple clouds and reserved labels without rendering untrusted markup', () => {
  syncMacMachineCaption()
  push({ ...state, active: null, machines: ['Cloud One', 'Cloud Two', 'VibeDev Desk', 'Desk', '本机', '<i>test</i>']
    .map((name, index) => ({ id: `id${String(index)}`, name, kind: index < 2 ? 'cloud' : 'computer', online: true })) })
  const labels = visible().map(tab => tab.textContent)
  expect(labels.slice(0, 4)).toEqual(['本机', 'Cloud One', 'Cloud Two', 'Desk'])
  expect(new Set(labels).size).toBe(labels.length)
  expect(labels.at(-1)).toBe('<i>test</i>')
  expect(host().shadowRoot!.querySelector('i')).toBeNull()
})
