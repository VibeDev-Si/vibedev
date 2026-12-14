/** Local settings commands. The caller supplies the Host and new-session adapters. */
import type { SshHostCheck, SshHostCheckTarget, SshHostDraft, SshHostIssue, SshHostRow } from '../../types.ts'

/** Host actions reject with an SSH issue. No command output is displayed. */
export interface ManagerActions {
  /** Read the current saved profiles and read-only OpenSSH aliases. */
  list(): Promise<readonly SshHostRow[]>
  /** Create on null or replace exactly the supplied revision; return the committed row. */
  save(draft: SshHostDraft, previous: SshHostRow | null): Promise<SshHostRow>
  /** Remove exactly this version of a managed profile. */
  remove(row: SshHostRow): Promise<void>
  /** Check with existing trust, or continue with a fingerprint the user just verified. */
  test(target: SshHostCheckTarget, fingerprint: string | null, signal: AbortSignal): Promise<SshHostCheck>
  /** Pick a local file path without reading its content. Cancellation returns null. */
  keyFile(): Promise<string | null>
  /** Use the verified directory for a new session while this settings visit is still active. */
  start(row: SshHostRow, directory: string, signal: AbortSignal): Promise<void>
}

const issues = {
  denied: true, invalid: true, conflict: true, storage: true, missing: true, key: true, changed: true,
  auth: true, network: true, timeout: true, protocol: true, dependency: true, node: true, daemon: true, directory: true,
  cancelled: true, unknown: true,
} satisfies Record<SshHostIssue, true>

/**
 * Read only the structured issue. Never present raw exception messages or key paths.
 * @param error - Rejection from an injected action.
 * @returns The localized diagnostic key, or the generic issue for an unexpected failure.
 */
export function issueOf(error: unknown): SshHostIssue {
  if (error && typeof error === 'object' && 'issue' in error && typeof error.issue === 'string'
    && Object.hasOwn(issues, error.issue)) return error.issue as SshHostIssue
  return 'unknown'
}

/**
 * Render the port separately from IPv6 colons without changing the submitted host.
 * @param hostname - Bare IP address or DNS name.
 * @param port - SSH port.
 * @returns The host and port as shown in the list and verification dialog.
 */
export function address(hostname: string, port: number): string {
  if (hostname.includes(':')) return `[${hostname}]:${port}`
  return `${hostname}:${port}`
}

/**
 * Format the login destination without credentials.
 * @param draft - Connection details from the editor or a saved profile.
 * @returns The SSH login name and endpoint.
 */
export function destination(draft: SshHostDraft): string {
  return `${draft.user}@${address(draft.hostname, draft.port)}`
}
