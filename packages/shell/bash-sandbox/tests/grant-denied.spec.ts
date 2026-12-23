/**
 * A refused windows-acl grant through the bash executor and the real LocalSandboxProvider (its Windows chain): the
 * grant's access-denied refusal fails the command with `SANDBOX_GRANT_DENIED` and its guidance, and any other grant
 * failure reaches the caller unchanged. `AclWriteGrant.add` throws the injected failure; the pwsh executor's suite
 * drives the same refusal from a stub Win32 binding table.
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SandboxBashExecutor } from '@deepseek-ai/dsh-bash-sandbox'
import { AclGrantDeniedError, aclGrantDeniedGuidance } from '@deepseek-ai/dsh-sandbox-windows-acl'
import { LocalSandboxProvider, SandboxGrantDeniedError } from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'

/** The failure the workspace grant throws, built from the path it was asked to grant. */
const grantState = vi.hoisted(() => ({ failure: (path: string): Error => new Error(path) }))

vi.mock('@deepseek-ai/dsh-sandbox-windows-acl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-sandbox-windows-acl')>()
  return {
    ...actual,
    registerAclDiagnosisSkill: vi.fn(),
    AclWriteGrant: { create: () => ({ add: (path: string) => { throw grantState.failure(path) }, dispose: () => undefined }) },
  }
})

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function failure(): Promise<{ workspace: string; error: unknown }> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-bash-grant-denied-')))
  scratch.push(workspace)
  const ctx = new Context()
  try {
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(LocalSandboxProvider, {})
    ;(ctx.sandbox as LocalSandboxProvider).internals = { platform: 'win32', windowsAclRunnerArgs: ['windows-acl-runner'] }
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(SandboxBashExecutor, {})
    const bash = ctx.shell as SandboxBashExecutor
    const spawn = vi.spyOn(ctx.subprocess, 'spawn')
    const error = await bash.execute(bash.resolve({
      command: 'echo never',
      sandboxPolicy: { mode: 'workspace-write', workspaceRoot: workspace, sessionId: SessionId('grant-denied') },
    })).then(() => undefined, (rejection: unknown) => rejection)
    expect(spawn).not.toHaveBeenCalled()
    return { workspace, error }
  } finally {
    await ctx.fiber.dispose()
  }
}

describe('a refused windows-acl grant through the bash executor', () => {
  it('fails the command with SANDBOX_GRANT_DENIED and the guidance when Windows answers access denied', async () => {
    grantState.failure = path => new AclGrantDeniedError(path)
    const { workspace, error } = await failure()
    expect(error).toBeInstanceOf(SandboxGrantDeniedError)
    expect(error).toMatchObject({ code: 'SANDBOX_GRANT_DENIED', message: aclGrantDeniedGuidance({ kind: 'workspace', path: workspace }) })
  })

  it('reports any other grant failure as a preparation failure that carries it', async () => {
    const other = new Error('SetNamedSecurityInfoW failed (Win32 1307): grantWrite(x)')
    grantState.failure = () => other
    expect((await failure()).error).toMatchObject({ name: 'SandboxPreparationError', code: 'SANDBOX_PREPARATION_FAILED', cause: other })
  })
})
