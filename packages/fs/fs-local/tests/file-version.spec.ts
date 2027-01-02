/** Version-guarded local reads use one descriptor and release it on every exit. */
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { mkdir, mkdtemp, open, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})

let dir: string
let fs: LocalFileSystem
const signal = new AbortController().signal
const chunkBytes = 64 * 1024

beforeEach(async ({ onTestFinished }) => {
  vi.mocked(open).mockClear()
  dir = await mkdtemp(join(tmpdir(), 'dsh-fs-version-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  const fiber = ctx.use(LocalFileSystem, { cwd: dir })
  await fiber
  fs = ctx.fs as LocalFileSystem
  onTestFinished(() => fiber.dispose())
})

async function observe(path = 'source.bin') {
  const target = await fs.resolve(path)
  const info = await fs.stat(target)
  if (!info) throw new Error('expected a source')
  return (limit: number, cancel = signal) => fs.readLocalFileVersion(target, info.version, limit, cancel)
}

async function openedFile() {
  const result = vi.mocked(open).mock.results[0]
  if (result?.type !== 'return') throw new Error('expected an open file')
  return result.value
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

it('streams the exact binary content at the inclusive limit in independent bounded chunks', async () => {
  const bytes = Buffer.alloc(2 * chunkBytes + 7, 0xff)
  bytes[0] = 0
  bytes[chunkBytes] = 0x81
  await writeFile(join(dir, 'source.bin'), bytes)
  const read = await observe()
  const chunks = await collect(read(bytes.length))
  expect(chunks.length).toBeGreaterThan(1)
  expect(chunks.every(chunk => chunk.byteLength > 0 && chunk.byteLength <= chunkBytes)).toBe(true)
  expect(Buffer.compare(Buffer.concat(chunks), bytes)).toBe(0)
  expect(open).toHaveBeenCalledTimes(1)
  expect((await openedFile()).fd).toBe(-1)
})

it('verifies empty files with a zero cap and rejects an oversized source before yielding', async () => {
  const path = join(dir, 'source.bin')
  await writeFile(path, '')
  expect(await collect((await observe())(0))).toEqual([])
  await writeFile(path, 'x')
  const read = await observe()
  await expect(read(0)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
})

it('requires a finite integer bound before reading', async () => {
  await writeFile(join(dir, 'source.bin'), 'x')
  const read = await observe()
  for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(read(invalid)[Symbol.asyncIterator]().next()).rejects.toThrow(RangeError)
  }
  expect(open).not.toHaveBeenCalled()
})

it('rejects a directory, a removed source, and a pre-cancelled read', async () => {
  const path = join(dir, 'source.bin')
  await writeFile(path, 'data')
  const read = await observe()
  await expect(read(4, AbortSignal.abort())[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'FS_ABORTED' })
  await unlink(path)
  await expect(read(4)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  await expect((await observe('.'))(4)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
  expect(open).not.toHaveBeenCalled()
})

it('reports denied read access even when metadata is readable', async () => {
  await writeFile(join(dir, 'source.bin'), 'data')
  const read = await observe()
  vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error('access denied'), { code: 'EACCES' }))
  await expect(read(4)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
})

it('checks the opened descriptor when a same-size replacement races the open', async () => {
  const path = join(dir, 'source.bin')
  await writeFile(path, 'first')
  const read = await observe()
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    await rename(path, join(dir, 'old.bin'))
    await writeFile(path, 'other')
    return actual.open(...args)
  })
  await expect(read(5)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  expect((await openedFile()).fd).toBe(-1)
})

it('rejects a formerly contained target redirected before the version observation', async () => {
  const parent = join(dir, 'subdir')
  const outside = join(dir, 'other')
  await mkdir(parent)
  await mkdir(outside)
  await writeFile(join(parent, 'source.bin'), 'inside')
  await writeFile(join(outside, 'source.bin'), 'outside')
  const root = await fs.resolve(parent)
  const target = await fs.resolve(join(parent, 'source.bin'))
  expect(fs.contains(root, target)).toBe(true)
  await rename(parent, join(dir, 'previous'))
  await symlink(outside, parent, 'junction')
  const info = await fs.stat(target)
  if (!info) throw new Error('expected redirected source')
  await expect(fs.readLocalFileVersion(target, info.version, 10, signal)[Symbol.asyncIterator]().next())
    .rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  expect(open).not.toHaveBeenCalled()
})

it('rejects an in-place rewrite between chunks', async () => {
  const path = join(dir, 'source.bin')
  const size = 2 * chunkBytes
  await writeFile(path, Buffer.alloc(size, 1))
  const iter = (await observe())(size)[Symbol.asyncIterator]()
  expect((await iter.next()).done).toBe(false)
  await writeFile(path, Buffer.alloc(size, 2))
  await utimes(path, new Date(0), new Date(0))
  await expect(iter.next()).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  expect((await openedFile()).fd).toBe(-1)
})

it.each(['finish', 'return'] as const)('rechecks a retargeted alias on %s after the last yield', async (exit) => {
  const path = join(dir, 'source.bin')
  const alias = join(dir, 'alias.bin')
  await writeFile(path, 'one')
  await symlink(path, alias, 'file')
  const iter = (await observe(alias))(3)[Symbol.asyncIterator]()
  expect((await iter.next()).done).toBe(false)
  await unlink(alias)
  const other = join(dir, 'other.bin')
  await writeFile(other, 'two')
  await symlink(other, alias, 'file')
  await expect(exit === 'return' ? iter.return!() : iter.next()).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  expect((await openedFile()).fd).toBe(-1)
})

it('a one-chunk access check closes without reading the remaining bytes', async () => {
  await writeFile(join(dir, 'source.bin'), Buffer.alloc(2 * chunkBytes))
  const iter = (await observe())(2 * chunkBytes)[Symbol.asyncIterator]()
  expect((await iter.next()).value).toHaveLength(chunkBytes)
  const handle = await openedFile()
  const remainingReads = vi.spyOn(handle, 'read')
  await iter.return!()
  expect(remainingReads).not.toHaveBeenCalled()
  expect(handle.fd).toBe(-1)
})

it('closes on cancellation while the consumer is paused', async () => {
  await writeFile(join(dir, 'source.bin'), 'one')
  const controller = new AbortController()
  const iter = (await observe())(3, controller.signal)[Symbol.asyncIterator]()
  expect((await iter.next()).done).toBe(false)
  const handle = await openedFile()
  const close = vi.spyOn(handle, 'close')
  controller.abort()
  expect(close).toHaveBeenCalledOnce()
  await close.mock.results[0]?.value
  expect(handle.fd).toBe(-1)
  await expect(iter.next()).rejects.toMatchObject({ code: 'FS_ABORTED' })
})

it('reports a failed close after cancellation', async () => {
  await writeFile(join(dir, 'source.bin'), 'one')
  const controller = new AbortController()
  const iter = (await observe())(3, controller.signal)[Symbol.asyncIterator]()
  expect((await iter.next()).done).toBe(false)
  const handle = await openedFile()
  const close = handle.close.bind(handle)
  vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
    await close()
    throw Object.assign(new Error('close failed'), { code: 'EIO' })
  })
  controller.abort()
  await expect(iter.next()).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
})

it.each([[chunkBytes + 1, 0], [chunkBytes, 1]])('rejects a read inconsistent with the reported size %i', async (size, bytesRead) => {
  await writeFile(join(dir, 'source.bin'), Buffer.alloc(size))
  const iter = (await observe())(size)[Symbol.asyncIterator]()
  expect((await iter.next()).done).toBe(false)
  const handle = await openedFile()
  vi.spyOn(handle, 'read').mockResolvedValueOnce({ buffer: Buffer.alloc(1), bytesRead })
  await expect(iter.next()).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  expect(handle.fd).toBe(-1)
})

it('releases the descriptor on a read error', async () => {
  await writeFile(join(dir, 'source.bin'), Buffer.alloc(2 * chunkBytes))
  const iter = (await observe())(2 * chunkBytes)[Symbol.asyncIterator]()
  expect((await iter.next()).done).toBe(false)
  const handle = await openedFile()
  vi.spyOn(handle, 'read').mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'EIO' }))
  await expect(iter.next()).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  expect(handle.fd).toBe(-1)
})
