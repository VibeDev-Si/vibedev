/**
 * The typed error `confine` raises when Windows refuses a windows-acl write grant with access denied.
 * @module @deepseek-ai/dsh-sandbox-local/grant-denied
 */

import { HarnessError } from '@deepseek-ai/dsh-llm'
import { AclGrantDeniedError, aclGrantDeniedGuidance } from '@deepseek-ai/dsh-sandbox-windows-acl'
import type { AclGrantTarget } from '@deepseek-ai/dsh-sandbox-windows-acl'

/** Error code of a `workspace-write` confinement whose write grant Windows refused; see {@link SandboxGrantDeniedError}. */
export const SANDBOX_GRANT_DENIED = 'SANDBOX_GRANT_DENIED'

/**
 * Thrown by `confine` under `workspace-write` on Windows when Windows refuses the write grant on the workspace root
 * or on the session's private temp directory with access denied. No argv was returned, so nothing ran; the refused
 * workspace root is unchanged and a refused private temp directory is removed. The message is the windows-acl
 * guidance (`aclGrantDeniedGuidance`): the folder, why the user's rights block the grant, and the fixes in order.
 * The provider holds no state for the refused grant, so a later call grants again and succeeds once the folder's
 * permissions allow it. Every other grant failure, and a refusal whose cleanup failed too, is a `SandboxPreparationError`.
 */
export class SandboxGrantDeniedError extends HarnessError {
  /** The refused directory and the directory a fix addresses. */
  readonly target: AclGrantTarget

  /**
   * @param target - the refused directory and the directory a fix addresses.
   * @param cause - the windows-acl refusal.
   */
  constructor(target: AclGrantTarget, cause: AclGrantDeniedError) {
    super(aclGrantDeniedGuidance(target), SANDBOX_GRANT_DENIED, { cause })
    this.name = 'SandboxGrantDeniedError'
    this.target = target
  }
}

/**
 * Read Windows' access-denied refusal of a write grant as {@link SandboxGrantDeniedError}.
 * @param error - the failure of the grant on `target.path`.
 * @param target - the directory the grant targeted and the directory a fix addresses.
 * @returns the typed error for an access-denied refusal; `undefined` for every other failure, which the caller
 *   reports as a preparation failure.
 */
export function grantDenied(error: unknown, target: AclGrantTarget): SandboxGrantDeniedError | undefined {
  return error instanceof AclGrantDeniedError ? new SandboxGrantDeniedError(target, error) : undefined
}
