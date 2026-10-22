/**
 * The restricted token's default DACL: the ACLs of the objects the confined process creates without a security
 * descriptor, such as the anonymous pipes of a child's captured stdio. A write to such an object must pass both
 * passes of the WRITE_RESTRICTED check. The restricting-SID ACE covers the second pass. The first pass needs an
 * ACE for a normal SID; a non-elevated host's default DACL grants its user, but an elevated host's (or one with
 * UAC off) grants Administrators, which LUA_TOKEN makes deny-only. So the token user is granted as well: other
 * confined sessions still fail the second pass on these objects.
 * @module @deepseek-ai/dsh-sandbox-windows-acl/token-user
 */

import { allocBytes, allocUint32, decodePtrAt, decodeUint32, throwLastError, throwWin32 } from './ffi.ts'
import type { NativePtr, Win32Bindings } from './ffi.ts'
import { setTokenDefaultDaclGrant } from './token.ts'
import * as abi from './win32-abi.ts'

/**
 * Copy the token's user SID.
 * @param api - the binding table.
 * @param token - the token to read (requires TOKEN_QUERY).
 * @returns the copied user SID.
 */
export function copyTokenUserSid(api: Win32Bindings, token: NativePtr): NativePtr {
  const neededSlot = allocUint32()
  api.getTokenInformation(token, abi.TokenUser, null, 0, neededSlot) // expected to fail with ERROR_INSUFFICIENT_BUFFER
  const needed = decodeUint32(neededSlot)
  if (needed === 0) throwLastError(api, 'GetTokenInformation', 'TokenUser size query')
  const user = Buffer.alloc(needed)
  if (api.getTokenInformation(token, abi.TokenUser, user, user.length, neededSlot) === 0) {
    throwLastError(api, 'GetTokenInformation', 'TokenUser')
  }
  // TOKEN_USER { SID_AND_ATTRIBUTES User } — the SID points into the same buffer.
  const sidPtr = decodePtrAt(user, 0)
  if (sidPtr === null) throwWin32(api, 'GetTokenInformation', api.getLastError(), 'null TokenUser SID')
  const sidLength = api.getLengthSid(sidPtr)
  if (sidLength === 0) throwLastError(api, 'GetLengthSid', 'token user SID')
  const copy = allocBytes(sidLength)
  if (api.copySid(sidLength, copy, sidPtr) === 0) throwLastError(api, 'CopySid', 'token user SID')
  return copy
}

/**
 * Merge the restricting SID's full-access ACE and the token user's GENERIC_ALL ACE into the default DACL.
 * Fails closed: any Win32 failure throws before the spawn.
 * @param api - the binding table.
 * @param token - the restricted token (requires TOKEN_QUERY and TOKEN_ADJUST_DEFAULT).
 * @param restrictingSid - the restricting SID whose ACE covers the second pass.
 * @param allocations - receives the copied user SID, which the caller frees with its other SID allocations.
 */
export function extendDefaultDacl(api: Win32Bindings, token: NativePtr, restrictingSid: NativePtr, allocations: NativePtr[]): void {
  setTokenDefaultDaclGrant(api, token, restrictingSid)
  const userSid = copyTokenUserSid(api, token)
  allocations.push(userSid)
  setTokenDefaultDaclGrant(api, token, userSid, abi.GENERIC_ALL)
}
