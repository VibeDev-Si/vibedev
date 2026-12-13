// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { type MachinesSnapshot } from '../src/machines-protocol.ts'
import { installMachineTabs } from '../src/preload-machines.ts'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  on: vi.fn<(channel: string, listener: (event: unknown, snapshot: unknown) => void) => void>(),
  removeListener: vi.fn<(channel: string, listener: unknown) => void>(),
}))
vi.mock('electron', () => ({ ipcRenderer: mocks }))
let tabs: ReturnType<typeof installMachineTabs> | undefined

const snapshot = (patch: Partial<MachinesSnapshot> = {}): MachinesSnapshot => ({
  available: true,
  active: null,
  session: 'ready',
  machines: [
    { id: 'cloud-1', name: 'Build box', kind: 'cloud', online: true },
    { id: 'laptop', name: 'Work laptop', kind: 'computer', online: true },
    { id: 'desk', name: 'Old desktop', kind: 'computer', online: false, lastSeen: Date.UTC(2026, 10, 20, 12, 0) },
  ],
  ...patch,
})
const host = (): HTMLElement => document.querySelector<HTMLElement>('[data-machine-tabs]')!
const root = (): ShadowRoot => host().shadowRoot!
const tablist = (): Element => root().querySelector('[role=tablist]')!
const tabEls = (): HTMLElement[] => Array.from(root().querySelectorAll<HTMLElement>('[role=tab]'))
const channelListener = (): ((event: unknown, snapshot: unknown) => void) => {
  const call = mocks.on.mock.calls.find(([channel]) => channel === DESKTOP_IPC.machinesChanged)
  expect(call).toBeDefined()
  return call![1]
}
const push = (next: MachinesSnapshot): void => { channelListener()(undefined, next) }
const mountWith = async (first: MachinesSnapshot = snapshot()): Promise<void> => {
  mocks.invoke.mockImplementation(channel => Promise.resolve(channel === DESKTOP_IPC.machinesState ? first : undefined))
  tabs = installMachineTabs()
  await vi.waitFor(() => { expect(host().hidden).toBe(!first.available) })
}

beforeEach(() => {
  const appSeat = document.createElement('div')
  appSeat.dataset.shellOverlay = ''
  document.body.append(appSeat)
  document.documentElement.lang = 'en'
  mocks.invoke.mockResolvedValue(undefined)
})

afterEach(() => {
  tabs?.dispose()
  tabs = undefined
  document.body.replaceChildren()
  document.head.replaceChildren()
  document.documentElement.lang = ''
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('waits for the application frame, then mounts hidden until the main process says remote access is available', async () => {
  document.body.replaceChildren()
  mocks.invoke.mockResolvedValue(undefined)
  tabs = installMachineTabs()
  expect(document.querySelector('[data-machine-tabs]')).toBeNull()
  const appSeat = document.createElement('div')
  appSeat.dataset.shellOverlay = ''
  document.body.append(appSeat)
  await vi.waitFor(() => { expect(host()).not.toBeNull() })
  expect(host().hidden).toBe(true)
  expect(tabEls()).toHaveLength(0)
  expect(document.documentElement.dataset.vibedevMachine).toBe('local')
  expect(mocks.invoke).toHaveBeenCalledWith(DESKTOP_IPC.machinesState)
})

it('does not mount after a loading document is disposed', async () => {
  document.body.replaceChildren()
  tabs = installMachineTabs()
  tabs.dispose()
  const appSeat = document.createElement('div')
  appSeat.dataset.shellOverlay = ''
  document.body.append(appSeat)
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
  expect(document.querySelector('[data-machine-tabs]')).toBeNull()
})

it('stays hidden while the snapshot says tabs are unavailable', async () => {
  await mountWith({ available: false, machines: [], active: null, session: 'ready' })
  expect(host().hidden).toBe(true)
  expect(tabEls()).toHaveLength(0)
  push(snapshot())
  expect(host().hidden).toBe(false)
  push({ available: false, machines: [], active: null, session: 'ready' })
  expect(host().hidden).toBe(true)
})

it('renders This computer first, then the machines in order, with cloud tooltips and disabled offline tabs', async () => {
  await mountWith()
  const els = tabEls()
  expect(els.map(tab => tab.querySelector('.label')!.textContent)).toEqual(['This computer', 'Cloud', 'Work laptop', 'Old desktop'])
  expect(tablist().getAttribute('aria-label')).toBe('My machines')
  expect(els.map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false'])
  expect(els[1]!.title).toBe('Build box')
  expect(els[1]!.querySelector('path')!.getAttribute('d')).toContain('A4 4 0 0 0')
  expect(els[2]!.querySelector('rect')).not.toBeNull()
  expect(els[2]!.querySelector('[data-online]')).not.toBeNull()
  const offline = els[3]!
  expect(offline.getAttribute('aria-disabled')).toBe('true')
  expect(offline.title).toMatch(/^Old desktop · Offline · Last seen .+\d/)
  expect(offline.querySelector('[data-online]')).toBeNull()
  expect(offline.tabIndex).toBe(-1)
  expect(root().querySelector('button')).toBeNull()
})

it('marks the active machine as selected and keeps it the only tab stop', async () => {
  await mountWith(snapshot({ active: 'laptop' }))
  expect(tabEls().map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true', 'false'])
  expect(tabEls().map(tab => tab.tabIndex)).toEqual([-1, -1, 0, -1])
})

it('keeps reconnect outside the tab list and targets only the current remote view', async () => {
  await mountWith()
  const retry = (): HTMLButtonElement | null => root().querySelector('[data-icon=reconnect]')
  expect(retry()).toBeNull()
  push(snapshot({ active: 'laptop' }))
  const old = retry()!
  expect(old.getAttribute('aria-label')).toBe('Reconnect to the current machine')
  expect(tablist().contains(old)).toBe(false)
  old.click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesReconnect, 'laptop')
  push(snapshot({ active: 'laptop', reconnect: 'loading' }))
  expect(retry()!.disabled).toBe(true)
  mocks.invoke.mockClear()
  retry()!.click()
  push(snapshot({ active: 'cloud-1' }))
  old.click()
  expect(mocks.invoke).not.toHaveBeenCalled()
  document.documentElement.lang = 'zh-CN'
  push(snapshot({ active: 'cloud-1', reconnect: 'failed' }))
  expect(retry()!.title).toBe('重新连接当前机器')
  expect(root().querySelector('[role=status]')!.textContent).toContain('重连失败')
  retry()!.click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesReconnect, 'cloud-1')
  push(snapshot({ active: 'desk', reconnect: 'offline' }))
  expect(retry()!.disabled).toBe(false)
  expect(root().querySelector('[role=status]')!.textContent).toBe('离线')
})

it('asks the main process to open the clicked machine, or null for this computer', async () => {
  await mountWith(snapshot({ active: 'laptop' }))
  tabEls()[1]!.click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesOpen, 'cloud-1')
  tabEls()[0]!.click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesOpen, null)
  mocks.invoke.mockClear()
  tabEls()[3]!.click()
  tabEls()[3]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }))
  expect(mocks.invoke).not.toHaveBeenCalled()
})

it('opens the focused tab with Enter or Space and moves focus between enabled tabs with the arrow keys', async () => {
  await mountWith()
  const els = tabEls()
  const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
  els[2]!.dispatchEvent(enter)
  expect(enter.defaultPrevented).toBe(true)
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesOpen, 'laptop')
  els[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true }))
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesOpen, 'cloud-1')
  els[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }))
  expect(root().activeElement).toBe(els[1])
  expect(els.map(tab => tab.tabIndex)).toEqual([-1, 0, -1, -1])
  els[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }))
  expect(root().activeElement).toBe(els[0])
  els[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }))
  expect(root().activeElement).toBe(els[2])
})

it('never takes focus from the page editor on pointer or mouse presses', async () => {
  await mountWith()
  for (const type of ['pointerdown', 'mousedown']) {
    const event = new MouseEvent(type, { cancelable: true })
    tabEls()[1]!.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
})

it('offers to connect only while remote access is off, and connecting text only while connecting', async () => {
  await mountWith(snapshot({ session: 'off' }))
  const button = root().querySelector('button')!
  expect(button.textContent).toBe('Connect your other machines')
  const pointer = new MouseEvent('pointerdown', { cancelable: true })
  button.dispatchEvent(pointer)
  expect(pointer.defaultPrevented).toBe(true)
  button.click()
  expect(mocks.invoke).toHaveBeenLastCalledWith(DESKTOP_IPC.machinesConnect)
  expect(root().querySelector('.hint')).toBeNull()
  push(snapshot({ session: 'connecting' }))
  expect(root().querySelector('button')).toBeNull()
  expect(root().querySelector('.hint')!.textContent).toBe('Connecting…')
  expect(tabEls()).toHaveLength(4)
  push(snapshot({ session: 'error' }))
  expect(root().querySelector('button')).toBeNull()
  expect(root().querySelector('.hint')).toBeNull()
  expect(tabEls()).toHaveLength(4)
  push(snapshot())
  expect(root().querySelector('button')).toBeNull()
  expect(root().querySelector('.hint')).toBeNull()
})

it('follows every machinesChanged snapshot and keeps focus on the same tab across a refresh', async () => {
  await mountWith()
  tabEls()[2]!.focus()
  push(snapshot({ active: 'cloud-1', machines: [
    { id: 'cloud-1', name: 'Build box', kind: 'cloud', online: true },
    { id: 'laptop', name: 'Work laptop', kind: 'computer', online: false },
  ] }))
  expect(tabEls()).toHaveLength(3)
  expect(tabEls()[1]!.getAttribute('aria-selected')).toBe('true')
  expect(tabEls()[2]!.getAttribute('aria-disabled')).toBe('true')
  expect(tabEls()[2]!.title).toBe('Work laptop · Offline')
  expect(root().activeElement).toBeNull()
  tabEls()[1]!.focus()
  push(snapshot({ active: 'cloud-1' }))
  expect(root().activeElement).toBe(tabEls()[1])
})

it('keeps a change that arrives before the first answer', async () => {
  let answer!: (value: MachinesSnapshot) => void
  mocks.invoke.mockImplementation(channel => channel === DESKTOP_IPC.machinesState
    ? new Promise((resolve) => { answer = resolve }) : Promise.resolve(undefined))
  tabs = installMachineTabs()
  push(snapshot({ active: 'laptop' }))
  answer({ available: false, machines: [], active: null, session: 'ready' })
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  expect(host().hidden).toBe(false)
  expect(tabEls()[2]!.getAttribute('aria-selected')).toBe('true')
})

it('flags the page remote while a remote machine is in front, and hides the sidebar toggle then', async () => {
  const toggle = document.createElement('button')
  toggle.dataset.sidebarToggle = ''
  document.body.append(toggle)
  await mountWith()
  const style = document.head.querySelectorAll('style[data-vibedev-machines]')
  expect(style).toHaveLength(1)
  expect(style[0]!.textContent).toBe("html[data-vibedev-machine='remote'] [data-sidebar-toggle] { visibility: hidden !important; pointer-events: none !important; }")
  expect(document.documentElement.dataset.vibedevMachine).toBe('local')
  push(snapshot({ active: 'laptop' }))
  expect(document.documentElement.dataset.vibedevMachine).toBe('remote')
  push(snapshot({ active: 'laptop' }))
  expect(document.head.querySelectorAll('style[data-vibedev-machines]')).toHaveLength(1)
  push(snapshot({ active: null }))
  expect(document.documentElement.dataset.vibedevMachine).toBe('local')
  push({ available: false, machines: [], active: 'laptop', session: 'ready' })
  expect(document.documentElement.dataset.vibedevMachine).toBe('local')
})

it('relabels the tabs for the new document language on update', async () => {
  await mountWith(snapshot({ session: 'off' }))
  document.documentElement.lang = 'zh-CN'
  tabs!.update()
  expect(tablist().getAttribute('aria-label')).toBe('我的机器')
  expect(tabEls().map(tab => tab.querySelector('.label')!.textContent)).toEqual(['本机', '云端', 'Work laptop', 'Old desktop'])
  expect(tabEls()[3]!.title).toMatch(/^Old desktop · 离线 · 最近在线 /)
  expect(root().querySelector('button')!.textContent).toBe('连接其他机器')
})

it('removes the host, the listener, the flag and the style on dispose and ignores late answers', async () => {
  let answer!: (value: MachinesSnapshot) => void
  mocks.invoke.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
  tabs = installMachineTabs()
  const listener = channelListener()
  push(snapshot({ active: 'laptop' }))
  tabs.dispose()
  tabs = undefined
  expect(document.querySelector('[data-machine-tabs]')).toBeNull()
  expect(mocks.removeListener).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.machinesChanged, listener)
  expect(document.documentElement.dataset.vibedevMachine).toBeUndefined()
  expect(document.head.querySelector('style[data-vibedev-machines]')).toBeNull()
  answer(snapshot({ active: 'cloud-1' }))
  listener(undefined, snapshot({ active: 'cloud-1' }))
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  expect(document.documentElement.dataset.vibedevMachine).toBeUndefined()
})

it('renders the tablist markup in English and Chinese', async () => {
  await mountWith(snapshot({ machines: [
    { id: 'cloud-1', name: 'Build box', kind: 'cloud', online: true },
    { id: 'laptop', name: 'Work laptop', kind: 'computer', online: true },
    { id: 'desk', name: 'Old desktop', kind: 'computer', online: false },
  ], active: 'laptop' }))
  expect(tablist().outerHTML).toMatchSnapshot('english')
  document.documentElement.lang = 'zh-CN'
  tabs!.update()
  expect(tablist().outerHTML).toMatchSnapshot('chinese')
})
