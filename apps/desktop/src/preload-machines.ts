/**
 * VibeDev: the owner's machines as desktop tabs (see machines-protocol.ts). This preload only
 * shows the snapshot the main process sends and asks for a switch; every decision and network call stays there.
 */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import { resolveDesktopLocale, formatDesktopMessage } from './locale.ts'
import { NO_MACHINES, type MachinesSnapshot } from './machines-protocol.ts'
import { installMacCaption, macMachineIcons, macMachineLabels } from './mac-machine-caption.ts'

const CLOUD_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.6 12.5h7a2.9 2.9 0 0 0 .3-5.8A4 4 0 0 0 4.2 6 3.25 3.25 0 0 0 4.6 12.5Z"/></svg>'
const COMPUTER_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.75" y="2.75" width="12.5" height="8" rx="1.25"/>'
  + '<path d="M5.5 13.25h5M8 10.75v2.5"/></svg>'

/** The product page's sidebar toggle sits behind the machine view while a remote machine is in front. */
const REMOTE_STYLE = "html[data-vibedev-machine='remote'] [data-sidebar-toggle] { visibility: hidden !important; pointer-events: none !important; }"

/** Tab-stop key of 本机 (machine ids are DNS labels, never empty). */
const LOCAL_KEY = ''
const RECONNECT_ICON = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" '
  + 'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M16.5 8a6.8 6.8 0 1 0-.5 5M16.5 3.5V8H12"/></svg>'

/**
 * Mount the machine tabs without moving focus out of the active editor. Nothing is shown until signed in.
 * @param platform - Use the separate macOS caption or the existing Windows menu row.
 * @returns Language refresh and document teardown operations.
 */
export function installMachineTabs(platform: 'windows' | 'mac' = 'windows'): { update(): void; dispose(): void } {
  const host = document.createElement('div')
  host.dataset.machineTabs = ''
  host.hidden = true
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = `
    :host { position: fixed; top: 0; left: calc(var(--dsh-windows-menu-start, 48px) + 40px); z-index: 1100;
      height: var(--dsh-windows-titlebar-height); display: inline-flex; align-items: center; gap: 2px;
      max-width: calc(100vw - 420px); overflow: hidden; box-sizing: border-box;
      font-family: var(--dsw-font-family); -webkit-app-region: no-drag; }
    :host([hidden]) { display: none; }
    [role=tablist] { display: flex; align-items: center; gap: 2px; min-width: 0; }
    [role=tab], button { height: 28px; padding: 0 10px; border: 0; border-radius: 6px; box-sizing: border-box;
      background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 14px;
      cursor: default; display: inline-flex; align-items: center; gap: 6px; flex: none; white-space: nowrap; }
    [role=tab]:hover:not([aria-disabled=true]), button:hover { background: var(--dsw-alias-interactive-bg-hover);
      color: var(--dsw-alias-label-primary); }
    [role=tab][aria-selected=true] { background: var(--dsw-alias-interactive-bg-hover);
      color: var(--dsw-alias-label-primary); }
    [role=tab][aria-disabled=true] { opacity: 0.5; }
    [role=tab]:focus-visible, button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
    :host-context(html[data-input-modality='pointer']) [role=tab]:focus-visible,
    :host-context(html[data-input-modality='pointer']) button:focus-visible { outline-color: transparent; }
    svg { flex: none; }
    .label { max-width: 160px; overflow: hidden; text-overflow: ellipsis; }
    .dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--dsw-alias-label-tertiary, #8a8a8a); }
    .dot[data-online] { background: #34c759; }
    .hint { color: var(--dsw-alias-label-secondary); font-size: 13px; padding: 0 8px; white-space: nowrap; }
    :host([data-windows]) [role=tablist] { overflow-x: auto; scrollbar-width: none; }
    :host([data-windows]) .hint { min-width: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; }
    :host([data-windows]) button:not([data-icon]) { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; flex-shrink: 1; }
    [data-icon=reconnect] { flex: none; justify-content: center; width: 28px; padding: 0; -webkit-app-region: no-drag; }
    [data-icon=reconnect]:not(:disabled) { cursor: pointer; }
    [data-icon=reconnect]:disabled { opacity: .65; }
    [data-icon=reconnect][data-failed] { color: var(--dsw-alias-state-warning-primary, currentColor); }
    @keyframes machine-reconnecting { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: no-preference) {
      [data-icon=reconnect]:disabled svg { animation: machine-reconnecting 1s linear infinite; }
    }
  `
  if (platform === 'windows') host.dataset.windows = ''
  const bar = document.createElement('div')
  bar.setAttribute('role', 'tablist')
  const extra = document.createElement('div')
  extra.style.display = 'contents'
  shadow.append(style, bar, extra)

  let snapshot: MachinesSnapshot = NO_MACHINES
  let tabStop: string | null = null
  let disposed = false

  const open = async (id: string | null): Promise<void> => {
    try { await ipcRenderer.invoke(DESKTOP_IPC.machinesOpen, id) }
    catch (error) { console.error('Desktop machine tab failed', error) }
  }
  // The main process asks the owner first; this only reports the click.
  const connect = async (): Promise<void> => {
    try { await ipcRenderer.invoke(DESKTOP_IPC.machinesConnect) }
    catch (error) { console.error('Desktop machine connect failed', error) }
  }
  const keepFocusInEditor = (element: HTMLElement): void => {
    element.addEventListener('pointerdown', (event) => { event.preventDefault() })
    element.addEventListener('mousedown', (event) => { event.preventDefault() })
  }
  const enabledTabs = (): HTMLElement[] => Array.from(bar.querySelectorAll<HTMLElement>('[role=tab]:not([aria-disabled=true]):not([hidden])'))
  const syncStop = (): void => {
    const tabs = enabledTabs()
    const stop = tabs.find(tab => tab.dataset.machine === tabStop)
      ?? tabs.find(tab => tab.getAttribute('aria-selected') === 'true') ?? tabs[0]
    for (const tab of bar.querySelectorAll<HTMLElement>('[role=tab]')) tab.tabIndex = tab === stop ? 0 : -1
  }
  const mac = platform === 'mac' ? installMacCaption(host, shadow, bar, extra, keepFocusInEditor, syncStop) : undefined
  const icons = mac === undefined ? { local: COMPUTER_ICON, computer: COMPUTER_ICON, cloud: CLOUD_ICON } : macMachineIcons
  const revealCurrent = (): void => {
    const selected = bar.querySelector<HTMLElement>('[aria-selected=true]')
    if (!selected || bar.scrollWidth <= bar.clientWidth) return
    const left = selected.offsetLeft - bar.offsetLeft
    if (left < bar.scrollLeft) bar.scrollLeft = left
    else if (left + selected.offsetWidth > bar.scrollLeft + bar.clientWidth) {
      bar.scrollLeft = Math.max(left, left + selected.offsetWidth - bar.clientWidth)
    }
  }
  const resize = mac === undefined && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(revealCurrent) : undefined
  resize?.observe(bar)

  const createTab = (key: string, icon: string, label: string, selected: boolean): HTMLElement => {
    const tab = document.createElement('div')
    tab.setAttribute('role', 'tab')
    tab.dataset.machine = key
    tab.setAttribute('aria-selected', String(selected))
    tab.innerHTML = icon
    const text = document.createElement('span')
    text.className = 'label'
    text.textContent = label
    tab.append(text)
    keepFocusInEditor(tab)
    tab.addEventListener('focus', () => { tabStop = key })
    return tab
  }
  const disable = (tab: HTMLElement): void => { tab.setAttribute('aria-disabled', 'true') }
  const activate = (tab: HTMLElement): void => {
    tab.addEventListener('click', () => {
      if (tab.getAttribute('aria-disabled') === 'true') return
      const key = tab.dataset.machine ?? LOCAL_KEY
      void open(key === LOCAL_KEY ? null : key)
    })
    tab.addEventListener('keydown', (event) => {
      if (tab.getAttribute('aria-disabled') === 'true') return
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        tab.click()
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        const tabs = enabledTabs()
        const index = tabs.indexOf(tab)
        if (index < 0 || tabs.length < 2) return
        const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]
        if (next === undefined) return
        for (const other of tabs) other.tabIndex = other === next ? 0 : -1
        next.focus()
      }
    })
  }

  const render = (): void => {
    const { id: localeId, messages } = resolveDesktopLocale(document.documentElement.lang)
    bar.setAttribute('aria-label', messages.machinesBar)
    host.hidden = !snapshot.available
    const root = document.documentElement
    root.dataset.vibedevMachine = snapshot.available && snapshot.active !== null ? 'remote' : 'local'
    const refocus = shadow.activeElement instanceof HTMLElement && bar.contains(shadow.activeElement)
      ? shadow.activeElement.dataset.machine : undefined
    const retryFocus = shadow.activeElement instanceof HTMLElement && shadow.activeElement.dataset.icon === 'reconnect'
    bar.replaceChildren()
    extra.replaceChildren()
    if (!snapshot.available) { mac?.update(snapshot, messages); return }
    const when = new Intl.DateTimeFormat(localeId, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    const local = createTab(LOCAL_KEY, icons.local, messages.machineLocal, snapshot.active === null)
    if (mac !== undefined) local.title = messages.machineLocal
    activate(local)
    bar.append(local)
    const labels = mac === undefined ? undefined : macMachineLabels(snapshot, messages)
    for (const [index, machine] of snapshot.machines.entries()) {
      const label = labels?.[index] ?? (machine.kind === 'cloud' ? messages.machineCloud : machine.name)
      const tab = createTab(machine.id, icons[machine.kind], label, machine.id === snapshot.active)
      tab.title = machine.name
      const dot = document.createElement('span')
      dot.className = 'dot'
      dot.setAttribute('role', 'img')
      dot.setAttribute('aria-label', machine.online ? messages.machineOnline : messages.machineOffline)
      if (machine.online) dot.dataset.online = ''
      else {
        disable(tab)
        tab.title = `${machine.name} · ${messages.machineOffline}`
          + (machine.lastSeen === undefined || machine.lastSeen > 8.64e15 ? ''
            : ` · ${formatDesktopMessage(messages.machineLastSeen, { time: when.format(machine.lastSeen) })}`)
      }
      tab.append(dot)
      activate(tab)
      bar.append(tab)
    }
    const active = snapshot.active
    if (active !== null && snapshot.machines.some(m => m.id === active)) {
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.dataset.icon = 'reconnect'
      retry.innerHTML = RECONNECT_ICON
      retry.disabled = snapshot.reconnect === 'loading'
      retry.toggleAttribute('data-failed', snapshot.reconnect === 'failed' || snapshot.reconnect === 'offline')
      retry.setAttribute('aria-label', messages.machineReconnect)
      retry.setAttribute('aria-busy', String(retry.disabled))
      retry.title = retry.disabled ? messages.machinesConnecting : messages.machineReconnect
      keepFocusInEditor(retry)
      retry.addEventListener('click', () => {
        if (disposed || snapshot.active !== active || !retry.isConnected || retry.disabled) return
        void ipcRenderer.invoke(DESKTOP_IPC.machinesReconnect, active)
          .catch((error: unknown) => { console.error('Desktop machine reconnect failed', error) })
      })
      extra.append(retry)
      if (retryFocus && !retry.disabled) retry.focus({ preventScroll: true })
    }
    if (snapshot.session !== 'off' && (snapshot.reconnect !== undefined || snapshot.session === 'connecting'
      || (mac !== undefined && snapshot.session === 'error'))) {
      const hint = document.createElement('span')
      hint.className = 'hint'
      hint.textContent = snapshot.reconnect === 'offline' ? messages.machineOffline
        : snapshot.reconnect === 'failed' ? messages.machineRetryFailed
          : snapshot.reconnect === 'loading' || snapshot.session === 'connecting' ? messages.machinesConnecting : messages.machinesConnectFailed
      hint.title = hint.textContent
      hint.setAttribute('role', 'status')
      extra.append(hint)
    } else if (snapshot.session === 'off') {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = messages.machinesConnect
      button.title = messages.machinesConnect
      keepFocusInEditor(button)
      button.addEventListener('click', () => { void connect() })
      extra.append(button)
    }
    if (mac === undefined) {
      syncStop()
      revealCurrent()
    } else mac.update(snapshot, messages)
    if (refocus !== undefined) {
      const previous = enabledTabs().find(tab => tab.dataset.machine === refocus)
      const fallback = mac === undefined ? undefined : enabledTabs().find(tab => tab.tabIndex === 0)
      ;(previous ?? fallback)?.focus({ preventScroll: true })
    }
  }

  const remoteStyle = document.createElement('style')
  remoteStyle.dataset.vibedevMachines = ''
  remoteStyle.textContent = REMOTE_STYLE
  document.head.append(remoteStyle)

  const onChanged = (_event: unknown, next: MachinesSnapshot): void => {
    if (disposed) return
    // The roving tab stop follows the machine in front until the keyboard moves it.
    if (next.active !== snapshot.active) tabStop = null
    snapshot = next
    render()
  }
  ipcRenderer.on(DESKTOP_IPC.machinesChanged, onChanged)
  void (async () => {
    try {
      const first = await ipcRenderer.invoke(DESKTOP_IPC.machinesState) as MachinesSnapshot | undefined
      // A change that arrived while the first answer was on its way is newer than that answer. (onChanged ignores
      // everything once the tabs are disposed.)
      if (snapshot === NO_MACHINES && first !== undefined) onChanged(undefined, first)
    } catch (error) { console.error('Desktop machine list failed', error) }
  })()

  const mount = (): void => {
    // AppFrame owns this seat; boot readiness alone precedes the rendered application.
    if (document.querySelector('[data-shell-overlay]') === null) return
    document.body.append(host)
    observer.disconnect()
    if (mac !== undefined) mac.update(snapshot, resolveDesktopLocale(document.documentElement.lang).messages)
  }
  const observer = new MutationObserver(mount)
  observer.observe(document.body, { childList: true, subtree: true })
  mount()
  render()
  return {
    update: render,
    dispose: () => {
      disposed = true
      observer.disconnect()
      resize?.disconnect()
      mac?.dispose()
      ipcRenderer.removeListener(DESKTOP_IPC.machinesChanged, onChanged)
      host.remove()
      remoteStyle.remove()
      delete document.documentElement.dataset.vibedevMachine
    },
  }
}
