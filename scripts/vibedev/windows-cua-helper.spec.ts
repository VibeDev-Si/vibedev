/** The Windows Computer Use helper record and checks used by vibedev-release.yml. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  judgeWindowsCuaProbes, verifyWindowsCuaHelper, windowsCetCompatible, windowsCuaBuildKey, writeWindowsCuaHelperManifest,
} from './windows-cua-helper.ts'

const commit = 'a'.repeat(40)
const sha = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex')

interface ImageShape {
  /** PE32 (`0x10b`) or PE32+ (`0x20b`, the default). */
  magic?: number
  /** Debug directory entries in order: their type and the 32-bit value of their data. */
  entries?: readonly { type: number; value: number }[]
  /** NumberOfRvaAndSizes; 16 by default. */
  directories?: number
  /** RVA of the debug directory; 0x1000, inside the section's file data, by default. */
  debugRva?: number
  /** AddressOfRawData of each entry's data; by default the RVA of its file copy. */
  mappedData?: (index: number, rva: number) => number
}

/**
 * A minimal PE image with one section (RVA 0x1000, file offset 0x200, 0x200 bytes of file data) holding the debug
 * directory and each entry's 4-byte data. `pe(flags)` gives one IMAGE_DEBUG_TYPE_EX_DLLCHARACTERISTICS entry carrying
 * `flags`; `pe(undefined)` gives an image without a debug directory.
 */
function pe(shape: number | undefined | ImageShape): Buffer {
  const options: ImageShape = typeof shape === 'object' ? shape : shape === undefined ? { entries: [] } : { entries: [{ type: 20, value: shape }] }
  const entries = options.entries ?? []
  const image = Buffer.alloc(0x400)
  image.write('MZ', 0, 'latin1')
  image.writeUInt32LE(0x40, 0x3c)
  image.writeUInt32LE(0x4550, 0x40)
  image.writeUInt16LE(0x8664, 0x44)
  image.writeUInt16LE(1, 0x46)
  const magic = options.magic ?? 0x20b
  const optionalSize = magic === 0x20b ? 0xf0 : 0xe0
  image.writeUInt16LE(optionalSize, 0x54)
  const optional = 0x58
  image.writeUInt16LE(magic, optional)
  const directories = optional + (magic === 0x20b ? 112 : 96)
  image.writeUInt32LE(options.directories ?? 16, directories - 4)
  if (entries.length > 0) {
    image.writeUInt32LE(options.debugRva ?? 0x1000, directories + 6 * 8)
    image.writeUInt32LE(28 * entries.length, directories + 6 * 8 + 4)
  }
  const section = optional + optionalSize
  image.writeUInt32LE(0x1000, section + 8)
  image.writeUInt32LE(0x1000, section + 12)
  image.writeUInt32LE(0x200, section + 16)
  image.writeUInt32LE(0x200, section + 20)
  for (const [index, { type, value }] of entries.entries()) {
    const entry = 0x200 + 28 * index
    const dataOffset = 0x300 + 4 * index
    const dataRva = 0x1000 + (dataOffset - 0x200)
    image.writeUInt32LE(type, entry + 12)
    image.writeUInt32LE(4, entry + 16)
    image.writeUInt32LE(options.mappedData?.(index, dataRva) ?? dataRva, entry + 20)
    image.writeUInt32LE(dataOffset, entry + 24)
    image.writeUInt32LE(value, dataOffset)
  }
  return image
}

async function published(executable: Buffer = pe(0)) {
  const directory = await mkdtemp(join(tmpdir(), 'cua-windows-helper-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, 'zh-Hans'))
  const files: Record<string, string | Buffer> = { 'dsh-cua-windows.exe': executable, 'dsh-cua-windows.dll': 'app', 'Zeta.dll': 'z',
    'dsh-cua-windows.runtimeconfig.json': '{}', 'zh-Hans/PresentationFramework.resources.dll': 'resources' }
  for (const [file, content] of Object.entries(files)) await writeFile(join(directory, file), content)
  return { directory, files }
}

it('derives upstream\'s build key from the commit, the SDK version and the runtime identifier', () => {
  expect(windowsCuaBuildKey(commit, '10.0.100')).toBe(sha(`${commit}\n10.0.100\nwin-x64`))
})

it('writes upstream\'s record fields in order and checks the published files against it', async () => {
  const { directory, files } = await published()
  const manifest = writeWindowsCuaHelperManifest(directory, { commit, sdk: '10.0.100', version: '0.2.3-alpha.2' })
  const written = JSON.parse(await readFile(join(directory, 'cua-helper.json'), 'utf8')) as Record<string, unknown>
  expect(Object.keys(written)).toEqual(['schemaVersion', 'platform', 'buildKey', 'version', 'commit', 'architecture', 'executable', 'sha256', 'signing', 'files'])
  expect(written).toEqual(manifest)
  expect(manifest).toMatchObject({ schemaVersion: 1, platform: 'windows', version: '0.2.3-alpha.2', commit, architecture: 'x64',
    executable: 'dsh-cua-windows.exe', sha256: sha(files['dsh-cua-windows.exe']!), signing: 'unsigned' })
  expect(manifest.files).toEqual(Object.fromEntries(Object.entries(files).map(([file, content]) => [file, sha(content)])))
  // PowerShell's Sort-Object FullName ignores case.
  expect(Object.keys(manifest.files)).toEqual(['dsh-cua-windows.dll', 'dsh-cua-windows.exe', 'dsh-cua-windows.runtimeconfig.json', 'Zeta.dll', 'zh-Hans/PresentationFramework.resources.dll'])
  const checked = verifyWindowsCuaHelper(directory, { commit })
  expect(checked.files).toBe(5)
  expect(checked.bytes).toBe(Object.values(files).reduce((total, content) => total + Buffer.byteLength(content), 0))
  expect(() => writeWindowsCuaHelperManifest(directory, { commit, sdk: '10.0.100' })).toThrow('already exists')
})

it('refuses a publish output without the executable and bad identities', async () => {
  const { directory } = await published()
  expect(() => writeWindowsCuaHelperManifest(directory, { commit: 'HEAD', sdk: '10.0.100' })).toThrow('full lower-case SHA')
  expect(() => writeWindowsCuaHelperManifest(directory, { commit, sdk: '' })).toThrow('dotnet --version')
  await rm(join(directory, 'dsh-cua-windows.exe'))
  expect(() => writeWindowsCuaHelperManifest(directory, { commit, sdk: '10.0.100' })).toThrow('helper executable is missing')
})

it.each([
  ['a changed file', async (directory: string) => { await writeFile(join(directory, 'dsh-cua-windows.dll'), 'changed') }, 'differs from its recorded SHA-256'],
  ['a missing file', async (directory: string) => { await rm(join(directory, 'dsh-cua-windows.runtimeconfig.json')) }, 'missing ["dsh-cua-windows.runtimeconfig.json"]'],
  ['an extra file', async (directory: string) => { await writeFile(join(directory, 'dsh-cua-windows.log'), 'log') }, 'extra ["dsh-cua-windows.log"]'],
  ['another commit', async () => {}, 'expected bbbb'],
] as const)('rejects %s', async (_name, change, message) => {
  const { directory } = await published()
  writeWindowsCuaHelperManifest(directory, { commit, sdk: '10.0.100', version: '1.0.0' })
  await change(directory)
  expect(() => verifyWindowsCuaHelper(directory, { commit: message === 'expected bbbb' ? 'b'.repeat(40) : commit })).toThrow(message)
})

it('reads the CET_COMPAT bit of the extended DLL characteristics, and nothing else', () => {
  expect(windowsCetCompatible(pe(0x1))).toBe(true)
  expect(windowsCetCompatible(pe(0x41))).toBe(true)
  expect(windowsCetCompatible(pe(0))).toBe(false)
  expect(windowsCetCompatible(pe(0x40))).toBe(false)
  expect(windowsCetCompatible(pe(undefined))).toBe(false)
  expect(() => windowsCetCompatible(Buffer.from('apphost'))).toThrow('not a PE image')
})

it('finds the entry among others, in PE32 and PE32+ images', () => {
  // Like kernel32.dll: CodeView, POGO and repro entries before the extended DLL characteristics.
  const entries = [{ type: 2, value: 1 }, { type: 13, value: 1 }, { type: 16, value: 1 }, { type: 20, value: 1 }]
  expect(windowsCetCompatible(pe({ entries }))).toBe(true)
  expect(windowsCetCompatible(pe({ magic: 0x10b, entries }))).toBe(true)
  expect(windowsCetCompatible(pe({ magic: 0x10b, entries: [{ type: 2, value: 1 }, { type: 20, value: 0 }] }))).toBe(false)
  // Other entries' data never counts, even with bit 0 set.
  expect(windowsCetCompatible(pe({ entries: [{ type: 2, value: 1 }, { type: 16, value: 1 }] }))).toBe(false)
})

it('has no extended characteristics without a debug data directory', () => {
  expect(windowsCetCompatible(pe({ entries: [{ type: 20, value: 1 }], directories: 6 }))).toBe(false)
})

it('refuses images it cannot read rather than passing them', () => {
  const marked = pe(0x1)
  for (const length of [0x3c, 0x100, 0x210, 0x300]) {
    expect(() => windowsCetCompatible(marked.subarray(0, length)), `truncated at ${length}`).toThrow('not a PE image')
  }
  // The debug directory in a section's zero-filled tail, beyond its file data.
  expect(() => windowsCetCompatible(pe({ entries: [{ type: 20, value: 1 }], debugRva: 0x1300 }))).toThrow('outside the file data')
  // The mapped data and its file copy disagree.
  expect(() => windowsCetCompatible(pe({ entries: [{ type: 20, value: 1 }], mappedData: (_index, rva) => rva + 4 })))
    .toThrow('two different places')
})

it('rejects a helper whose apphost is marked CET-compatible, which unpatched Windows 10 stops at startup', async () => {
  const { directory } = await published(pe(0x1))
  writeWindowsCuaHelperManifest(directory, { commit, sdk: '10.0.100', version: '1.0.0' })
  expect(() => verifyWindowsCuaHelper(directory, { commit })).toThrow('CETCompat=false')
})

it('accepts only the two expected read-only starts', () => {
  const wrong = { exitCode: 4294967295, stdout: '', stderr: 'NATIVE_STARTUP: The helper executable changed before startup\r\n' }
  const own = { exitCode: 4294967295, stdout: '', stderr: 'INVALID_ARGUMENT: The helper must be launched by the dsh Windows provider\r\n' }
  expect(() => { judgeWindowsCuaProbes(wrong, own) }).not.toThrow()
  expect(() => { judgeWindowsCuaProbes(own, own) }).toThrow('wrong-key')
  expect(() => { judgeWindowsCuaProbes(wrong, wrong) }).toThrow('own-key')
  expect(() => { judgeWindowsCuaProbes(wrong, { ...own, exitCode: 0 }) }).toThrow('own-key')
  expect(() => { judgeWindowsCuaProbes(wrong, { ...own, stdout: '{"type":"ready"}' }) }).toThrow('own-key')
  expect(() => { judgeWindowsCuaProbes({ exitCode: null, stdout: '', stderr: '\n(timed out)' }, own) }).toThrow('wrong-key')
})
