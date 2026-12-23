/** Local Desktop authority for the SSH settings section. Never infer authority from the remote browser's URL. */
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-exec-host-policy'
import type {} from '@deepseek-ai/dsh-host-authentication-desktop'
import type {} from '@deepseek-ai/dsh-exec-host-ssh-config'
import type {} from '@deepseek-ai/dsh-workspace'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { ManagedSshError, ManagedSshStore } from './managed-store.ts'
import { parseDraft } from './managed-config.ts'
import { checkSshHost, issueFor, SshTrustDecision } from './check-host.ts'
import type { SshHostCheck, SshHostCheckTarget, SshHostDraft, SshHostIssue, SshHostRow } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Available while the Execution Host bundle is enabled. Calls require the shell's exact peer. */
    sshManager: SshManagerService
  }
}

function failure(issue: SshHostIssue): RemoteError<'sshManager/failed'> {
  return new RemoteError('sshManager/failed', `SSH settings operation failed: ${issue}`, { issue })
}

interface Management {
  readonly ctx: Context
  readonly store: ManagedSshStore
  readonly stop: AbortController
  readonly trust: SshTrustDecision
  checking: boolean
}

/** Kinds of `workspace/session-activity` that run now. A schedule waits, and a running subagent is a Session of its own. */
const RUNNING: ReadonlySet<string> = new Set(['turn', 'job'])

/**
 * Whether a Session that may use a host has a turn or a background job running, which would lose the connection. A
 * Session that may use several machines counts whichever of them its work runs on.
 */
async function hasRunningWork(ctx: Context, handle: string): Promise<boolean> {
  for (const agent of ctx.get('agents')?.list() ?? []) {
    const allowed = ctx.execHostPolicy.allowedHosts(agent.session)
    if (!allowed.some(host => host.kind === 'exec-host' && host.id === handle)) continue
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId: agent.id }, () => Promise.resolve([]))
    if (activity.some(({ kind }) => RUNNING.has(kind))) return true
  }
  return false
}

/** Profiles are bound to one local desktop, not to other callers who also hold an owner role. */
export class SshManagerService extends TypertRemoteService {
  private readonly host: Context
  private current: Management | undefined

  /**
   * @param ctx - plugin owner; the Desktop authority may arrive after ordinary profile startup.
   * @param changed - called after each committed edit of the profiles.
   */
  constructor(ctx: Context, private readonly changed: () => void) {
    super(ctx, 'sshManager')
    this.host = ctx
    ctx.inject(['desktopAuthority', 'execHosts', 'sshHostProviders', 'execHostPolicy', 'subprocess'], (scope) => {
      const home = scope.desktopAuthority.home
      if (!home || !isAbsolute(home)) return
      const store = new ManagedSshStore(scope, join(home, 'state', 'ssh-profiles'), handle => hasRunningWork(scope, handle))
      const management: Management = { ctx: scope, store, stop: new AbortController(), trust: new SshTrustDecision(), checking: false }
      this.current = management
      scope.effect(() => () => {
        management.stop.abort()
        management.trust.clear()
        this.current = undefined
      }, 'ssh-manager: desktop lifetime')
      // A damaged profile can be reported from settings. Never prevent startup or disable system OpenSSH aliases.
      void store.start().catch((_error: unknown) => {
        if (!management.stop.signal.aborted) scope.logger.warn('SSH settings could not load the local profile store')
      })
    })
  }

  private authorized() {
    const peer = this.ctx.invocation?.peer
    if (!peer || !this.host.get('desktopAuthority')?.owns(peer)) throw failure('denied')
    if (!this.current || this.current.stop.signal.aborted) throw failure('storage')
    return { management: this.current, peer }
  }

  /**
   * Supply only the starting directories to the host list. Called internally after matching the local peer.
   * @returns per-host defaults, leaving system aliases available if local profile storage fails.
   */
  async directories(): Promise<ReadonlyMap<string, string>> {
    const directories = new Map<string, string>()
    const management = this.current
    if (!management) return directories
    try {
      for (const row of await management.store.list()) {
        if (row.draft?.directory) directories.set(row.handle, row.draft.directory)
      }
    } catch (_error) {
      // The settings page reports the failure and offers retry. The list still holds the OpenSSH hosts.
    }
    return directories
  }

  /**
   * List this desktop's own profiles and locally discovered read-only aliases.
   * @param signal - cancellation of the settings read.
   * @returns the latest committed rows, never private key contents.
   */
  @Remote
  async list(signal: AbortSignal): Promise<readonly SshHostRow[]> {
    const { management } = this.authorized()
    signal.throwIfAborted()
    const rows = await management.store.list().catch((error: unknown) => { throw failure(issueFor(error)) })
    signal.throwIfAborted()
    if (management !== this.authorized().management) throw failure('denied')
    return rows
  }

  /**
   * Add or replace exactly the revision a person was editing. Saving never contacts a host.
   * @param draft - replacement fields, including only the identity file path.
   * @param handle - the previous managed handle or null for a new host.
   * @param revision - previous revision, empty on creation.
   * @param signal - cancellation before the commit begins.
   * @returns committed profile with its new revision.
   */
  @Remote
  async save(draft: SshHostDraft, handle: string | null, revision: string, signal: AbortSignal): Promise<SshHostRow> {
    const { management, peer } = this.authorized()
    if (management.checking) throw failure('conflict')
    management.trust.clear()
    const stop = AbortSignal.any([signal, management.stop.signal, peer.signal])
    const saved = await management.store.save(draft, handle, revision, stop).catch((error: unknown) => { throw failure(issueFor(error)) })
    this.changed()
    if (management !== this.authorized().management) throw failure('denied')
    return saved
  }

  /**
   * Remove only an application-owned profile; this never deletes keys, history or remote files.
   * @param handle - the managed handle.
   * @param revision - the displayed revision.
   * @param signal - cancellation before the commit begins.
   */
  @Remote
  async removeHost(handle: string, revision: string, signal: AbortSignal): Promise<void> {
    const { management, peer } = this.authorized()
    if (management.checking) throw failure('conflict')
    management.trust.clear()
    const stop = AbortSignal.any([signal, management.stop.signal, peer.signal])
    await management.store.remove(handle, revision, stop).catch((error: unknown) => { throw failure(issueFor(error)) })
    this.changed()
  }

  /**
   * Check the actual connection and directory, optionally continuing one previously shown host-key question.
   * @param target - saved profile, existing OpenSSH alias, or an unpublished draft.
   * @param fingerprint - null on first contact, then the exact fingerprint selected by the person.
   * @param signal - cancellation of SSH setup or the directory checks.
   * @returns a sanitized check result or an explicit question; never decides trust by itself.
   */
  @Remote
  async test(target: SshHostCheckTarget, fingerprint: string | null, signal: AbortSignal): Promise<SshHostCheck> {
    const { management, peer } = this.authorized()
    if (management.checking) return { kind: 'failed', issue: 'conflict' }
    const { ctx, trust, store } = management
    const timeout = AbortSignal.timeout(120_000)
    const stop = AbortSignal.any([signal, management.stop.signal, timeout, peer.signal])
    management.checking = true
    try {
      stop.throwIfAborted()
      if (target.kind === 'saved') {
        const row = (await store.list()).find(item => item.handle === target.handle)
        if (!row) throw new ManagedSshError('missing')
        if (target.revision !== undefined && target.revision !== row.revision) throw new ManagedSshError('conflict')
        if (row.source === 'managed') await store.config(row.handle, row.revision)
        const scope = JSON.stringify(['saved', row.handle, row.revision])
        return await checkSshHost({ registry: ctx.execHosts, handle: row.handle, directory: row.draft?.directory ?? '',
          decision: trust, scope, fingerprint, signal: stop })
      }
      const draft = parseDraft(target.draft)
      const scope = createHash('sha256').update(JSON.stringify(draft)).digest('hex')
      const lease = await store.prepare(draft, stop)
      try {
        stop.throwIfAborted()
        const probe = await ctx.sshHostProviders.preview(lease.config, lease.verify)
        try {
          return await checkSshHost({ registry: probe.registry, handle: lease.config.host, directory: draft.directory,
            decision: trust, scope, fingerprint, signal: stop })
        } finally { await probe.dispose() }
      } finally { await lease.dispose() }
    } catch (error) {
      trust.clear()
      if (timeout.aborted) return { kind: 'failed', issue: 'timeout' }
      if (stop.aborted) return { kind: 'failed', issue: 'cancelled' }
      return { kind: 'failed', issue: issueFor(error) }
    } finally { management.checking = false }
  }
}
