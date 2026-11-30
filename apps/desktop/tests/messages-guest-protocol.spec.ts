// @vitest-environment jsdom
/** The guest preload's link watcher (only the person's own clicks on links are reported) and its selection menus. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { MESSAGES_GUEST_WITHHELD } from '../src/messages-guest.ts'
import { watchChatClicks, yieldSelectionMenus } from '../src/messages-guest-protocol.ts'

/** The watcher's listeners, registered on a stand-in window; events can then be passed as the browser delivers them. */
function watcher() {
  const listeners = new Map<string, (event: Event) => void>()
  const target = { addEventListener: vi.fn((type: string, listener: (event: Event) => void, capture?: boolean) => {
    expect(capture).toBe(true)
    listeners.set(type, listener)
  }) }
  const clicked = vi.fn()
  const link = vi.fn()
  watchChatClicks(target, { clicked, link })
  /** jsdom's events cannot be marked trusted; the watcher reads only these fields. */
  const deliver = (type: 'click' | 'auxclick', element: Element, isTrusted = true, button = 0) => {
    listeners.get(type)!({ type, target: element, isTrusted, button } as unknown as Event)
  }
  return { clicked, link, deliver }
}

describe('click watcher', () => {
  it('reports every trusted click in the document, and the address of HTTP(S) links, in the capture phase', () => {
    document.body.innerHTML = '<a id="docs" href="https://docs.example.net/guide"><span id="inner">guide</span></a>'
      + '<a id="script" href="javascript:alert(1)">x</a><button id="download">Download</button><p id="text">plain</p>'
    const { clicked, link, deliver } = watcher()
    deliver('click', document.getElementById('inner')!)
    expect(link).toHaveBeenCalledExactlyOnceWith('https://docs.example.net/guide')
    expect(clicked).toHaveBeenCalledTimes(1)
    deliver('auxclick', document.getElementById('docs')!, true, 1)
    expect(link).toHaveBeenCalledTimes(2)
    // Any other click counts as a click in the document, with no address: an attachment's download button, plain text.
    deliver('click', document.getElementById('download')!)
    deliver('click', document.getElementById('text')!)
    deliver('click', document.getElementById('script')!)
    expect(clicked).toHaveBeenCalledTimes(5)
    expect(link).toHaveBeenCalledTimes(2)
    // A right click is no click, and neither is a click on a frame or plugin element itself.
    deliver('auxclick', document.getElementById('docs')!, true, 2)
    document.body.insertAdjacentHTML('beforeend', '<iframe id="embed"></iframe><object id="plugin"></object>')
    deliver('click', document.getElementById('embed')!)
    deliver('click', document.getElementById('plugin')!)
    expect(clicked).toHaveBeenCalledTimes(5)
  })

  it('ignores clicks a script makes up', () => {
    document.body.innerHTML = '<a id="docs" href="https://docs.example.net/guide">guide</a>'
    const { clicked, link, deliver } = watcher()
    deliver('click', document.getElementById('docs')!, false)
    expect(clicked).not.toHaveBeenCalled()
    expect(link).not.toHaveBeenCalled()
    // A real dispatched event is untrusted in the browser and in jsdom alike.
    expect(new MouseEvent('click', { bubbles: true }).isTrusted).toBe(false)
  })
})

describe('right-click on a selection', () => {
  type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number }
  const rect = (left: number, top: number, width: number, height: number): Rect =>
    ({ left, top, right: left + width, bottom: top + height, width, height })
  /**
   * A window's capture listeners for `contextmenu`, called in registration order as the browser does, until one stops the
   * event; the selection is a stand-in, since jsdom lays nothing out. Its text is a spy: the listener must not read it.
   */
  function page(ranges: Rect[][], collapsed = false) {
    const listeners: Array<(event: Event) => void> = []
    const text = vi.fn(() => 'selected text')
    const selection = { isCollapsed: collapsed, rangeCount: ranges.length, toString: text,
      getRangeAt: (index: number) => ({ getClientRects: () => ranges[index] ?? [] }) }
    const window = {
      addEventListener: vi.fn((type: string, listener: (event: Event) => void, capture?: boolean) => {
        expect([type, capture]).toEqual(['contextmenu', true])
        listeners.push(listener)
      }),
      getSelection: () => selection as unknown as Selection,
    }
    yieldSelectionMenus(window)
    // Element's own handler, which the page registers later.
    const elementMenu = vi.fn()
    window.addEventListener('contextmenu', elementMenu, true)
    const rightClick = (target: Node, x: number, y: number, isTrusted = true) => {
      let stopped = false
      const event = { type: 'contextmenu', isTrusted, clientX: x, clientY: y, target, composedPath: () => [target],
        stopImmediatePropagation: vi.fn(() => { stopped = true }), preventDefault: vi.fn() }
      for (const listener of listeners) {
        listener(event as Partial<MouseEvent> as MouseEvent)
        if (stopped) break
      }
      return event
    }
    return { rightClick, elementMenu, text }
  }

  it('lets the browser menu open for a right-click on the selection, before any listener the page adds later', () => {
    document.body.innerHTML = '<div class="mx_EventTile_body" id="message">早上好，明天下午三点开会</div>'
    const message = document.getElementById('message')!
    const f = page([[rect(100, 200, 180, 20)]])
    const event = f.rightClick(message, 150, 210)
    expect(event.stopImmediatePropagation).toHaveBeenCalledOnce()
    expect(f.elementMenu).not.toHaveBeenCalled()
    // The browser's menu is the default action: left alone. And the selected text is never read.
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(f.text).not.toHaveBeenCalled()
    // A text node's parent decides, as for the element itself.
    f.rightClick(message.firstChild!, 279, 219)
    expect(f.elementMenu).not.toHaveBeenCalled()
  })

  it('finds the point in any rect of any range, as a selection over several lines or ranges has', () => {
    document.body.innerHTML = '<p id="text">line one line two</p>'
    const text = document.getElementById('text')!
    const f = page([[rect(0, 0, 50, 10), rect(0, 12, 30, 10)], [rect(200, 100, 40, 10)]])
    f.rightClick(text, 10, 15)
    f.rightClick(text, 210, 105)
    expect(f.elementMenu).not.toHaveBeenCalled()
  })

  it('leaves the page its menu without a selection, outside it, and for events a script dispatches', () => {
    document.body.innerHTML = '<div class="mx_EventTile_body" id="message">早上好</div>'
    const message = document.getElementById('message')!
    // No selection, or one collapsed to a caret.
    page([]).rightClick(message, 150, 210)
    const caret = page([[rect(100, 200, 180, 20)]], true)
    caret.rightClick(message, 150, 210)
    expect(caret.elementMenu).toHaveBeenCalledOnce()
    // A selection elsewhere on the page: a right-click beside it, just past its edge, or on a zero-size rect.
    const elsewhere = page([[rect(100, 200, 180, 20)], [rect(400, 400, 0, 20)]])
    elsewhere.rightClick(message, 99, 210)
    elsewhere.rightClick(message, 150, 221)
    elsewhere.rightClick(message, 400, 410)
    expect(elsewhere.elementMenu).toHaveBeenCalledTimes(3)
    // A made-up contextmenu, even on the selection.
    const madeUp = page([[rect(100, 200, 180, 20)]])
    const event = madeUp.rightClick(message, 150, 210, false)
    expect(event.stopImmediatePropagation).not.toHaveBeenCalled()
    expect(madeUp.elementMenu).toHaveBeenCalledOnce()
  })

  it('leaves links, images, frames, editable fields and shadow trees alone, even inside the selection', () => {
    document.body.innerHTML = '<a id="link" href="https://example.net/"><span id="inside">a link</span></a><img id="image" alt="">'
      + '<iframe id="frame"></iframe><div contenteditable="true"><span id="composer">draft</span></div><input id="input">'
      + '<textarea id="area"></textarea><div id="host"></div>'
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<span id="shadowed">inside a shadow tree</span>'
    const f = page([[rect(0, 0, 1000, 1000)]])
    const targets = ['link', 'inside', 'image', 'frame', 'composer', 'input', 'area'].map(id => document.getElementById(id)!)
    for (const target of [...targets, shadow.getElementById('shadowed')!]) f.rightClick(target, 10, 10)
    expect(f.elementMenu).toHaveBeenCalledTimes(targets.length + 1)
  })

  it('runs in the preload\'s isolated world, and the guest guard still keeps context-menu from the <webview> element', () => {
    // jsdom's URL is not Node's: resolve the path from the module's own file URL string.
    const preload = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/preload-messages-guest.ts'), 'utf8')
    expect(preload).toMatch(/^yieldSelectionMenus\(window\)$/mu)
    const mainWorld = /executeInMainWorld\(\{[\s\S]*?\n\}\)/u.exec(preload)?.[0] ?? ''
    expect(mainWorld).not.toContain('yieldSelectionMenus')
    // The selection reaches the shell through Electron's context-menu event only, never the application document.
    expect(MESSAGES_GUEST_WITHHELD).toContain('context-menu')
  })
})
