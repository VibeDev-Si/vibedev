/**
 * A refused windows-acl grant through the pwsh executor and the real LocalSandboxProvider. The real `AclWriteGrant`
 * runs against a stub Win32 binding table whose SetNamedSecurityInfoW returns the injected code: ERROR_ACCESS_DENIED
 * fails the command with `SANDBOX_GRANT_DENIED` and its guidance, and any other code reaches the caller unchanged.
 * Pure stubs, so this runs on every platform; `grant-denied-acl.spec.ts` refuses a real grant on Windows.
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import koffi from 'koffi'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { aclGrantDeniedGuidance } from '@deepseek-ai/dsh-sandbox-windows-acl'
import type { NativePtr, Win32Bindings } from '@deepseek-ai/dsh-sandbox-windows-acl/src/ffi.ts'
import { LocalSandboxProvider, SandboxGrantDeniedError } from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { SandboxPwshExecutor } from '../src/index.ts'

const PVOID = koffi.pointer('void')

/** The Win32 code the grant's SetNamedSecurityInfoW apply returns. */
const grantState = vi.hoisted(() => ({ applyResult: 0 }))

/** Every Win32 call one grant and its dispose make; each succeeds except the apply, which returns `applyResult`. */
function stubBindings(): Win32Bindings {
  const api: Partial<Win32Bindings> = {
    convertStringSidToSidW: (_sid: string, slot: NativePtr) => { koffi.encode(slot, PVOID, 42n); return 1 },
    createWellKnownSid: () => 1,
    isValidSid: () => 1,
    getLengthSid: () => 12,
    localAlloc: () => 11n as NativePtr,
    initializeAcl: () => 1,
    addMandatoryAce: () => 1,
    getTempPathW: (_length: number, buffer: Buffer) => {
      const temp = `${tmpdir().replace(/[\\/]$/u, '')}${process.platform === 'win32' ? '\\' : '/'}`
      buffer.write(temp, 'utf16le')
      return temp.length
    },
    createFileW: () => 7n as NativePtr,
    lockFileEx: () => 1,
    unlockFileEx: () => 1,
    closeHandle: () => 1,
    getNamedSecurityInfoW: (
      _path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown,
      dacl: NativePtr, sacl: NativePtr, descriptor: NativePtr,
    ) => {
      koffi.encode(dacl, PVOID, 0n)
      koffi.encode(sacl, PVOID, 0n)
      koffi.encode(descriptor, PVOID, 0n)
      return 0
    },
    setEntriesInAclW: (_count: unknown, _entries: unknown, _old: unknown, newAcl: NativePtr) => {
      koffi.encode(newAcl, PVOID, 9n)
      return 0
    },
    setNamedSecurityInfoW: () => grantState.applyResult,
    localFree: () => 0n as NativePtr,
    getLastError: () => 0,
    formatMessageW: () => 0,
  }
  return api as Win32Bindings
}

// The provider's grants use the real AclWriteGrant over the stub table above.
vi.mock('@deepseek-ai/dsh-sandbox-windows-acl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-sandbox-windows-acl')>()
  return {
    ...actual,
    registerAclDiagnosisSkill: vi.fn(),
    AclWriteGrant: { create: (writeSid: string) => actual.AclWriteGrant.create(writeSid, stubBindings()) },
  }
})

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function setup() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pwsh-grant-denied-')))
  scratch.push(workspace)
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(LocalSandboxProvider, {})
  ;(ctx.sandbox as LocalSandboxProvider).internals = { platform: 'win32', windowsAclRunnerArgs: ['windows-acl-runner'] }
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(SandboxPwshExecutor, {})
  const executor = ctx.shell as SandboxPwshExecutor
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  const failure = (): Promise<unknown> => executor.execute(executor.resolve({
    command: 'Write-Output never',
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: workspace, sessionId: SessionId('grant-denied') },
  })).then(() => undefined, (error: unknown) => error)
  return { ctx, workspace, spawn, failure }
}

describe('a refused windows-acl grant through the pwsh executor', () => {
  it('fails the command with SANDBOX_GRANT_DENIED and the guidance when Windows answers access denied', async () => {
    grantState.applyResult = 5
    const { ctx, workspace, spawn, failure } = await setup()
    try {
      const error = await failure()
      expect(error).toBeInstanceOf(SandboxGrantDeniedError)
      expect(error).toMatchObject({
        name: 'SandboxGrantDeniedError', code: 'SANDBOX_GRANT_DENIED',
        message: aclGrantDeniedGuidance({ kind: 'workspace', path: workspace }),
        cause: { name: 'AclGrantDeniedError', api: 'SetNamedSecurityInfoW', win32Code: 5, path: workspace },
      })
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports any other Win32 failure of the grant as a preparation failure that carries it', async () => {
    grantState.applyResult = 1307 // ERROR_INVALID_OWNER
    const { ctx, workspace, spawn, failure } = await setup()
    try {
      const error = await failure()
      expect(error).not.toBeInstanceOf(SandboxGrantDeniedError)
      expect(error).toMatchObject({
        name: 'SandboxPreparationError', code: 'SANDBOX_PREPARATION_FAILED',
        cause: {
          name: 'Win32Error', api: 'SetNamedSecurityInfoW', win32Code: 1307,
          message: `SetNamedSecurityInfoW failed (Win32 1307): grantWrite(${workspace})`,
        },
      })
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
