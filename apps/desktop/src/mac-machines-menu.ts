/** VibeDev: a native menu stays above the active WebContentsView. */
import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import type { DesktopMessages } from './locale.ts'
import type { DesktopMachines } from './machines.ts'
import { MAC_MACHINE_CAPTION_HEIGHT } from './machines-protocol.ts'

/**
 * Only the anchor comes from the product preload. The current window, authorization and
 * live machine list are checked again when an item is picked, including after a refresh.
 */
export function showMacMachinesMenu(window: BrowserWindow, machines: DesktopMachines, messages: DesktopMessages,
  anchor: unknown, allowed: () => boolean): Promise<void> | undefined {
  if (typeof anchor !== 'number' || !Number.isFinite(anchor) || !allowed()) return
  const x = Math.round(anchor * window.webContents.getZoomFactor())
  if (x < 0 || x >= window.getContentBounds().width) return
  const state = machines.snapshot()
  if (!state.available) return
  // Opening the native menu must not wait for the network. Selection rechecks the live list.
  machines.refreshWhenVisible()
  const select = (id: string | null) => (): void => {
    if (!allowed() || !machines.snapshot().available) return
    machines.open(id)
  }
  const items: MenuItemConstructorOptions[] = [
    { label: messages.machineLocal, type: 'checkbox', checked: state.active === null, click: select(null) },
    { type: 'separator' },
  ]
  for (const machine of state.machines) {
    const status = machine.online ? messages.machineOnline : messages.machineOffline
    const duplicate = state.machines.some(other => other !== machine && other.name === machine.name)
    const label = duplicate ? `${machine.name} (${machine.id})` : machine.name
    items.push({ type: 'checkbox', checked: state.active === machine.id, enabled: machine.online,
      label: `${label} · ${status}`, click: select(machine.id) })
  }
  if (state.machines.length > 0) items.push({ type: 'separator' })
  const active = state.active
  if (active !== null) items.push({ label: messages.machineReconnect, enabled: state.reconnect !== 'loading',
    click: () => { if (allowed()) void machines.reconnect(active) } })
  items.push({ label: messages.machineRefresh, click: () => { if (allowed()) void machines.refresh() } })
  return new Promise<void>((resolve) => {
    Menu.buildFromTemplate(items).popup({ window, x, y: MAC_MACHINE_CAPTION_HEIGHT - 5, callback: resolve })
  })
}
