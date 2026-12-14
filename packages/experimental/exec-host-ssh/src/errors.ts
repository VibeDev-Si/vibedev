/** Structured failures owned by the SSH execution-host provider. */

import { EXEC_HOST_DAEMON_UPGRADE_REQUIRED } from '@deepseek-ai/dsh-exec-host'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Stable failure categories for SSH prerequisites, daemon installation and file copies. */
export type SshExecHostErrorCode =
  | 'EXEC_HOST_SSH_NETWORK_TIMEOUT'
  | 'EXEC_HOST_SSH_CONNECTION_REFUSED'
  | 'EXEC_HOST_SSH_AUTH_FAILED'
  | 'EXEC_HOST_SSH_HOST_KEY_CHANGED'
  | 'EXEC_HOST_SSH_CONNECTION_FAILED'
  | 'EXEC_HOST_SSH_DAEMON_START_FAILED'
  | 'EXEC_HOST_SSH_NODE_NOT_FOUND'
  | 'EXEC_HOST_SSH_DEPENDENCY_MISSING'
  | 'EXEC_HOST_SSH_NODE_UNSUPPORTED'
  | 'EXEC_HOST_SSH_NODE_BOOTSTRAP_FAILED'
  | 'EXEC_HOST_SSH_DAEMON_INCOMPATIBLE'
  | 'EXEC_HOST_SSH_BOOTSTRAP_FAILED'
  | 'EXEC_HOST_SSH_COPY_FAILED'
  /** No retry can succeed: a person must upgrade one side's protocol or choose another daemon path. */
  | typeof EXEC_HOST_DAEMON_UPGRADE_REQUIRED

/**
 * A destination or local prerequisite failure with a machine-readable category. `EXEC_HOST_DAEMON_UPGRADE_REQUIRED`
 * names the protocol pair rather than a transport prerequisite, so it carries no transport prefix, and it is the one
 * category no retry can resolve: the provider that reported it stops attempting connections for that execution host.
 */
export class SshExecHostError extends HarnessError {
  declare readonly code: SshExecHostErrorCode

  /**
   * @param code - stable failure category.
   * @param message - affected host or artifact and the required correction.
   * @param options - original failure, when available.
   */
  constructor(code: SshExecHostErrorCode, message: string, options?: ErrorOptions) {
    super(message, code, options)
  }
}

/** An SSH failure cannot be repaired by trying another binary download source. */
export class SshConnectionError extends SshExecHostError {}

/**
 * Translate OpenSSH's exit-255 diagnostics at the process boundary. Never return stderr: it can include
 * proxy commands, key paths and authentication details. Unknown or localized diagnostics stay unclassified.
 * @param stage - the operation the SSH client could not complete.
 * @param stderr - locally retained OpenSSH diagnostic text.
 * @returns the failure to report instead of retrying another mirror or switching shells.
 */
export function connectionFailure(stage: string, stderr: string): SshConnectionError {
  const subject = `SSH ${stage} failed.`
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|POSSIBLE DNS SPOOFING/i.test(stderr)
    || /host key .* has changed|host key verification failed/i.test(stderr)) {
    return new SshConnectionError('EXEC_HOST_SSH_HOST_KEY_CHANGED', `${subject} The host key could not be verified. Check the key with the host administrator before reconnecting.`)
  }
  if (/connection refused/i.test(stderr)) {
    return new SshConnectionError('EXEC_HOST_SSH_CONNECTION_REFUSED', `${subject} Connection refused. Check the SSH service and port.`)
  }
  if (/(?:connection|operation) timed out|connection timeout|timeout, server .* not responding/i.test(stderr)) {
    return new SshConnectionError('EXEC_HOST_SSH_NETWORK_TIMEOUT', `${subject} The connection timed out. Check the network and port.`)
  }
  if (/permission denied|authentication failed|too many authentication failures/i.test(stderr)
    || /no (?:more |supported )?authentication methods|sign_and_send_pubkey: signing failed/i.test(stderr)) {
    return new SshConnectionError('EXEC_HOST_SSH_AUTH_FAILED', `${subject} Authentication failed. Check the user, key and SSH agent.`)
  }
  return new SshConnectionError('EXEC_HOST_SSH_CONNECTION_FAILED', `${subject} Check the SSH destination, configuration and network.`)
}
