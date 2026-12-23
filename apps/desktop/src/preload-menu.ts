/** Workspace caption menu labels and native popup anchors, isolated from the Web client. */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import { resolveDesktopLocale } from './locale.ts'

/**
 * Mount the workspace caption menubar without moving focus out of the active editor.
 * @returns Language refresh and document teardown operations.
 */
export function installCaptionMenu(): { update(): void; dispose(): void } {
  const host = document.createElement('div')
  host.dataset.windowsMenu = ''
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = `
    :host { position: fixed; top: 0; left: var(--dsh-windows-menu-start, 48px); z-index: 1100;
      height: var(--dsh-windows-titlebar-height); display: flex; align-items: center;
      font-family: var(--dsw-font-family); -webkit-app-region: no-drag; }
    :host-context(html[data-fullscreen]) { display: none; }
    [role=menubar] { display: flex; gap: 2px; }
    button { display: flex; align-items: center; justify-content: center; box-sizing: border-box;
      width: 32px; height: 28px; padding: 0; border: 0; border-radius: 6px;
      background: transparent; color: var(--dsw-alias-label-secondary); cursor: default; }
    svg { display: block; width: 16px; height: 16px; pointer-events: none; }
    button:hover, button[aria-expanded=true] { background: var(--dsw-alias-interactive-bg-hover);
      color: var(--dsw-alias-label-primary); }
    button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
    :host-context(html[data-input-modality='pointer']) button:focus-visible { outline-color: transparent; }
  `
  const bar = document.createElement('div')
  bar.setAttribute('role', 'menubar')
  let restoreEditor = (): void => {}
  const rememberEditor = (event: FocusEvent): void => {
    const target = event.composedPath()[0]
    if (!(target instanceof HTMLElement) || target === host || shadow.contains(target)) return
    if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)
      && !target.matches('[contenteditable="true"]')) return
    const selection = document.getSelection()
    const ranges = selection === null ? [] : Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    const input = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : undefined
    const start = input?.selectionStart
    const end = input?.selectionEnd
    const direction = input?.selectionDirection
    restoreEditor = () => {
      if (!target.isConnected) return
      target.focus({ preventScroll: true })
      if (input !== undefined && start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined)
      else if (selection !== null && ranges.length > 0) {
        selection.removeAllRanges()
        for (const range of ranges) selection.addRange(range)
      }
    }
  }
  document.addEventListener('focusout', rememberEditor, true)
  const focusedTerminal = () => document.activeElement?.closest('[data-terminal-input]')
  const selectAll = (): void => { focusedTerminal()?.dispatchEvent(new Event('dsh-terminal-select-all')) }
  if (process.platform === 'linux') ipcRenderer.on(DESKTOP_IPC.terminalSelectAll, selectAll)
  // VibeDev: one icon entry (the VibeDev "V" mark) replaces the former 应用 and 编辑 text buttons. On Windows the editing
  // commands live on the keyboard shortcuts and the right-click menu. Linux draws its own window without a native menu, so
  // a second icon opens upstream's Edit menu there, which also serves the terminal.
  const names = process.platform === 'linux' ? ['application', 'edit'] as const : ['application'] as const
  const marks = {
    application: '<path d="M4 5l8 14 8-14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  }
  const buttons = names.map((name, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.setAttribute('role', 'menuitem')
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', 'false')
    button.tabIndex = index === 0 ? 0 : -1
    button.insertAdjacentHTML('beforeend', `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">${marks[name]}</svg>`)
    button.addEventListener('pointerdown', (event) => { event.preventDefault() })
    button.addEventListener('mousedown', (event) => { event.preventDefault() })
    const open = async (): Promise<void> => {
      if (button.getAttribute('aria-expanded') === 'true') return
      const rect = button.getBoundingClientRect()
      button.setAttribute('aria-expanded', 'true')
      if (document.activeElement === host) restoreEditor()
      const popup = name === 'edit' && focusedTerminal() ? 'terminal' : name
      try { await ipcRenderer.invoke(DESKTOP_IPC.windowsMenu, popup, rect.left, rect.bottom) }
      catch (error) { console.error('Desktop caption menu failed', error) }
      finally { button.setAttribute('aria-expanded', 'false') }
    }
    // Enter and Space reach here as the native button click.
    button.addEventListener('click', () => { void open() })
    button.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        void open()
      } else if (names.length > 1 && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault()
        const next = buttons[(index + 1) % buttons.length]
        button.tabIndex = -1
        if (next === undefined) return
        next.tabIndex = 0
        next.focus()
      }
    })
    return button
  })
  bar.append(...buttons)
  shadow.append(style, bar)
  const mount = (): void => {
    // AppFrame owns this seat; boot readiness alone precedes the rendered application.
    if (document.querySelector('[data-shell-overlay]') === null) return
    document.body.append(host)
    observer.disconnect()
  }
  const observer = new MutationObserver(mount)
  observer.observe(document.body, { childList: true, subtree: true })
  mount()
  const update = (): void => {
    const { messages } = resolveDesktopLocale(document.documentElement.lang)
    bar.setAttribute('aria-label', messages.menuBar)
    for (const [index, button] of buttons.entries()) {
      const label = index === 0 ? messages.application : messages.edit
      button.setAttribute('aria-label', label)
      button.title = label
    }
  }
  update()
  return {
    update,
    dispose: () => {
      observer.disconnect()
      if (process.platform === 'linux') ipcRenderer.off(DESKTOP_IPC.terminalSelectAll, selectAll)
      document.removeEventListener('focusout', rememberEditor, true)
      host.remove()
    },
  }
}
