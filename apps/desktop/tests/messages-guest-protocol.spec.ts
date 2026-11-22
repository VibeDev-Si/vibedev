// @vitest-environment jsdom
/** The guest preload's link watcher: only the person's own clicks on links are reported. */
import { describe, expect, it, vi } from 'vitest'
import { watchChatLinkClicks } from '../src/messages-guest-protocol.ts'

/** The watcher's listeners, registered on a stand-in window; events can then be passed as the browser delivers them. */
function watcher() {
  const listeners = new Map<string, (event: Event) => void>()
  const target = { addEventListener: vi.fn((type: string, listener: (event: Event) => void, capture?: boolean) => {
    expect(capture).toBe(true)
    listeners.set(type, listener)
  }) }
  const send = vi.fn()
  watchChatLinkClicks(target, send)
  /** jsdom's events cannot be marked trusted; the watcher reads only these fields. */
  const deliver = (type: 'click' | 'auxclick', element: Element, isTrusted = true, button = 0) => {
    listeners.get(type)!({ type, target: element, isTrusted, button } as unknown as Event)
  }
  return { send, deliver }
}

describe('link watcher', () => {
  it('reports trusted clicks and middle clicks on HTTP(S) links, in the capture phase', () => {
    document.body.innerHTML = '<a id="docs" href="https://docs.example.net/guide"><span id="inner">guide</span></a>'
      + '<a id="script" href="javascript:alert(1)">x</a><p id="text">plain</p>'
    const { send, deliver } = watcher()
    deliver('click', document.getElementById('inner')!)
    expect(send).toHaveBeenCalledExactlyOnceWith('https://docs.example.net/guide')
    deliver('auxclick', document.getElementById('docs')!, true, 1)
    expect(send).toHaveBeenCalledTimes(2)
    // A right click, a script link and a click outside links report nothing.
    deliver('auxclick', document.getElementById('docs')!, true, 2)
    deliver('click', document.getElementById('script')!)
    deliver('click', document.getElementById('text')!)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('ignores clicks a script makes up', () => {
    document.body.innerHTML = '<a id="docs" href="https://docs.example.net/guide">guide</a>'
    const { send, deliver } = watcher()
    deliver('click', document.getElementById('docs')!, false)
    expect(send).not.toHaveBeenCalled()
    // A real dispatched event is untrusted in the browser and in jsdom alike.
    const event = new MouseEvent('click', { bubbles: true })
    expect(event.isTrusted).toBe(false)
  })
})
