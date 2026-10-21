/**
 * The runner's console step with stub bindings: a runner with a console changes nothing; one without a console creates
 * a windowless console where AllocConsoleWithOptions exists and keeps its three standard handles exactly; without the
 * export it leaves the child to create its own console; every failure throws before the runner spawns anything. CTRL+C
 * handling is registered after any allocation. Also the lookup that binds AllocConsoleWithOptions only where kernel32
 * exports it. Pure stubs, so these run on every platform; console-less-runner.spec.ts runs the real calls.
 */

import { release } from 'node:os'
import { describe, expect, it, vi } from 'vitest'

import { Win32Error } from '@deepseek-ai/dsh-win32-process'
import { ConsoleAllocationError, prepareRunnerConsole } from '../src/console.ts'
import type { RunnerConsoleBindings } from '../src/console.ts'
import { bindOptionalKernel32Export, win32Sync } from '../src/ffi.ts'
import type { NativePtr } from '../src/ffi.ts'
import * as abi from '../src/win32-abi.ts'

/** ALLOC_CONSOLE_RESULT values the runner does not name. */
const NO_CONSOLE = 0
const NEW_CONSOLE = 1
/** The runner's inherited pipes, by standard-handle selector. */
const PIPES = new Map<number, bigint>([[-10, 0x100n], [-11, 0x104n], [-12, 0x108n]])
/** The console handles a new console installs in their place. */
const CONSOLE_HANDLES = new Map<number, bigint>([[-10, 0x50n], [-11, 0x54n], [-12, 0x58n]])

type Allocate = (options: Buffer, result: Buffer) => number

/** An allocation that reports `outcome` and returns `hresult`. */
function allocation(outcome: number, hresult = 0): Allocate {
  return (_options, result) => {
    result.writeUInt32LE(outcome, 0)
    return hresult
  }
}

/** Stub bindings recording every call in order; the process has a console once `consoleCP` is non-zero. */
function bindings(options: {
  consoleCP?: number
  allocate?: Allocate | null
  consoleAfterAllocation?: boolean
  failing?: 'setStdHandle' | 'setConsoleCtrlHandler'
} = {}) {
  const calls: string[] = []
  const handles = new Map(PIPES)
  let consoleCP = options.consoleCP ?? 0
  const allocate = options.allocate === null ? undefined : options.allocate ?? allocation(NEW_CONSOLE)
  const api: RunnerConsoleBindings = {
    getConsoleCP: vi.fn(() => {
      calls.push('getConsoleCP')
      return consoleCP
    }),
    getStdHandle: vi.fn((selector: number) => {
      calls.push(`getStdHandle(${selector})`)
      return handles.get(selector) as NativePtr
    }),
    setStdHandle: vi.fn((selector: number, handle: NativePtr) => {
      calls.push(`setStdHandle(${selector}, ${String(handle)})`)
      if (options.failing === 'setStdHandle') return 0
      handles.set(selector, handle)
      return 1
    }),
    allocConsoleWithOptions: allocate === undefined ? undefined : vi.fn((allocOptions: Buffer, result: Buffer) => {
      calls.push('AllocConsoleWithOptions')
      // A new console replaces the standard handles.
      for (const [selector, handle] of CONSOLE_HANDLES) handles.set(selector, handle)
      if (options.consoleAfterAllocation !== false) consoleCP = 437
      return allocate(allocOptions, result)
    }),
    setConsoleCtrlHandler: vi.fn(() => {
      calls.push('setConsoleCtrlHandler')
      return options.failing === 'setConsoleCtrlHandler' ? 0 : 1
    }),
    getLastError: vi.fn(() => 6),
  }
  return { api, calls, handles }
}

/** The error prepareRunnerConsole throws. */
function thrown(api: RunnerConsoleBindings): unknown {
  try {
    prepareRunnerConsole(api)
  } catch (error) {
    return error
  }
  throw new Error('prepareRunnerConsole did not throw')
}

describe('prepareRunnerConsole', () => {
  it('changes nothing for a runner started with a console and only ignores CTRL+C', () => {
    const { api, calls } = bindings({ consoleCP: 936 })
    expect(prepareRunnerConsole(api)).toBe('inherited')
    expect(calls).toEqual(['getConsoleCP', 'setConsoleCtrlHandler'])
    expect(api.setConsoleCtrlHandler).toHaveBeenCalledWith(null, 1)
  })

  it('creates a windowless console, restores the three standard handles exactly, then ignores CTRL+C', () => {
    const { api, calls, handles } = bindings()
    expect(prepareRunnerConsole(api)).toBe('allocated')
    expect(calls).toEqual([
      'getConsoleCP',
      'getStdHandle(-10)', 'getStdHandle(-11)', 'getStdHandle(-12)',
      'AllocConsoleWithOptions',
      'setStdHandle(-10, 256)', 'setStdHandle(-11, 260)', 'setStdHandle(-12, 264)',
      'getConsoleCP',
      // Allocating a console resets CTRL+C handling, so the handler comes last.
      'setConsoleCtrlHandler',
    ])
    expect(handles).toEqual(PIPES)
  })

  it('asks for a console without a window, hidden through the show-window override', () => {
    const { api } = bindings()
    prepareRunnerConsole(api)
    const [options] = vi.mocked(api.allocConsoleWithOptions as Allocate).mock.calls[0] ?? []
    expect(options?.length).toBe(abi.ALLOC_CONSOLE_OPTIONS_SIZE)
    expect(options?.readUInt32LE(0)).toBe(abi.ALLOC_CONSOLE_MODE_NO_WINDOW)
    expect(options?.readUInt32LE(4)).toBe(1) // useShowWindow TRUE
    expect(options?.readUInt16LE(8)).toBe(abi.SW_HIDE)
  })

  it('leaves the child to create its own console where kernel32 lacks AllocConsoleWithOptions', () => {
    const { api, calls } = bindings({ allocate: null })
    expect(prepareRunnerConsole(api)).toBe('none')
    expect(calls).toEqual(['getConsoleCP', 'setConsoleCtrlHandler'])
  })

  it('reports a console attached from the parent as inherited, with the standard handles restored', () => {
    const { api, handles } = bindings({ allocate: allocation(abi.ALLOC_CONSOLE_RESULT_EXISTING_CONSOLE) })
    expect(prepareRunnerConsole(api)).toBe('inherited')
    expect(handles).toEqual(PIPES)
    expect(api.setConsoleCtrlHandler).toHaveBeenCalledOnce()
  })

  it('fails closed with the HRESULT after restoring the standard handles, before ignoring CTRL+C', () => {
    const { api, calls, handles } = bindings({ allocate: allocation(NO_CONSOLE, -2147024891) }) // E_ACCESSDENIED
    const error = thrown(api)
    expect(error).toBeInstanceOf(ConsoleAllocationError)
    expect(error).toMatchObject({
      hresult: -2147024891,
      result: NO_CONSOLE,
      message: 'AllocConsoleWithOptions left the sandbox runner without a console to share with the restricted process '
        + '(HRESULT 0x80070005, result 0)',
    })
    expect(handles).toEqual(PIPES)
    expect(calls).not.toContain('setConsoleCtrlHandler')
  })

  it('fails closed when the call succeeds but the runner still has no console', () => {
    const { api, handles } = bindings({ allocate: allocation(NO_CONSOLE), consoleAfterAllocation: false })
    expect(thrown(api)).toMatchObject({ name: 'ConsoleAllocationError', hresult: 0, result: NO_CONSOLE })
    expect(handles).toEqual(PIPES)
    expect(api.setConsoleCtrlHandler).not.toHaveBeenCalled()
  })

  it('fails closed with the Win32 error when a standard handle cannot be restored', () => {
    const { api } = bindings({ failing: 'setStdHandle' })
    const error = thrown(api)
    expect(error).toBeInstanceOf(Win32Error)
    expect(error).toMatchObject({ api: 'SetStdHandle', win32Code: 6, message: 'SetStdHandle failed (Win32 6): restore stdin after AllocConsoleWithOptions' })
    expect(api.setConsoleCtrlHandler).not.toHaveBeenCalled()
  })

  it.each([936, 0])('reports a failed SetConsoleCtrlHandler as its Win32 error (console code page %s)', (consoleCP) => {
    const { api } = bindings({ consoleCP, failing: 'setConsoleCtrlHandler' })
    const error = thrown(api)
    expect(error).toBeInstanceOf(Win32Error)
    expect(error).toMatchObject({ api: 'SetConsoleCtrlHandler', win32Code: 6, message: 'SetConsoleCtrlHandler failed (Win32 6): ignore CTRL+C' })
  })
})

describe('bindOptionalKernel32Export', () => {
  type Context = Parameters<typeof bindOptionalKernel32Export>[0]

  /** A binder whose GetProcAddress answers `address` for every name. */
  function binder(address: bigint | null) {
    const exported = (): number => 0
    const getModuleHandleW = vi.fn(() => 7n)
    const getProcAddress = vi.fn(() => address)
    const bind = vi.fn((_library: unknown, name: string): unknown => {
      if (name === 'GetModuleHandleW') return getModuleHandleW
      if (name === 'GetProcAddress') return getProcAddress
      return exported
    })
    const context: Context = { kernel32: {} as Context['kernel32'], bind }
    return { context, bind, exported, getModuleHandleW, getProcAddress }
  }

  it('binds an export kernel32 has, after looking its name up in kernel32', () => {
    const { context, bind, exported, getModuleHandleW, getProcAddress } = binder(42n)
    expect(bindOptionalKernel32Export(context, 'AllocConsoleWithOptions', 'int32', [])).toBe(exported)
    expect(bind.mock.calls.map(([, name]) => name)).toEqual(['GetModuleHandleW', 'GetProcAddress', 'AllocConsoleWithOptions'])
    expect(bind).toHaveBeenLastCalledWith(context.kernel32, 'AllocConsoleWithOptions', 'int32', [])
    expect(getModuleHandleW).toHaveBeenCalledWith('kernel32.dll')
    expect(getProcAddress).toHaveBeenCalledWith(7n, 'AllocConsoleWithOptions')
  })

  it.each([null, 0n])('leaves an export kernel32 lacks unbound (address %s)', (address) => {
    const { context, bind } = binder(address)
    expect(bindOptionalKernel32Export(context, 'AllocConsoleWithOptions', 'int32', [])).toBeUndefined()
    expect(bind.mock.calls.map(([, name]) => name)).toEqual(['GetModuleHandleW', 'GetProcAddress'])
  })

  it.skipIf(process.platform !== 'win32')('loads the real table, with AllocConsoleWithOptions only from build 26100', () => {
    // Koffi throws for an export the DLL lacks; the table must still load on earlier releases.
    const build = Number(release().split('.')[2])
    expect(typeof win32Sync().allocConsoleWithOptions).toBe(build >= 26100 ? 'function' : 'undefined')
    expect(win32Sync().getConsoleCP()).toBeTypeOf('number')
  })
})
