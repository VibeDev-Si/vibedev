/**
 * The confinement runner's console step, taken before it builds the restricted token or spawns. The confined child is
 * created without console flags, so it shares the runner's console when the runner has one. Otherwise Windows has to
 * create a console for the restricted, Low-integrity child, and some releases refuse (observed on Windows 11 build
 * 28000; Windows 10 build 19045 allows it): the child then ends with STATUS_DLL_INIT_FAILED before its own code runs.
 * A runner without a console is the Desktop case: the Desktop Host is the app's own GUI-subsystem executable running
 * as Node, and it starts the runner with that executable.
 *
 * Without a console, the runner creates a windowless one with AllocConsoleWithOptions where kernel32 exports it
 * (Windows 11 24H2, build 26100, and later) and keeps its standard handles, so the child still writes to the runner's
 * pipes. On earlier releases the runner changes nothing and the child creates its own console, as before; AllocConsole
 * would open a visible window. The new console keeps the code pages Windows gives it.
 * @module @deepseek-ai/dsh-sandbox-windows-acl/console
 */

import { Win32Error } from '@deepseek-ai/dsh-win32-process'

import type { Win32Bindings } from './ffi.ts'
import * as abi from './win32-abi.ts'

/** Where the confined child gets its console. */
export type RunnerConsole =
  /** The runner has a console, from its start or attached from its parent; the child shares it. */
  | 'inherited'
  /** The runner had none and created a windowless console with AllocConsoleWithOptions; the child shares it. */
  | 'allocated'
  /** The runner has none and kernel32 lacks AllocConsoleWithOptions; the child creates its own console. */
  | 'none'

/** The calls {@link prepareRunnerConsole} makes. */
export type RunnerConsoleBindings = Pick<
  Win32Bindings,
  'getConsoleCP' | 'getStdHandle' | 'setStdHandle' | 'allocConsoleWithOptions' | 'setConsoleCtrlHandler' | 'getLastError'
>

/** AllocConsoleWithOptions failed or left the runner without a console; the runner spawns nothing. */
export class ConsoleAllocationError extends /* plain-error: the runner prints the message and exits 127 */ Error {
  /** The HRESULT AllocConsoleWithOptions returned. */
  readonly hresult: number
  /** The ALLOC_CONSOLE_RESULT it reported. */
  readonly result: number

  /**
   * @param hresult - the HRESULT AllocConsoleWithOptions returned.
   * @param result - the ALLOC_CONSOLE_RESULT it reported.
   */
  constructor(hresult: number, result: number) {
    super('AllocConsoleWithOptions left the sandbox runner without a console to share with the restricted process '
      + `(HRESULT 0x${(hresult >>> 0).toString(16).toUpperCase().padStart(8, '0')}, result ${result})`)
    this.name = 'ConsoleAllocationError'
    this.hresult = hresult
    this.result = result
  }
}

const STANDARD_HANDLES = [
  [abi.STD_INPUT_HANDLE, 'stdin'],
  [abi.STD_OUTPUT_HANDLE, 'stdout'],
  [abi.STD_ERROR_HANDLE, 'stderr'],
] as const

/**
 * Give the confined child a console to share, then make the runner ignore CTRL+C. Allocating a console resets this
 * process's CTRL+C handling, so the handler is registered last. Fail-closed: every failure throws before the runner
 * spawns anything; an allocation failure is reported after the standard handles are restored.
 * @param api - the binding table.
 * @returns where the confined child gets its console.
 */
export function prepareRunnerConsole(api: RunnerConsoleBindings): RunnerConsole {
  const source = api.getConsoleCP() === 0 ? allocateConsole(api) : 'inherited'
  // The confined child handles its own CTRL+C; the runner must survive it to revoke grants and mirror the exit code.
  if (api.setConsoleCtrlHandler(null, 1) === 0) {
    throw new Win32Error('SetConsoleCtrlHandler', api.getLastError(), 'ignore CTRL+C')
  }
  return source
}

/** Create a windowless console without giving up the runner's standard handles. */
function allocateConsole(api: RunnerConsoleBindings): RunnerConsole {
  const allocConsoleWithOptions = api.allocConsoleWithOptions
  if (allocConsoleWithOptions === undefined) return 'none'
  const saved = STANDARD_HANDLES.map(([selector, label]) => ({ selector, label, handle: api.getStdHandle(selector) }))
  const options = Buffer.alloc(abi.ALLOC_CONSOLE_OPTIONS_SIZE)
  options.writeUInt32LE(abi.ALLOC_CONSOLE_MODE_NO_WINDOW, 0)
  options.writeUInt32LE(1, 4) // useShowWindow: TRUE
  options.writeUInt16LE(abi.SW_HIDE, 8)
  const result = Buffer.alloc(4)
  const hresult = allocConsoleWithOptions(options, result)
  // A new console replaces the standard handles; the child must inherit the runner's own pipes instead.
  for (const { selector, label, handle } of saved) {
    if (api.setStdHandle(selector, handle) === 0) {
      throw new Win32Error('SetStdHandle', api.getLastError(), `restore ${label} after AllocConsoleWithOptions`)
    }
  }
  const outcome = result.readUInt32LE(0)
  if (hresult < 0 || api.getConsoleCP() === 0) throw new ConsoleAllocationError(hresult, outcome)
  return outcome === abi.ALLOC_CONSOLE_RESULT_EXISTING_CONSOLE ? 'inherited' : 'allocated'
}
