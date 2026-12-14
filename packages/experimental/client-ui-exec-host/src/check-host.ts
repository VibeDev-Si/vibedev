/** Check an actual daemon channel rather than equating an SSH login with a usable workspace. */
import { z } from 'zod'
import type { ExecHostConfirmation, ExecHostContext, ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import { ExecHostFiles } from '@deepseek-ai/dsh-fs-exec-host'
import { ManagedSshError } from './managed-store.ts'
import type { SshHostCheck, SshHostIssue } from './types.ts'

const issues = new Map<string, SshHostIssue>([
  ['EXEC_HOST_SSH_NETWORK_TIMEOUT', 'timeout'], ['EXEC_HOST_SSH_CONNECTION_REFUSED', 'network'],
  ['EXEC_HOST_SSH_CONNECTION_FAILED', 'network'], ['EXEC_HOST_SSH_AUTH_FAILED', 'auth'],
  ['EXEC_HOST_SSH_HOST_KEY_CHANGED', 'changed'], ['EXEC_HOST_SSH_HOST_KEY_UNTRUSTED', 'changed'],
  ['EXEC_HOST_SSH_NODE_NOT_FOUND', 'node'], ['EXEC_HOST_SSH_NODE_UNSUPPORTED', 'node'],
  ['EXEC_HOST_SSH_NODE_BOOTSTRAP_FAILED', 'node'], ['EXEC_HOST_SSH_DEPENDENCY_MISSING', 'dependency'],
  ['EXEC_HOST_PROTOCOL_UNSUPPORTED', 'protocol'], ['EXEC_HOST_DAEMON_UPGRADE_REQUIRED', 'protocol'],
  ['EXEC_HOST_WIRE_INCOMPATIBLE', 'protocol'], ['EXEC_HOST_SSH_DAEMON_INCOMPATIBLE', 'protocol'],
  ['EXEC_HOST_SSH_DAEMON_START_FAILED', 'daemon'], ['EXEC_HOST_SSH_BOOTSTRAP_FAILED', 'daemon'],
  ['FS_NOT_DIRECTORY', 'directory'], ['FS_NOT_FOUND', 'directory'], ['FS_ACCESS_DENIED', 'directory'],
  ['FS_PERMISSION_DENIED', 'directory'],
])

/**
 * Classify the first recognized failure without displaying provider output.
 * @param error - internal cause chain.
 * @returns a safe diagnosis, never a shell transcript.
 */
export function issueFor(error: unknown): SshHostIssue {
  const seen = new Set<Error>()
  let fallback: SshHostIssue = 'unknown'
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    seen.add(cause)
    if (cause instanceof ManagedSshError) return cause.issue
    if (cause.name === 'AbortError') return 'cancelled'
    if (cause.name === 'TimeoutError') return 'timeout'
    if (!('code' in cause) || typeof cause.code !== 'string') continue
    const issue = issues.get(cause.code)
    if (issue) return issue
    if (cause.code === 'EXEC_HOST_UNREACHABLE') fallback = 'network'
    if (cause.code === 'FS_IO_ERROR') fallback = 'directory'
  }
  return fallback
}

type Challenge = Extract<SshHostCheck, { kind: 'trust' }>

/** One prompt, consumed once and bound to a specific destination, settings revision and displayed key. */
export class SshTrustDecision {
  private pending: { scope: string; at: number; question: ExecHostConfirmation } | undefined

  /** Invalidate a pending decision when credentials change or a different test starts. */
  clear(): void { this.pending = undefined }

  /**
   * Consume the previous confirmation before making another network request.
   * @param scope - digest of the validated target, never a shell command or key.
   * @param fingerprint - null for a new attempt; otherwise the human-confirmed fingerprint.
   * @returns the confirmed question, or undefined for a new attempt.
   */
  take(scope: string, fingerprint: string | null): ExecHostConfirmation | undefined {
    const pending = this.pending
    this.clear()
    if (fingerprint === null) return undefined
    if (!pending || pending.scope !== scope || performance.now() - pending.at > 120_000
      || fingerprint !== pending.question.keys[0]?.fingerprint) throw new ManagedSshError('changed')
    return pending.question
  }

  /**
   * Retain a private snapshot for a subsequent affirmative answer from the desktop owner.
   * @param scope - the settings identity of this attempt.
   * @param prompt - the single-key question returned by the local provider.
   * @returns public host, port and key fingerprint for the user to verify independently.
   */
  ask(scope: string, prompt: ExecHostConfirmation): Challenge {
    const { hostname, port, keys } = prompt
    const key = keys[0]
    if (!key || keys.length !== 1 || !/^SHA256:[a-zA-Z0-9+/]{43}$/.test(key.fingerprint)
      || !/^[a-zA-Z0-9_.+-]{1,64}$/.test(key.type) || !Number.isInteger(port) || port < 1 || port > 65535
      || !hostname || hostname.length > 253 || /[\s\p{Cc}\p{Cf}]/u.test(hostname)) throw new ManagedSshError('changed')
    const question: Challenge = { kind: 'trust', hostname, port, keys: [{ type: key.type, fingerprint: key.fingerprint }] }
    // The private detail includes OpenSSH's effective HostKeyAlias, not just the network hostname.
    this.pending = { scope, question: structuredClone(prompt), at: performance.now() }
    return question
  }
}

/** Inputs to one read-only settings check. */
interface CheckOptions {
  registry: ExecHostRegistry
  handle: string
  directory: string
  decision: SshTrustDecision
  scope: string
  fingerprint: string | null
  signal: AbortSignal
}

interface Probe {
  folder: string
  sandbox: boolean
  bash: boolean | null
}

/** Shipped as source. Never use a profile field as a command, or send process output back to the desktop. */
async function probe({ folder, sandbox: advertised, bash }: Probe, host: ExecHostContext) {
  // Listing alone can succeed without POSIX traversal permission. Windows has no X_OK check.
  const windows = host.platform === 'win32'
  const readable = await host.fs.access(folder, windows ? 4 : 5).then(() => true, () => false)
  if (!readable) return null
  const writable = await host.fs.access(folder, windows ? 2 : 3).then(() => true, () => false)
  const sandbox = advertised && host.platform === 'linux' && host.sandbox.mode === 'read-only' && host.sandbox.enforcement === 'full'
  if (bash === null) return { writable, sandbox, bash: 'unknown' }
  if (!bash) return { writable, sandbox, bash: 'unavailable' }
  if (!sandbox) return { writable, sandbox, bash: 'restricted' }

  // Ending this run stops and reaps its child. Never search a user-selected directory via a relative PATH entry.
  host.signal.throwIfAborted()
  const deadline = Promise.withResolvers<null>()
  const timer = setTimeout(deadline.resolve, 5_000, null)
  try {
    const command = await Promise.race([deadline.promise, host.exec([
      '/usr/bin/env', '-u', 'BASH_ENV', '-u', 'ENV', '-u', 'SHELLOPTS', '-u', 'BASHOPTS', '-u', 'BASH_FUNC_:%%',
      'bash', '--noprofile', '--norc', '-c', ':',
    ], { cwd: '/' })])
    if (!command) return { writable, sandbox, bash: 'unknown' }
    if (command.sandbox?.mode !== 'read-only' || command.sandbox.enforcement !== 'full') {
      return { writable, sandbox: false, bash: 'restricted' }
    }
    if (command.sandbox.denied) return { writable, sandbox, bash: 'restricted' }
    if (command.signal !== null) return { writable, sandbox, bash: 'unknown' }
    return { writable, sandbox, bash: command.exitCode === 0 ? 'verified' : 'unavailable' }
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (code === 'SANDBOX_UNAVAILABLE') return { writable, sandbox: false, bash: 'restricted' }
    if (code === 'SANDBOX_DENIED') return { writable, sandbox, bash: 'restricted' }
    return { writable, sandbox, bash: 'unknown' }
  } finally { clearTimeout(timer) }
}

/**
 * Verify the picker directory and check permissions and Bash without writing a file or relaxing confinement.
 * @param options - admitted destination and cancellation of this check.
 * @returns a fingerprint question, a verified directory with capability observations, or a safe issue.
 */
export async function checkSshHost(options: CheckOptions): Promise<SshHostCheck> {
  const { registry, directory, decision, scope, fingerprint, signal } = options
  const handle = registry.handle(options.handle)
  const previous = decision.take(scope, fingerprint)
  let prompt: ExecHostConfirmation | undefined
  const confirm = (question: ExecHostConfirmation): Promise<boolean> => {
    signal.throwIfAborted()
    if (prompt) throw new ManagedSshError('changed')
    prompt = question
    const key = question.keys[0]
    return Promise.resolve(previous !== undefined && previous.detail === question.detail
      && previous.hostname === question.hostname && previous.port === question.port
      && question.keys.length === 1 && key?.type === previous.keys[0]?.type && key?.fingerprint === fingerprint)
  }
  try {
    const capabilities = await registry.capabilities(handle, { signal, confirm })
    const files = new ExecHostFiles(registry).files(handle)
    const location = await files.resolve(directory || capabilities.home, { signal })
    await files.listDir(location, signal)
    const path = files.processPath(location)
    const inspect = registry.define(probe, { result: z.strictObject({
      writable: z.boolean(), sandbox: z.boolean(), bash: z.enum(['verified', 'restricted', 'unavailable', 'unknown']),
    }).nullable() })
    const { platform, sandbox, bash, search } = capabilities
    const confined = platform === 'linux' && sandbox.enforcement === 'full' && sandbox.runners.includes('bwrap')
    const info = await inspect(handle, { folder: path, sandbox: confined, bash: bash ?? null }, {
      signal, awaitStop: true, expectedCapabilities: capabilities, sandbox: { mode: 'read-only', workspaceRoot: path },
    })
    signal.throwIfAborted()
    if (!info) return { kind: 'failed', issue: 'directory' }
    return { kind: 'verified', directory: path, platform, ...info, search: search ?? null }
  } catch (error) {
    signal.throwIfAborted()
    if (prompt && !previous && error instanceof Error && 'code' in error && error.code === 'EXEC_HOST_SSH_HOST_KEY_UNTRUSTED') {
      return decision.ask(scope, prompt)
    }
    return { kind: 'failed', issue: issueFor(error) }
  }
}
