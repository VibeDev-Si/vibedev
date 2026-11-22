// @vitest-environment jsdom
/** The guest preload's link watcher: only the person's own clicks on links are reported. */
import { describe, expect, it, vi } from 'vitest'
import { watchChatClicks } from '../src/messages-guest-protocol.ts'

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
