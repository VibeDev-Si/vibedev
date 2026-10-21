/**
 * The runner's hint about a confined process that ended with STATUS_DLL_INIT_FAILED: pinned verbatim, absent for every
 * other exit code, and never read by the seam as a runner failure or a sandbox denial. The rules come from the REAL
 * LocalSandboxProvider.confine() on the win32 chain. Pure, so these run on every platform; runner.spec.ts and
 * console-less-runner.spec.ts produce the exit status with real processes.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { classifyRunnerFailure, matchesSignature } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'

import type { RunnerConsole } from '../src/console.ts'
import { CHILD_EXIT_HINT_PREFIX, childExitHint } from '../src/runner-failure.ts'
import { STATUS_DLL_INIT_FAILED } from '../src/win32-abi.ts'

const CONSOLES: readonly RunnerConsole[] = ['inherited', 'allocated', 'none']

describe('childExitHint', () => {
  it('words STATUS_DLL_INIT_FAILED as one line: what ended, why, the approval-gated workaround and what to report', () => {
    expect(childExitHint(0xC0000142, { console: 'none', windowsRelease: '10.0.19045' })).toBe(
      'windows-acl-run hint: a process in the sandbox ended with STATUS_DLL_INIT_FAILED (0xC0000142); under the '
      + 'sandbox\'s restricted token this usually means a console program could not get a console. Runner console: none '
      + '(the runner had no console and this Windows release lacks AllocConsoleWithOptions, so the process had to create '
      + 'its own); Windows 10.0.19045. As a temporary workaround, and only with the user\'s approval, pass '
      + 'sandbox_permissions "danger-full-access" and a justification on that one pwsh or bash call, or switch the '
      + 'session to full access. Ask the user to report this, quoting this line.',
    )
  })

  it.each([
    ['inherited', 'inherited (the runner shared the console it got from its parent)'],
    ['allocated', 'allocated (the runner created a windowless console and shared it)'],
  ] as const)('names a console that was %s and the Windows version', (console, source) => {
    const hint = childExitHint(STATUS_DLL_INIT_FAILED, { console, windowsRelease: '10.0.28000' })
    expect(hint).toContain(`Runner console: ${source}; Windows 10.0.28000.`)
    expect(hint?.startsWith(CHILD_EXIT_HINT_PREFIX)).toBe(true)
    expect(hint).not.toMatch(/[\r\n]/u)
  })

  it.each([0, 1, 3, 127, 0xC0000005, 0xC000013A, 0xC0000135])('adds nothing to exit code %s', (exitCode) => {
    for (const console of CONSOLES) expect(childExitHint(exitCode, { console, windowsRelease: '10.0.28000' })).toBeUndefined()
  })
})

describe('the hint beside the seam rules of the win32 chain', () => {
  async function windowsAclRules() {
    const ctx = new Context()
    await ctx.plugin(LocalSandboxProvider, {})
    const sandbox = ctx.sandbox as LocalSandboxProvider
    sandbox.internals = { platform: 'win32', windowsAclRunnerArgs: ['node', 'windows-acl-runner.js'] }
    const confined = await sandbox.confine(['pwsh', '-Command', 'x'], { mode: 'workspace-write', workspaceRoot: '/ws' })
    await ctx.fiber.dispose()
    return confined
  }

  it.each(CONSOLES)('is neither a runner failure nor a denial (console %s)', async (console) => {
    const { runnerFailureRules, denialSignatures } = await windowsAclRules()
    const hint = childExitHint(STATUS_DLL_INIT_FAILED, { console, windowsRelease: '10.0.28000' }) ?? ''
    const stderr = `program output\n${hint}\n`
    expect(classifyRunnerFailure(STATUS_DLL_INIT_FAILED, stderr, runnerFailureRules)).toBeUndefined()
    // Even under the runner-failure exit code, the line itself carries no runner-failure signature.
    expect(classifyRunnerFailure(127, stderr, runnerFailureRules)).toBeUndefined()
    expect(matchesSignature(STATUS_DLL_INIT_FAILED, stderr, denialSignatures)).toBe(false)
  })
})
