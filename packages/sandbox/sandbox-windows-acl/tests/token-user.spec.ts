/**
 * The default-DACL step with stub binding tables: the token user SID copy and each of its failures, and the order of
 * the two ACE merges. Pure stubs, so these run on every platform; tests/default-dacl.spec.ts runs the step on Windows.
 */

import { Win32Error } from '@deepseek-ai/dsh-win32-process'
import { describe, expect, it, vi } from 'vitest'
import koffi from 'koffi'

import type { NativePtr, Win32Bindings } from '../src/ffi.ts'
import { copyTokenUserSid, extendDefaultDacl } from '../src/token-user.ts'
import * as abi from '../src/win32-abi.ts'

const PVOID = koffi.pointer('void')
const token = 9n as NativePtr
const restrictingSid = 66n as NativePtr

/** Stub binding table: only the members a test drives. */
function stubBindings(overrides: Partial<Win32Bindings>): Win32Bindings {
  return overrides as Win32Bindings
}

interface UserState {
  readonly needed?: number
  readonly readOk?: boolean
  readonly sid?: bigint
  readonly sidLength?: number
  readonly copyOk?: boolean
}

/** Bindings answering TokenUser and TokenDefaultDacl queries and recording each ACE merge. */
function tokenApi(
  user: UserState,
  merges: Array<{ sid: bigint; mask: number }>,
  mergeFailsAt?: number,
  copySid: () => number = () => (user.copyOk === false ? 0 : 1),
): Win32Bindings {
  return stubBindings({
    getTokenInformation: vi.fn((_token: unknown, cls: number, info: Buffer | null, _length: number, needed: NativePtr) => {
      if (info === null) {
        koffi.encode(needed, 'uint32', cls === abi.TokenUser ? user.needed ?? 28 : 8)
        return 0 // the size probe is expected to "fail"
      }
      if (cls === abi.TokenUser) {
        if (user.readOk === false) return 0
        info.writeBigUInt64LE(user.sid ?? 77n, 0)
        return 1
      }
      info.writeBigUInt64LE(88n, 0) // the token's current default DACL
      return 1
    }),
    getLengthSid: vi.fn(() => user.sidLength ?? 12),
    copySid: vi.fn(copySid),
    setEntriesInAclW: vi.fn((_count: unknown, entries: Buffer, _old: unknown, newAcl: NativePtr) => {
      merges.push({ sid: entries.readBigUInt64LE(40), mask: entries.readUInt32LE(0) })
      if (merges.length === mergeFailsAt) return 5
      koffi.encode(newAcl, PVOID, 99n)
      return 0
    }),
    setTokenInformation: vi.fn(() => 1),
    localFree: vi.fn(() => 0n as NativePtr),
    getLastError: vi.fn(() => 5),
    formatMessageW: vi.fn(() => 0),
  })
}

/** The Win32Error a call throws, or a failure when it throws nothing. */
function win32ErrorOf(run: () => unknown): Win32Error {
  try {
    run()
  } catch (error) {
    if (error instanceof Win32Error) return error
    throw error
  }
  throw new Error('expected a Win32Error')
}

describe('copyTokenUserSid', () => {
  it('copies the SID TOKEN_USER points to', () => {
    const copySid = vi.fn(() => 1)
    const copy = copyTokenUserSid(tokenApi({}, [], undefined, copySid), token)
    expect(copySid).toHaveBeenCalledWith(12, copy, 77n)
  })

  it('reports a size probe that wrote nothing', () => {
    expect(win32ErrorOf(() => copyTokenUserSid(tokenApi({ needed: 0 }, []), token)).api).toBe('GetTokenInformation')
  })

  it('reports a failed TokenUser read', () => {
    expect(win32ErrorOf(() => copyTokenUserSid(tokenApi({ readOk: false }, []), token)).api).toBe('GetTokenInformation')
  })

  it('rejects a NULL user SID', () => {
    const error = win32ErrorOf(() => copyTokenUserSid(tokenApi({ sid: 0n }, []), token))
    expect(error.api).toBe('GetTokenInformation')
    expect(error.message).toContain('null TokenUser SID')
  })

  it('reports a SID without length', () => {
    expect(win32ErrorOf(() => copyTokenUserSid(tokenApi({ sidLength: 0 }, []), token)).api).toBe('GetLengthSid')
  })

  it('reports a failed copy', () => {
    expect(win32ErrorOf(() => copyTokenUserSid(tokenApi({ copyOk: false }, []), token)).api).toBe('CopySid')
  })
})

describe('extendDefaultDacl', () => {
  it('merges the restricting SID with full file access, then the token user with GENERIC_ALL', () => {
    const merges: Array<{ sid: bigint; mask: number }> = []
    const allocations: NativePtr[] = []
    extendDefaultDacl(tokenApi({}, merges), token, restrictingSid, allocations)
    expect(allocations).toHaveLength(1)
    expect(merges).toEqual([
      { sid: 66n, mask: abi.FILE_ALL_ACCESS },
      { sid: koffi.address(allocations[0]), mask: abi.GENERIC_ALL },
    ])
  })

  it('stops after the restricting-SID merge when the user SID cannot be read, holding no copy', () => {
    const merges: Array<{ sid: bigint; mask: number }> = []
    const allocations: NativePtr[] = []
    expect(win32ErrorOf(() => { extendDefaultDacl(tokenApi({ copyOk: false }, merges), token, restrictingSid, allocations) }).api).toBe('CopySid')
    expect(merges).toHaveLength(1)
    expect(allocations).toEqual([])
  })

  it('hands the user SID copy to the caller before a failing user merge', () => {
    const merges: Array<{ sid: bigint; mask: number }> = []
    const allocations: NativePtr[] = []
    expect(win32ErrorOf(() => { extendDefaultDacl(tokenApi({}, merges, 2), token, restrictingSid, allocations) }).api).toBe('SetEntriesInAclW')
    expect(allocations).toHaveLength(1)
  })
})
