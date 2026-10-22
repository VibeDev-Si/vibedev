/**
 * Captured child stdio from a confined shell when the host runs elevated. An elevated host's default DACL grants
 * Administrators, which the restricted token holds deny-only, so the pipes a shell creates for a child's captured
 * stdio pass the first pass of the WRITE_RESTRICTED check only through the token user's ACE (src/token-user.ts).
 * The test gives a real restricted token that elevated default DACL on any machine, then compares the
 * restricting-SID ACE alone with extendDefaultDacl, with and without the shell's FullLanguage encoding preamble.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import koffi from 'koffi'

import { AclSandbox, tempWriteSid, workspaceWriteSid } from '../src/index.ts'
import { allocPtrSlot, decodePtr, win32 } from '../src/ffi.ts'
import type { NativePtr, Win32Bindings } from '../src/ffi.ts'
import { setTokenDefaultDaclGrant } from '../src/token.ts'
import { extendDefaultDacl } from '../src/token-user.ts'
import * as abi from '../src/win32-abi.ts'

const isWin32 = process.platform === 'win32'
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const PREAMBLE = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false)'

/** Native handles are branded bigints. */
function isNativePtr(value: unknown): value is NativePtr {
  return typeof value === 'bigint'
}

/** One tagged line per check; each check catches its own failure. */
function probe(preamble: boolean): string {
  return [
    preamble ? PREAMBLE : '$null = 0',
    "'LANG ' + $ExecutionContext.SessionState.LanguageMode",
    "try { $s = New-Object System.IO.Pipes.AnonymousPipeServerStream([System.IO.Pipes.PipeDirection]::Out, [System.IO.HandleInheritability]::Inheritable); $s.Dispose(); 'PIPE ok' } catch { 'PIPE FAIL ' + $_.Exception.Message }",
    "'CMD ' + (cmd /c echo ok)",
    "'WHOAMI ' + ((whoami /groups /fo csv | Select-String 'S-1-16-') -join '')",
  ].join('; ')
}

describe.skipIf(!isWin32)('default DACL under an elevated host', { timeout: 60_000 }, () => {
  let api!: Win32Bindings
  let base!: string
  let privateTemp!: string
  let sandbox!: AclSandbox
  let tempSid!: NativePtr
  let elevatedSddl!: string

  /** Replace the token's default DACL with the one an SDDL string describes. */
  function setDefaultDacl(token: NativePtr, sddl: string): void {
    const advapi32 = koffi.load('advapi32.dll')
    const convert = advapi32.func('int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32, _Out_ void **, void *)')
    const getDacl = advapi32.func('int __stdcall GetSecurityDescriptorDacl(void *, _Out_ int *, _Out_ void **, _Out_ int *)')
    // Koffi writes each out-parameter into element 0 of the array passed for it.
    const descriptor: Array<NativePtr | null> = [null]
    expect(convert(sddl, 1, descriptor, null)).not.toBe(0)
    const descriptorPtr = descriptor[0]
    if (descriptorPtr === null || descriptorPtr === undefined) throw new Error('no security descriptor')
    const dacl: Array<NativePtr | null> = [null]
    expect(getDacl(descriptorPtr, [0], dacl, [0])).not.toBe(0)
    const daclPtr = dacl[0]
    if (daclPtr === null || daclPtr === undefined) throw new Error('no DACL')
    const info = Buffer.alloc(8)
    info.writeBigUInt64LE(koffi.address(daclPtr), 0)
    expect(api.setTokenInformation(token, abi.TokenDefaultDacl, info, info.length)).not.toBe(0)
    api.localFree(descriptorPtr)
  }

  /** Run the probe in the confined shell, with TMP/TEMP on the private temp as the runner sets them. */
  async function run(preamble: boolean): Promise<{ output: string; exitCode: number }> {
    const saved = { TMP: process.env.TMP, TEMP: process.env.TEMP }
    process.env.TMP = privateTemp
    process.env.TEMP = privateTemp
    try {
      const child = sandbox.spawn({ command: powershell, args: ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', probe(preamble)] })
      const result = await child.wait()
      return { output: result.stdout.toString('utf8'), exitCode: result.exitCode }
    } finally {
      process.env.TMP = saved.TMP
      process.env.TEMP = saved.TEMP
    }
  }

  /** The restricted token AclSandbox created. */
  function restrictedToken(): NativePtr {
    const token: unknown = Reflect.get(sandbox, 'token')
    if (!isNativePtr(token)) throw new Error('the sandbox holds no token')
    return token
  }

  beforeAll(async () => {
    api = await win32()
    base = mkdtempSync(join(tmpdir(), 'dsh-acl-dacl-'))
    privateTemp = mkdtempSync(join(tmpdir(), 'dsh-acl-dacl-temp-'))
    sandbox = new AclSandbox({
      writableDirs: [base], tempDir: privateTemp, mode: 'workspace-write',
      writeSid: workspaceWriteSid(base), tempWriteSid: tempWriteSid(privateTemp),
    })
    await sandbox.init()
    const slot = allocPtrSlot()
    expect(api.convertStringSidToSidW(tempWriteSid(privateTemp), slot)).not.toBe(0)
    const parsed = decodePtr(slot)
    if (parsed === null) throw new Error('temp SID did not parse')
    tempSid = parsed
    const logonSid = execFileSync('whoami', ['/logonid'], { encoding: 'utf8' }).trim()
    elevatedSddl = `D:(A;;GA;;;BA)(A;;GA;;;SY)(A;;GXGR;;;${logonSid})`
  })

  afterAll(() => {
    sandbox.dispose()
    api.localFree(tempSid)
    rmSync(base, { recursive: true, force: true })
    rmSync(privateTemp, { recursive: true, force: true })
  })

  it('the restricting-SID ACE alone leaves the shell unable to create pipes for captured stdio', async () => {
    setDefaultDacl(restrictedToken(), elevatedSddl)
    setTokenDefaultDaclGrant(api, restrictedToken(), tempSid)
    // The failed start of cmd ends the probe, so the shell exits non-zero after the PIPE line.
    const { output } = await run(true)
    expect(output).toContain('LANG FullLanguage')
    expect(output).toContain('PIPE FAIL')
    expect(output).not.toContain('CMD ok')
  })

  it.each([true, false])('extendDefaultDacl lets the shell capture child output (encoding preamble: %s)', async (preamble) => {
    setDefaultDacl(restrictedToken(), elevatedSddl)
    const allocations: NativePtr[] = []
    extendDefaultDacl(api, restrictedToken(), tempSid, allocations)
    try {
      const { output, exitCode } = await run(preamble)
      expect(exitCode).toBe(0)
      expect(output).toContain('LANG FullLanguage')
      expect(output).toContain('PIPE ok')
      expect(output).toContain('CMD ok')
      expect(output).toMatch(/WHOAMI .*S-1-16-4096/u)
    } finally {
      for (const sid of allocations) api.localFree(sid)
    }
  })
})
