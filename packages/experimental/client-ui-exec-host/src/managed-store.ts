/** Session-safe ownership and publication of VibeDev's managed SSH providers. @module */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/dsh-exec-host'
import type {} from '@deepseek-ai/dsh-exec-host-ssh-config'
import { managedHandle, ManagedSshError, parseDraft, revise, type ManagedRecord } from './managed-config.ts'
import { ManagedSshFiles, type ManagedSshLease } from './managed-files.ts'
import type { SshHostDraft, SshHostRow } from './types.ts'

export { ManagedSshError } from './managed-config.ts'

type Probe = ManagedSshLease
interface Registration {
  readonly lease: ManagedSshLease
  readonly provider: { dispose(): Promise<void> }
}

function row(record: ManagedRecord): SshHostRow {
  return {
    source: 'managed', handle: managedHandle(record), displayName: record.draft.name,
    draft: record.draft, revision: record.revision,
  }
}

/** Await all owners even if an individual cleanup fails. */
async function drain(work: Promise<void>[]): Promise<void> {
  const failure = (await Promise.allSettled(work)).find(result => result.status === 'rejected')
  if (failure) throw new ManagedSshError('storage', { cause: failure.reason })
}

/**
 * Owns only the providers it mounted. A caller creates this store after authenticating the local Desktop peer.
 * The manifest is authoritative; temporary configs are never discovered or reused after a restart.
 */
export class ManagedSshStore {
  private readonly files: ManagedSshFiles
  private readonly registrations = new Map<string, Registration>()
  private readonly probes = new Set<Probe>()
  private readonly lifetime = new AbortController()
  private readonly release: () => Promise<void>
  private pending: Promise<void> = Promise.resolve()

  /**
   * @param ctx - static Host context injecting the execution registry and SSH providers.
   * @param root - absolute, private application state directory, never the user's SSH configuration directory.
   * @param isBusy - whether a Session has work running that a closed connection of a handle would break. Idle Sessions
   *   do not keep a host from being changed or removed.
   */
  constructor(
    private readonly ctx: Context,
    root: string,
    private readonly isBusy: (handle: string) => boolean | Promise<boolean>,
  ) {
    this.files = new ManagedSshFiles(ctx, root)
    this.release = ctx.effect(() => async () => {
      this.lifetime.abort()
      await this.pending
      await drain([this.unmountAll(), ...Array.from(this.probes, probe => probe.dispose())])
    }, 'ssh-manager.managed-hosts')
  }

  /**
   * Restore validated profiles without starting SSH. Repeating this call reconciles an external writer's changes.
   * @returns once the registry reflects every usable record.
   */
  async start(): Promise<void> {
    await this.transaction(() => undefined)
  }

  /**
   * Snapshot all records, including those with unavailable key files, and only the discovered OpenSSH registrations.
   * @returns editable profiles followed by read-only aliases in registry order.
   */
  async list(): Promise<readonly SshHostRow[]> {
    return await this.transaction((records) => {
      const rows = records.map(row)
      const aliases = new Set(this.ctx.sshHostProviders.aliases())
      for (const { handle, displayName } of this.ctx.execHosts.list()) {
        if (aliases.has(handle) && !this.registrations.has(handle)) {
          rows.push({ handle, displayName, source: 'openssh', draft: null, revision: '' })
        }
      }
      return rows
    })
  }

  /**
   * Add or edit one record; changing connection options invalidates the old handle even after a restart.
   * @param draft - complete replacement, including the authentication choice.
   * @param handle - current managed handle, or null to add a new destination.
   * @param revision - displayed revision, or an empty string for creation.
   * @param signal - optional cancellation before publication; once writing starts the transaction must settle.
   * @returns the committed row and its new revision.
   */
  async save(draft: SshHostDraft, handle: string | null, revision: string, signal?: AbortSignal): Promise<SshHostRow> {
    const input = parseDraft(draft)
    return await this.transaction(async (records) => {
      if (handle === null && revision !== '') throw new ManagedSshError('conflict')
      const previous = handle === null ? undefined : this.find(records, handle, { revision })
      const record = revise(input, previous)
      if (!await this.files.keyAvailable(record)) throw new ManagedSshError('key')
      const next = records.slice()
      if (previous) next[next.indexOf(previous)] = record
      else next.push(record)
      const disconnect = previous && (handle !== managedHandle(record) || previous.draft.name !== input.name)
      await this.publish(records, next, disconnect ? handle : null, record, signal)
      return row(record)
    }, signal)
  }

  /**
   * Revoke a record, preserving the identity file and host trust history.
   * @param handle - current managed handle.
   * @param revision - displayed revision; stale removals are refused.
   * @param signal - optional cancellation before publication.
   */
  async remove(handle: string, revision: string, signal?: AbortSignal): Promise<void> {
    await this.transaction(async (records) => {
      const current = this.find(records, handle, { revision })
      await this.publish(records, records.filter(record => record !== current), handle, undefined, signal)
    }, signal)
  }

  /**
   * Prepare an unsaved draft without registering it in the shared registry. Explicitly trusted keys survive the probe.
   * @param draft - input for an isolated SSH provider.
   * @param signal - optional cancellation before preparing the probe.
   * @returns a lease the caller must dispose after the isolated provider has stopped.
   */
  async prepare(draft: SshHostDraft, signal?: AbortSignal): Promise<Probe> {
    const record = revise(parseDraft(draft))
    return await this.transaction(async () => {
      if (!await this.files.keyAvailable(record)) throw new ManagedSshError('key')
      signal?.throwIfAborted()
      const lease = await this.files.prepare(record)
      let cleanup: Promise<void> | undefined
      const probe: Probe = {
        config: lease.config,
        verify: lease.verify,
        dispose: async () => {
          cleanup ??= lease.dispose()
          await cleanup
          this.probes.delete(probe)
        },
      }
      this.probes.add(probe)
      return probe
    }, signal)
  }

  /**
   * Get the configuration of an owned active provider, never a registered alias supplied by another plugin.
   * @param handle - managed handle.
   * @param revision - reject an intervening edit when present, otherwise use the current revision.
   * @returns a copy for a Host-only check; the file lives only as long as the registration.
   */
  async config(handle: string, revision?: string): Promise<ManagedSshLease['config']> {
    return await this.transaction((records) => {
      this.find(records, handle, revision === undefined ? undefined : { revision })
      const registration = this.registrations.get(handle)
      if (!registration) throw new ManagedSshError('key')
      return structuredClone(registration.lease.config)
    })
  }

  /**
   * Stop accepting work and revoke all owned registrations and draft leases. Persisted records survive.
   * @returns once admitted writes and every teardown have settled.
   */
  async dispose(): Promise<void> {
    await this.release()
  }

  private find(records: readonly ManagedRecord[], handle: string, expected: { revision: string } | undefined): ManagedRecord {
    const record = records.find(candidate => managedHandle(candidate) === handle)
    if (!record) {
      if (this.ctx.execHosts.list().some(info => info.handle === handle)) throw new ManagedSshError('denied')
      throw new ManagedSshError('missing')
    }
    if (expected && expected.revision !== record.revision) throw new ManagedSshError('conflict')
    return record
  }

  private async transaction<T>(run: (records: ManagedRecord[]) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const life = this.lifetime.signal
    const stop = signal ? AbortSignal.any([signal, life]) : life
    const work = this.pending.then(async () => {
      stop.throwIfAborted()
      const snapshot = { validated: false }
      try {
        return await this.files.locked(async () => {
          const records = await this.files.read()
          await this.reconcile(records)
          snapshot.validated = true
          stop.throwIfAborted()
          return await run(records)
        }, stop)
      } catch (error) {
        if (error instanceof HarnessError && error.code === 'FILE_LOCK_TIMEOUT') throw new ManagedSshError('conflict', { cause: error })
        // Refuse to keep serving an untrusted root, trust file or manifest. Ordinary failed edits leave valid providers intact.
        if (!snapshot.validated && !stop.aborted) await this.unmountAll()
        throw error
      }
    })
    // The requester observes the failure. An invalid edit must not poison the next request or delay disposal forever.
    this.pending = work.then(() => undefined, () => undefined)
    try {
      return await work
    } catch (cause) {
      if (cause instanceof ManagedSshError) throw cause
      if (stop.aborted && (cause === stop.reason || (cause instanceof Error && cause.name === 'AbortError'))) {
        throw new ManagedSshError('cancelled', { cause })
      }
      throw new ManagedSshError('storage', { cause })
    }
  }

  private async publish(
    previous: ManagedRecord[], next: ManagedRecord[], disconnect: string | null,
    saved: ManagedRecord | undefined, signal?: AbortSignal,
  ): Promise<void> {
    if (disconnect !== null && await this.isBusy(disconnect)) throw new ManagedSshError('conflict')
    this.lifetime.signal.throwIfAborted()
    signal?.throwIfAborted()
    await this.files.write(next)
    try {
      // A Session may have started work on the old registration while the atomic write was in flight.
      if (disconnect !== null && await this.isBusy(disconnect)) throw new ManagedSshError('conflict')
      await this.reconcile(next)
      if (saved && !this.registrations.has(managedHandle(saved))) throw new ManagedSshError('key')
    } catch (cause) {
      try {
        await this.files.write(previous)
        await this.reconcile(previous)
      } catch (rollback) {
        // An unknown on-disk outcome must not leave old or tentative providers serving sessions.
        await this.unmountAll()
        throw new ManagedSshError('storage', { cause: { cause, rollback } })
      }
      throw cause
    }
  }

  private async reconcile(records: readonly ManagedRecord[]): Promise<void> {
    const desired = new Map(records.map(record => [managedHandle(record), record]))
    for (const [handle, registration] of this.registrations) {
      if (desired.get(handle)?.draft.name !== registration.lease.config.displayName) await this.unmount(handle)
    }
    const registered = new Map<string, string>(this.ctx.execHosts.list().map(info => [info.handle, info.displayName]))
    for (const [handle, record] of desired) {
      const existing = this.registrations.get(handle)
      if (registered.has(handle) && !existing) throw new ManagedSshError('conflict')
      if (existing && registered.get(handle) !== record.draft.name) throw new ManagedSshError('storage')
      if (!await this.files.keyAvailable(record)) {
        // Keep the row so the user can repair it, without leaving a symlinked or missing identity active.
        await this.unmount(handle)
        continue
      }
      if (existing) {
        await existing.lease.verify()
        continue
      }
      const lease = await this.files.prepare(record)
      try {
        const provider = await this.ctx.sshHostProviders.mount(lease.config, lease.verify)
        if (!this.ctx.execHosts.list().some(info => info.handle === handle && info.displayName === record.draft.name)) {
          await provider.dispose()
          throw new ManagedSshError('storage')
        }
        this.registrations.set(handle, { lease, provider })
      } catch (cause) {
        await lease.dispose()
        throw cause
      }
    }
  }

  private async unmount(handle: string): Promise<void> {
    const registration = this.registrations.get(handle)
    if (!registration) return
    await registration.provider.dispose()
    this.registrations.delete(handle)
    await registration.lease.dispose()
  }

  private async unmountAll(): Promise<void> {
    await drain(Array.from(this.registrations.keys(), handle => this.unmount(handle)))
  }
}
