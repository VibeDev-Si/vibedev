/**
 * A real refused grant on Windows, through the real LocalSandboxProvider and pwsh executor: a workspace whose
 * protected DACL gives the current user Modify only (no WRITE_OWNER; ownership keeps WRITE_DAC for the repair and the
 * cleanup) fails a `workspace-write` command with `SANDBOX_GRANT_DENIED`, and the same command runs once the user has
 * Full Control. Self-skips off Windows and without pwsh.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local'
import { LocalSandboxProvider, SANDBOX_GRANT_DENIED, SandboxGrantDeniedError } from '@deepseek-ai/dsh-sandbox-local'
import { aclGrantDeniedGuidance } from '@deepseek-ai/dsh-sandbox-windows-acl'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { SandboxPwshExecutor } from '../src/index.ts'

function pwshAvailable(): boolean {
  return spawnSync(resolvePwshPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$true'], { encoding: 'utf8' }).status === 0
}

/** The current user's SID, which icacls accepts as `*<SID>` whatever the account's domain. */
function currentUserSid(): string {
  const result = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  const sid = /"(S-1-[\d-]+)"\s*$/u.exec(result.stdout)?.[1]
  if (sid === undefined) throw new Error(`whoami /user printed no SID: ${result.stdout}${result.stderr}`)
  return sid
}

/** Run icacls, failing the test when it does not succeed. */
function icacls(...args: string[]): void {
  const result = spawnSync('icacls', args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`icacls ${args.join(' ')} failed: ${result.stdout}${result.stderr}`)
}

describe.skipIf(process.platform !== 'win32' || !pwshAvailable())('a workspace the user may only modify (real Windows ACLs)', () => {
  let workspace!: string
  let ctx!: Context
  let executor!: SandboxPwshExecutor

  beforeAll(async () => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pwsh-grant-denied-acl-')))
    icacls(workspace, '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)M`)
    ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(LocalSandboxProvider, {})
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(SandboxPwshExecutor, {})
    executor = ctx.shell as SandboxPwshExecutor
  })

  afterAll(async () => {
    // Disposal revokes the private temp grant and removes its directory; the owner can always delete the workspace.
    await ctx.fiber.dispose()
    rmSync(workspace, { recursive: true, force: true })
  })

  it('fails with SANDBOX_GRANT_DENIED and the remedies, then runs once the user has Full Control', async () => {
    const marker = join(workspace, 'written.txt')
    const run = () => executor.execute(executor.resolve({
      command: `Set-Content -LiteralPath '${marker}' -Value ok`,
      sandboxPolicy: { mode: 'workspace-write', workspaceRoot: workspace, sessionId: SessionId('grant-denied-acl') },
    }))

    const refused = await run().then(() => undefined, (error: unknown) => error)
    expect(refused).toBeInstanceOf(SandboxGrantDeniedError)
    expect(refused).toMatchObject({ code: SANDBOX_GRANT_DENIED, message: aclGrantDeniedGuidance({ kind: 'workspace', path: workspace }) })
    expect((refused as Error).message).toContain(`icacls "${workspace}" /grant "%USERNAME%:(OI)(CI)F" /T`)
    expect(existsSync(marker)).toBe(false)

    icacls(workspace, '/grant', `*${currentUserSid()}:(OI)(CI)F`, '/T')
    const result = await (await run()).result()
    expect(result.exitCode, `stderr: ${result.stderr.text}`).toBe(0)
    expect(readFileSync(marker, 'utf8').trim()).toBe('ok')
  }, 60_000)
})
