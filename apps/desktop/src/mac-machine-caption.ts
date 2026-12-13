/** macOS-only presentation for the shared desktop machine tablist. */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import type { DesktopMessages } from './locale.ts'
import { MAC_MACHINE_CAPTION_HEIGHT, type MachinesSnapshot } from './machines-protocol.ts'

/*! Lucide 0.468.0 (ISC). Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT).
 * All other copyright (c) for Lucide are held by Lucide Contributors 2022.
 * Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby
 * granted, provided that the above copyright notice and this permission notice appear in all copies.
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
 * INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER
 * IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
 * PERFORMANCE OF THIS SOFTWARE. */
const svg = (shape: string): string => '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" '
  + `stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shape}</svg>`
export const macMachineIcons = {
  local: svg('<path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16"/>'),
  computer: svg('<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>'),
  cloud: svg('<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>'),
}
const sidebarIcon = svg('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>')
const newIcon = svg('<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>'
  + '<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>')
const menuIcon = svg('<path d="m6 9 6 6 6-6"/>')

const macStyle = `
  :host { left: 0; right: 0; height: var(--vd-machine-height); max-width: none; display: block;
    background: var(--dsw-specific-sidebar-fill); box-shadow: inset 0 -1px var(--dsw-alias-border-l3); }
  :host([inert]) { display: none; }
  .caption { zoom: var(--vd-machine-scale, 1); height: ${MAC_MACHINE_CAPTION_HEIGHT}px; display: flex; gap: 3px;
    align-items: center; padding: 0 72px 0 88px; user-select: none; -webkit-app-region: drag; box-sizing: border-box; }
  :host-context(html[data-fullscreen]) .caption { padding-left: 12px; }
  .caption [hidden] { display: none; }
  .tools { display: flex; align-items: center; gap: 8px; margin-right: 6px; flex: none; }
  .tools::after { content: ''; height: 16px; width: 1px; background: var(--dsw-alias-border-l3); }
  [role=tablist] { gap: 3px; flex: 0 1 auto; }
  [role=tab], button { font-size: 13px; height: 30px; border-radius: 8px; -webkit-app-region: no-drag; }
  [role=tab] .label { max-width: 158px; }
  [role=tab][aria-selected=true], [role=tab][aria-selected=true]:hover:not([aria-disabled=true]) {
    color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 52%, var(--dsw-alias-label-primary));
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent); font-weight: 600; }
  [role=tab][aria-disabled=true] { color: var(--dsw-alias-label-tertiary); opacity: 1; }
  .dot[data-online] { background: var(--dsw-alias-state-success-primary); }
  .dot:not([data-online]) { width: 7px; height: 7px; background: transparent; border: 1px solid currentColor; box-sizing: border-box; }
  [data-compact] [role=tab] { flex: 0 1 auto; min-width: 88px; }
  [data-compact] [data-machine=''] { flex-shrink: 0; max-width: 144px; min-width: 48px; }
  .caption:has(.hint, button:not([data-icon])) [data-compact] [data-machine=''] { max-width: 80px; }
  [data-compact] [data-machine=''] .label { min-width: 0; }
  .caption [data-icon] { justify-content: center; width: 30px; padding: 0; }
  .tools [data-icon] { height: 28px; width: 28px; }
  .tools svg { width: 18px; height: 18px; }
  button[aria-expanded=true] { background: var(--dsw-alias-interactive-bg-active); }
  .caption .hint, .caption button:not([data-icon]) { min-width: 0; max-width: 36%; overflow: hidden; text-overflow: ellipsis; }
  .caption button:not([data-icon]) { display: block; }
  .caption .hint { flex: 0 1 auto; }
  .caption:has(.hint, button:not([data-icon])) { padding-right: 32px; }
  .caption:has([data-compact] [aria-selected=true]:not([data-machine=''])) :is(.hint, button:not([data-icon])) {
    max-width: 88px; box-sizing: border-box; }
  .caption:has([data-icon=reconnect]) [data-compact] [data-machine=''] { max-width: 122px; }
  .caption:has([data-icon=reconnect]):has(.hint, button:not([data-icon])) [data-compact] [data-machine=''] { max-width: 80px; }
  .caption:has([data-icon=reconnect]) [data-compact] [role=tab]:not([data-machine='']) { min-width: 76px; }
`

/** Avoid shortening two machines to the same name, including a computer named after the local or cloud tab. */
export function macMachineLabels(snapshot: MachinesSnapshot, messages: DesktopMessages): string[] {
  const clouds = snapshot.machines.filter(machine => machine.kind === 'cloud')
  const used = new Set([messages.machineLocal.toLowerCase()])
  return snapshot.machines.map((machine) => {
    const name = machine.kind === 'cloud' && clouds.length === 1
      ? messages.machineCloud : machine.name.replace(/^VibeDev\s+(?=\S)/iu, '')
    let label = name
    if (used.has(label.toLowerCase())) label = machine.name
    if (used.has(label.toLowerCase())) label = `${machine.id} · ${name}`
    for (let n = 2; used.has(label.toLowerCase()); n++) label = `${machine.id} · ${name} (${String(n)})`
    used.add(label.toLowerCase())
    return label
  })
}

/** Keep every action outside the draggable surface and keep the native menu button stable across list refreshes. */
export function installMacCaption(host: HTMLElement, shadow: ShadowRoot, bar: HTMLElement, extra: HTMLElement,
  keepFocus: (button: HTMLElement) => void, syncStop: () => void) {
  const style = document.createElement('style')
  style.textContent = macStyle
  const row = document.createElement('div')
  row.className = 'caption'
  const tools = document.createElement('div')
  tools.className = 'tools'
  const iconButton = (name: string, icon: string): HTMLButtonElement => {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.icon = name
    button.innerHTML = icon
    keepFocus(button)
    return button
  }
  const sidebar = iconButton('sidebar', sidebarIcon)
  const create = iconButton('new', newIcon)
  const menu = iconButton('menu', menuIcon)
  tools.append(sidebar, create)
  row.append(tools, bar, extra, menu)
  shadow.append(style, row)
  let active: string | null = null
  const action = (command: string): void => {
    void ipcRenderer.invoke(DESKTOP_IPC.machinesAction, command, active)
      .catch((error: unknown) => { console.error('Desktop machine action failed', error) })
  }
  sidebar.addEventListener('click', () => { action('sidebar.left.toggle') })
  create.addEventListener('click', () => { action('session.new') })
  menu.setAttribute('aria-haspopup', 'menu')
  menu.setAttribute('aria-expanded', 'false')
  const show = async (): Promise<void> => {
    if (menu.getAttribute('aria-expanded') === 'true') return
    menu.setAttribute('aria-expanded', 'true')
    try { await ipcRenderer.invoke(DESKTOP_IPC.machinesMenu, menu.getBoundingClientRect().left) }
    catch (error) { console.error('Desktop machine menu failed', error) }
    finally { menu.setAttribute('aria-expanded', 'false') }
  }
  menu.addEventListener('click', () => { void show() })
  row.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' && !menu.hidden) { event.preventDefault(); void show() }
    if (event.key === 'Escape') {
      event.preventDefault()
      const selected = bar.querySelector<HTMLElement>('[aria-selected=true]:not([aria-disabled=true])')
      const target = selected ?? bar.querySelector<HTMLElement>('[data-machine=""]')
      target?.focus({ preventScroll: true })
      syncStop()
    }
  })
  const fit = (): void => {
    if (host.hidden || !host.isConnected) return
    const tabs = bar.querySelectorAll<HTMLElement>('[role=tab]')
    delete bar.dataset.compact
    for (const tab of tabs) tab.hidden = false
    // One read after restoring the natural widths, only on viewport or content changes.
    if (row.clientWidth < 650 || bar.scrollWidth > bar.clientWidth) {
      bar.dataset.compact = ''
      for (const tab of tabs) {
        if (tab.dataset.machine === '' || tab.dataset.machine === active) continue
        if (shadow.activeElement === tab) menu.focus({ preventScroll: true })
        tab.hidden = true
      }
    }
    syncStop()
  }
  const resize = new ResizeObserver(fit)
  resize.observe(row)
  document.fonts.addEventListener('loadingdone', fit)
  // A drawer restores document.activeElement, which is the shadow host rather than its opener.
  host.tabIndex = -1
  host.addEventListener('focus', (event) => {
    if (event.composedPath()[0] === host && shadow.activeElement === null) sidebar.focus({ preventScroll: true })
  })
  return {
    update(snapshot: MachinesSnapshot, messages: DesktopMessages): void {
      active = snapshot.active
      for (const [button, label] of [[sidebar, messages.machineSidebar], [create, messages.machineNewSession],
        [menu, messages.machinesBar]] as const) {
        button.title = label
        button.setAttribute('aria-label', label)
      }
      menu.hidden = snapshot.machines.length === 0 && snapshot.session !== 'error'
      document.documentElement.toggleAttribute('data-vibedev-mac-caption', snapshot.available && host.isConnected)
      fit()
    },
    dispose(): void {
      resize.disconnect()
      document.fonts.removeEventListener('loadingdone', fit)
      document.documentElement.removeAttribute('data-vibedev-mac-caption')
    },
  }
}
