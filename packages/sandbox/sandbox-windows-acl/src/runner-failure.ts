/**
 * The runner's hint about a confined process that ended with STATUS_DLL_INIT_FAILED (0xC0000142). The runner mirrors
 * that exit code like any other and adds one stderr line after the process's own output. The line starts with
 * {@link CHILD_EXIT_HINT_PREFIX}, not with the runner-failure signature `windows-acl-run: `, and its exit code is not
 * the runner-failure exit 127, so the sandbox seam keeps reporting the run as the command's own result.
 * @module @deepseek-ai/dsh-sandbox-windows-acl/runner-failure
 */

import type { RunnerConsole } from './console.ts'
import { STATUS_DLL_INIT_FAILED } from './win32-abi.ts'

/** How the hint line starts. */
export const CHILD_EXIT_HINT_PREFIX = 'windows-acl-run hint: '

/** The facts the hint states besides the exit code. */
export interface ChildExitHintFacts {
  /** Where the confined process got its console. */
  readonly console: RunnerConsole
  /** The Windows version, as `os.release()` reports it. */
  readonly windowsRelease: string
}

const CONSOLE_SOURCES: Readonly<Record<RunnerConsole, string>> = {
  inherited: 'inherited (the runner shared the console it got from its parent)',
  allocated: 'allocated (the runner created a windowless console and shared it)',
  none: 'none (the runner had no console and this Windows release lacks AllocConsoleWithOptions, so the process had to create its own)',
}

/**
 * Word the hint line for a confined process's exit code. The model reads it in the command's output and explains it
 * to the user; it is one line.
 * @param exitCode - the confined process's exit code, which the runner mirrors.
 * @param facts - where the process got its console, and the Windows version.
 * @returns the line, without a line break, for STATUS_DLL_INIT_FAILED; undefined for every other exit code.
 */
export function childExitHint(exitCode: number, facts: ChildExitHintFacts): string | undefined {
  if (exitCode !== STATUS_DLL_INIT_FAILED) return undefined
  return [
    `${CHILD_EXIT_HINT_PREFIX}a process in the sandbox ended with STATUS_DLL_INIT_FAILED (0xC0000142);`,
    'under the sandbox\'s restricted token this usually means a console program could not get a console.',
    `Runner console: ${CONSOLE_SOURCES[facts.console]}; Windows ${facts.windowsRelease}.`,
    'As a temporary workaround, and only with the user\'s approval, pass sandbox_permissions "danger-full-access"',
    'and a justification on that one pwsh or bash call, or switch the session to full access.',
    'Ask the user to report this, quoting this line.',
  ].join(' ')
}
