/** Private storage and disposable OpenSSH files for managed connections. @module */
import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, parse, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type {} from '@deepseek-ai/dsh-exec-host-ssh-config'
import { localSshPath, managedHandle, ManagedSshError, recordsOf, sshConfigText, type ManagedRecord } from './managed-config.ts'

// Bound file reads before parsing and the complete serialized document before replacing the prior generation.
const MAX_DOCUMENT_BYTES = 1024 * 1024
const privateMode = { mode: 0o600, dirMode: 0o700 }

function errno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

async function inspect(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (errno(error, 'ENOENT')) return undefined
    throw error
  }
}

function privateToUser(stat: BigIntStats): boolean {
  // Windows' mode bits do not describe the inherited ACL of the user's profile.
  if (process.geteuid === undefined) return true
  return stat.uid === BigInt(process.geteuid()) && (stat.mode & 0o077n) === 0n
}

function privateFile(stat: BigIntStats): boolean {
  return stat.isFile() && stat.nlink === 1n && privateToUser(stat)
}

function sameFile(stat: BigIntStats, expected: BigIntStats): boolean {
  return stat.dev === expected.dev && stat.ino === expected.ino && stat.ctimeNs === expected.ctimeNs && stat.size === expected.size
}

/** Check each component before descending into it. Never follow a junction or create through a symlink. */
async function checkDirectory(path: string, create: boolean): Promise<void> {
  const native = normalize(path)
  let parent = parse(native).root
  for (const name of native.slice(parent.length).split(sep).filter(Boolean)) {
    parent = join(parent, name)
    let stat = await inspect(parent)
    if (!stat && create) {
      try {
        await mkdir(parent, { mode: 0o700 })
      } catch (error) {
        if (!errno(error, 'EEXIST')) throw error
      }
      stat = await inspect(parent)
    }
    if (!stat?.isDirectory()) throw new ManagedSshError('storage')
    if (process.geteuid !== undefined && (stat.mode & 0o022n) !== 0n && (stat.mode & 0o1000n) === 0n) {
      throw new ManagedSshError('storage')
    }
  }
}

/** A config is usable only while its owner retains the fresh file; disposal never touches trust records or identities. */
export interface ManagedSshLease {
  readonly config: ReturnType<Context['sshHostProviders']['create']>
  /** Check that the private config still names the original, unmodified file. */
  readonly verify: () => Promise<void>
  /** Remove only the generated config, never a replacement file. */
  dispose(): Promise<void>
}

/** A private root below the caller's state directory; no ambient Harness home or OpenSSH file is consulted. */
export class ManagedSshFiles {
  private readonly manifest: string
  private readonly knownHosts: string

  constructor(private readonly ctx: Context, private readonly root: string) {
    this.manifest = join(root, 'hosts.json')
    this.knownHosts = join(root, 'known_hosts')
  }

  private async checkRoot(create: boolean): Promise<void> {
    if (!localSshPath(this.root)) throw new ManagedSshError('storage')
    await checkDirectory(this.root, create)
    const root = await inspect(this.root)
    if (!root?.isDirectory() || !privateToUser(root)) throw new ManagedSshError('storage')
  }

  /**
   * Serialize the full read, publication and registry reconciliation against other Host instances.
   * @param operation - transaction to run with the lock held.
   * @param signal - abort the wait when the owner unloads or the request is cancelled.
   * @returns the transaction result after releasing the writer lock.
   */
  async locked<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    await this.checkRoot(true)
    const lock = await inspect(`${this.manifest}.lock`)
    if (lock && (!privateFile(lock) || lock.size > 64n)) throw new ManagedSshError('storage')
    return await withFileLock(this.manifest, async () => {
      await this.checkRoot(false)
      const trust = await inspect(this.knownHosts)
      if (trust && !privateFile(trust)) throw new ManagedSshError('storage')
      return await operation()
    }, { signal })
  }

  /**
   * Read only a bounded, private manifest. A genuinely absent file is the only empty-store fallback.
   * @returns a validated snapshot under the writer lock.
   */
  async read(): Promise<ManagedRecord[]> {
    const before = await inspect(this.manifest)
    if (!before) return []
    if (!privateFile(before) || before.size > MAX_DOCUMENT_BYTES) throw new ManagedSshError('storage')
    const file = await open(this.manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = await file.stat({ bigint: true })
      if (!privateFile(opened) || !sameFile(opened, before)) throw new ManagedSshError('storage')
      const bytes = Buffer.alloc(Number(opened.size) + 1)
      let count = 0
      while (count < bytes.length) {
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, count)
        if (!bytesRead) break
        count += bytesRead
      }
      if (count !== Number(opened.size)) throw new ManagedSshError('storage')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count))
      return recordsOf(JSON.parse(text))
    } finally {
      await file.close()
    }
  }

  /**
   * Publish one complete snapshot by exclusive temporary write and same-directory rename.
   * @param records - next snapshot or a rollback to the previous one.
   */
  async write(records: readonly ManagedRecord[]): Promise<void> {
    const validated = recordsOf({ version: 1, records })
    const text = JSON.stringify({ version: 1, records: validated }) + '\n'
    if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new ManagedSshError('storage')
    await this.checkRoot(false)
    const current = await inspect(this.manifest)
    if (current && !privateFile(current)) throw new ManagedSshError('storage')
    await writeFileAtomic(this.manifest, text, privateMode)
  }

  /**
   * Inspect identity metadata only. No key bytes are read, copied or modified by this store.
   * @param record - record with an already validated local path, or agent authentication.
   * @returns false for absent, unsafe or inaccessible keys, so the entry remains editable without a live provider.
   */
  async keyAvailable(record: ManagedRecord): Promise<boolean> {
    const { auth, identityFile } = record.draft
    if (auth === 'agent') return true
    const inside = relative(this.root, identityFile)
    if (!inside.startsWith(`..${sep}`) && !isAbsolute(inside)) return false
    try {
      await checkDirectory(dirname(identityFile), false)
      const stat = await inspect(identityFile)
      return stat !== undefined && privateFile(stat)
    } catch (error) {
      if (error instanceof ManagedSshError || errno(error, 'EACCES') || errno(error, 'EPERM')) return false
      throw error
    }
  }

  /**
   * Create a fresh file for one provider or isolated draft probe. Never reuse a previous `-F` file.
   * @param record - validated record with a usable key or agent.
   * @returns the configuration and the obligation to remove it after the provider has stopped.
   */
  async prepare(record: ManagedRecord): Promise<ManagedSshLease> {
    const handle = managedHandle(record)
    const path = join(this.root, `${randomUUID()}.conf`)
    const config = this.ctx.sshHostProviders.create({
      handle, host: handle, displayName: record.draft.name, configFile: path,
      knownHostsFile: this.knownHosts.replaceAll('\\', '/'), hostKeys: [], scp: [],
    })
    await this.checkRoot(false)
    await writeFileAtomic(path, sshConfigText(record), privateMode)
    const original = await lstat(path, { bigint: true })
    if (!privateFile(original)) throw new ManagedSshError('storage')
    const intact = async (): Promise<boolean> => {
      await this.checkRoot(false)
      const stat = await inspect(path)
      return stat !== undefined && privateFile(stat) && sameFile(stat, original)
    }
    return {
      config,
      verify: async () => {
        if (!await intact()) throw new ManagedSshError('storage')
        if (!await this.keyAvailable(record)) throw new ManagedSshError('key')
      },
      dispose: async () => {
        if (await intact()) await unlink(path)
      },
    }
  }
}
