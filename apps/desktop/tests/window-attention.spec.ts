/** Taskbar flashing needs of a window, by source. */
import { describe, expect, it, vi } from 'vitest'
import { WindowAttention } from '../src/window-attention.ts'

describe('window attention', () => {
  it('keeps flashing while any source needs it', () => {
    const window = { flashFrame: vi.fn(), isDestroyed: () => false }
    const attention = new WindowAttention()
    attention.set(window, 'update', true)
    attention.set(window, 'messages', true)
    // New chat messages are read: the waiting update still flashes.
    attention.set(window, 'messages', false)
    expect(window.flashFrame.mock.calls).toEqual([[true], [true]])
    attention.set(window, 'update', false)
    expect(window.flashFrame).toHaveBeenLastCalledWith(false)
    // Withdrawing a need nobody registered changes nothing.
    attention.set(window, 'messages', false)
    expect(window.flashFrame).toHaveBeenCalledTimes(3)
  })

  it('leaves a destroyed window alone', () => {
    const window = { flashFrame: vi.fn(), isDestroyed: () => true }
    new WindowAttention().set(window, 'messages', true)
    expect(window.flashFrame).not.toHaveBeenCalled()
  })
})
