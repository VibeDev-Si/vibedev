/** Deterministic filesystem faults at inspection, exclusive publication and bounded manifest reads. */
import type { BigIntStats, MakeDirectoryOptions } from 'node:fs'
import { type FileHandle, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as SshExecHost from '@deepseek-ai/dsh-exec-host-ssh'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localSshPath, revise } from '../src/managed-config.ts'
import { ManagedSshFiles } from '../src/managed-files.ts'
import type { SshHostDraft } from '../src/types.ts'

const faults = vi.hoisted(() => ({
  inspected: vi.fn<(path: string, stat: BigIntStats) => void>(),
  creating: vi.fn<(path: string) => Promise<void> | void>(),
  opened: vi.fn<(file: FileHandle) => Promise<void> | void>(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async mkdir(path: string, options?: MakeDirectoryOptions) {
      await faults.creating(path)
      return await fs.mkdir(path, options)
    },
    async lstat(path: string, options?: { bigint: true }) {
      if (!options?.bigint) return await fs.lstat(path)
      const stat = await fs.lstat(path, options)
      faults.inspected(path, stat)
      return stat
    },
    async open(path: string, flags: number) {
      const file = await fs.open(path, flags)
      await faults.opened(file)
      return file
    },
  }
})

const draft: SshHostDraft = { name: 'test', hostname: 'db.example.test', port: 22, user: 'local', auth: 'agent', identityFile: '', directory: '' }
let ctx: Context
let home: string
let root: string
let manifest: string
let files: ManagedSshFiles
const locked = () => files.locked(() => Promise.resolve(), new AbortController().signal)

beforeEach(async () => {
  ctx = new Context()
  ctx.provide('sshHostProviders', { create: (input: Partial<SshExecHost.Config>) => SshExecHost.Config(input) })
  home = await realpath(await mkdtemp(join(tmpdir(), 'vd-ssh-files-')))
  root = join(home, 'records')
  manifest = join(root, 'hosts.json')
  files = new ManagedSshFiles(ctx, root)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.restoreAllMocks()
  await ctx.fiber.dispose()
  await rm(home, { recursive: true, force: true })
})

function error(code: string) {
  return Object.assign(new Error('filesystem fault'), { code })
}

describe('managed path and permission checks', () => {
  it('enforces native absolute path syntax before filesystem access on either desktop platform', async () => {
    const invalid = new ManagedSshFiles(ctx, join(home, 'percent%h'))
    await expect(invalid.locked(() => Promise.resolve(), new AbortController().signal)).rejects.toMatchObject({ issue: 'storage' })
    expect(faults.inspected).not.toHaveBeenCalled()
    expect(localSshPath('a'.repeat(4097))).toBe(false)
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    expect(localSshPath('/data/test key')).toBe(true)
    expect(localSshPath('/data/escape\\name')).toBe(false)
    expect(localSshPath('C:/data/key')).toBe(false)
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
    expect(localSshPath('C:/data/key')).toBe(true)
    expect(localSshPath('C:/data/LPT1.txt')).toBe(false)
    expect(localSshPath('/data/key')).toBe(false)
  })

  it('rejects a different owner, an open private directory, and writable non-sticky ancestors', async () => {
    await mkdir(root, { mode: 0o700 })
    // Supply POSIX stat fields on Windows as well; no change to real fixture permissions is required.
    vi.stubGlobal('process', Object.create(process, { geteuid: { value: () => 101 } }))
    let unsafe: 'owner' | 'private' | 'parent' | 'none' = 'owner'
    faults.inspected.mockImplementation((path, stat) => {
      stat.uid = path === root && unsafe === 'owner' ? 100n : 101n
      stat.mode &= ~0o1077n
      if (path === root && unsafe === 'private') stat.mode |= 0o040n
      if (path === home && unsafe === 'parent') stat.mode |= 0o002n
    })
    await expect(locked()).rejects.toMatchObject({ issue: 'storage' })
    unsafe = 'private'
    await expect(locked()).rejects.toMatchObject({ issue: 'storage' })
    unsafe = 'parent'
    await expect(locked()).rejects.toMatchObject({ issue: 'storage' })
    unsafe = 'none'
    await locked()
    vi.stubGlobal('process', Object.create(process, { geteuid: { value: undefined } }))
    await locked()
  })

  it('rechecks a concurrently created directory but propagates an unrelated creation failure', async () => {
    faults.creating.mockRejectedValueOnce(error('EACCES'))
    await expect(locked()).rejects.toMatchObject({ code: 'EACCES' })
    faults.creating.mockImplementationOnce(async (path) => { await mkdir(path, { mode: 0o700 }) })
    await locked()
    await writeFile(`${manifest}.lock`, '0'.repeat(65), { mode: 0o600 })
    await expect(locked()).rejects.toMatchObject({ issue: 'storage' })
  })

  it('distinguishes inaccessible identity metadata from an unknown filesystem failure', async () => {
    const record = revise({ ...draft, auth: 'key', identityFile: join(home, 'identity') })
    await writeFile(record.draft.identityFile, 'fixture', { mode: 0o600 })
    const missing = revise({ ...record.draft, identityFile: join(home, 'absent', 'identity') })
    expect(await files.keyAvailable(missing)).toBe(false)
    for (const code of ['EACCES', 'EPERM', 'EIO']) {
      faults.inspected.mockImplementation((path) => {
        if (path === record.draft.identityFile) throw error(code)
      })
      if (code === 'EIO') await expect(files.keyAvailable(record)).rejects.toMatchObject({ code })
      else expect(await files.keyAvailable(record)).toBe(false)
    }
  })
})

describe('managed file replacement and byte bounds', () => {
  it('rejects a manifest that changes between inspection and open or is truncated during read', async () => {
    await locked()
    await files.write([revise(draft)])
    faults.opened.mockImplementationOnce(async () => { await writeFile(manifest, '{}') })
    await expect(files.read()).rejects.toMatchObject({ issue: 'storage' })
    faults.opened.mockImplementationOnce((file) => {
      vi.spyOn(file, 'read').mockResolvedValueOnce({ bytesRead: 0, buffer: Buffer.alloc(0) })
    })
    await expect(files.read()).rejects.toMatchObject({ issue: 'storage' })
  })

  it('bounds complete multibyte writes and never overwrites a manifest with a newly created hard link', async () => {
    await locked()
    await files.write([revise(draft)])
    const before = await readFile(manifest, 'utf8')
    const directory = '/' + '界'.repeat(4095)
    const oversized = Array.from({ length: 90 }, () => revise({ ...draft, directory }))
    await expect(files.write(oversized)).rejects.toMatchObject({ issue: 'storage' })
    await link(manifest, join(home, 'unrelated'))
    await expect(files.write([])).rejects.toMatchObject({ issue: 'storage' })
    expect(await readFile(manifest, 'utf8')).toBe(before)
  })

  it('does not return a config whose published file acquired another link', async () => {
    await locked()
    faults.inspected.mockImplementation((path, stat) => {
      if (path.endsWith('.conf')) stat.nlink = 2n
    })
    await expect(files.prepare(revise(draft))).rejects.toMatchObject({ issue: 'storage' })
  })
})
