/** VibeDev: mount caption controls only in the primary macOS product document. */
import { webFrame } from 'electron'
import { MAC_MACHINE_CAPTION_HEIGHT } from './machines-protocol.ts'
import { installMachineTabs } from './preload-machines.ts'

/** Match native points at the current page zoom, including on a screen change. */
export function syncMacMachineCaption(): void {
  const install = (): void => {
    const root = document.documentElement
    const syncZoom = (): void => {
      const zoom = webFrame.getZoomFactor()
      root.style.setProperty('--vd-machine-height', `${MAC_MACHINE_CAPTION_HEIGHT / zoom}px`)
      root.style.setProperty('--vd-machine-scale', String(1 / zoom))
    }
    syncZoom()
    const tabs = installMachineTabs('mac')
    const observer = new MutationObserver(() => { tabs.update() })
    observer.observe(root, { attributes: true, attributeFilter: ['lang', 'data-fullscreen'] })
    window.addEventListener('resize', syncZoom)
    window.addEventListener('pagehide', () => {
      observer.disconnect()
      window.removeEventListener('resize', syncZoom)
      tabs.dispose()
      root.style.removeProperty('--vd-machine-height')
      root.style.removeProperty('--vd-machine-scale')
    }, { once: true })
  }
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', install, { once: true })
  else install()
}
