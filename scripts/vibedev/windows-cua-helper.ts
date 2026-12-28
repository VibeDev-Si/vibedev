/**
 * VibeDev fork: record and check the Windows Computer Use helper that `.github/workflows/vibedev-release.yml` publishes into
 * `packages/computer-use/cua-windows/native/bin/win-x64`, where the installed provider looks for it.
 *
 * The record is upstream's standalone-ZIP `cua-helper.json` (`.github/workflows/cua-helper-package-windows.yml`, step
 * "Add helper metadata"): the same fields in the same order, `buildKey` the SHA-256 of `<commit>\n<SDK version>\nwin-x64`,
 * `files` the SHA-256 of every published file except the record itself, and `sha256` the executable's entry.
 *
 * Usage:
 *   tsx scripts/vibedev/windows-cua-helper.ts write <directory> --commit <sha> --sdk <dotnet --version>
 *   tsx scripts/vibedev/windows-cua-helper.ts check <directory> [--commit <sha>] [--probe] [--app-cast-from <directory>]
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { isEntry } from '../release/process.ts'

/** The helper executable the provider starts (`src/native-build.ts`). */
export const WINDOWS_CUA_EXECUTABLE = 'dsh-cua-windows.exe'
/** Upstream's helper record, written beside the executable. */
export const WINDOWS_CUA_MANIFEST = 'cua-helper.json'
/** Directory of the published helper inside the provider package. */
export const WINDOWS_CUA_DIRECTORY = 'native/bin/win-x64'

/** Fields of upstream's Windows `cua-helper.json`, in upstream's order. */
export interface WindowsCuaHelperManifest {
  schemaVersion: 1
  platform: 'windows'
  buildKey: string
  version: string
  commit: string
  architecture: 'x64'
  executable: typeof WINDOWS_CUA_EXECUTABLE
  sha256: string
  signing: 'unsigned' | 'authenticode'
  files: Record<string, string>
}

const root = resolve(import.meta.dirname, '../..')
const hex = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

/** `IMAGE_DEBUG_TYPE_EX_DLLCHARACTERISTICS` and its `IMAGE_DLLCHARACTERISTICS_EX_CET_COMPAT` bit (winnt.h). */
const DEBUG_TYPE_EX_DLLCHARACTERISTICS = 20
const DLLCHARACTERISTICS_EX_CET_COMPAT = 0x1

/**
 * Whether a PE image is marked CET-compatible (`/CETCOMPAT`), which .NET 9 and later set on the apphost by default.
 * Windows then turns on hardware shadow stacks for the process where the CPU supports them, and an unpatched Windows 10
 * that does so without the APIs the .NET runtime needs ends the helper at startup: "Your Windows doesn't fully support
 * CET. Please install all available Windows updates." (Windows 10 21H2 19044.1288 on an AMD Ryzen 5 5500, 2026-11-24).
 * @param image - Bytes of a PE executable.
 * @returns Whether its extended DLL characteristics include CET_COMPAT; images without them are not marked.
 */
export function windowsCetCompatible(image: Buffer): boolean {
  const fail = (reason: string): never => { throw new Error(`Windows CUA helper: not a PE image (${reason})`) }
  const u16 = (offset: number): number => offset + 2 <= image.length ? image.readUInt16LE(offset) : fail('truncated')
  const u32 = (offset: number): number => offset + 4 <= image.length ? image.readUInt32LE(offset) : fail('truncated')
  if (u16(0) !== 0x5a4d) fail('no MZ header')
  const pe = u32(0x3c)
  if (u32(pe) !== 0x4550) fail('no PE signature')
  const sections = u16(pe + 6)
  const optional = pe + 24
  const magic = u16(optional)
  const directories = optional + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : fail('unknown optional header'))
  if (u32(directories - 4) <= 6) return false
  const debugRva = u32(directories + 6 * 8)
  const debugSize = u32(directories + 6 * 8 + 4)
  if (debugRva === 0 || debugSize === 0) return false
  const table = optional + u16(pe + 20)
  // Only a section's file data maps to file offsets; an address in its zero-filled tail has no bytes in the file.
  const fileOffset = (rva: number): number => {
    for (let index = 0; index < sections; index++) {
      const section = table + 40 * index
      const address = u32(section + 12)
      if (rva >= address && rva - address < u32(section + 16)) return rva - address + u32(section + 20)
    }
    return fail('an address outside the file data of every section')
  }
  const debug = fileOffset(debugRva)
  for (let entry = debug; entry + 28 <= debug + debugSize; entry += 28) {
    if (u32(entry + 12) !== DEBUG_TYPE_EX_DLLCHARACTERISTICS || u32(entry + 16) < 4) continue
    // The loader reads the mapped data (AddressOfRawData); its file copy (PointerToRawData) must be the same bytes.
    const mapped = u32(entry + 20)
    const data = mapped === 0 ? u32(entry + 24) : fileOffset(mapped)
    if (mapped !== 0 && data !== u32(entry + 24)) fail('extended DLL characteristics at two different places')
    if ((u32(data) & DLLCHARACTERISTICS_EX_CET_COMPAT) !== 0) return true
  }
  return false
}

/**
 * Upstream's build key: the commit, the .NET SDK version and the runtime identifier.
 * @param commit - Source commit of the build.
 * @param sdk - `dotnet --version` of the publishing SDK.
 * @returns Lower-case SHA-256 hex digest.
 */
export function windowsCuaBuildKey(commit: string, sdk: string): string {
  return hex(Buffer.from(`${commit}\n${sdk}\nwin-x64`, 'utf8'))
}

/**
 * List the published files, relative and with forward slashes, sorted by path ignoring case as PowerShell's
 * `Sort-Object FullName` does; links and special files are refused.
 * @param directory - Published helper directory.
 * @returns Relative file paths, the record itself excluded.
 */
function publishedFiles(directory: string): string[] {
  const files: string[] = []
  const visit = (path: string): void => {
    for (const name of readdirSync(path)) {
      const entry = join(path, name)
      const stat = lstatSync(entry)
      if (stat.isDirectory()) visit(entry)
      else if (stat.isFile()) files.push(relative(directory, entry).split(sep).join('/'))
      else throw new Error(`Windows CUA helper: ${entry} is not a regular file or directory`)
    }
  }
  visit(directory)
  return files.filter(file => file !== WINDOWS_CUA_MANIFEST)
    .sort((left, right) => left.toLowerCase() < right.toLowerCase() ? -1 : left.toLowerCase() > right.toLowerCase() ? 1 : 0)
}

/**
 * Write upstream's record for a fresh `dotnet publish` output.
 * @param directory - Publish output containing the executable and no record yet.
 * @param identity - Source commit and SDK version; the version comes from the root package.json.
 * @returns The written record.
 */
export function writeWindowsCuaHelperManifest(
  directory: string, identity: { commit: string; sdk: string; version?: string },
): WindowsCuaHelperManifest {
  if (!/^[a-f0-9]{40}$/u.test(identity.commit)) throw new Error('Windows CUA helper: commit must be a full lower-case SHA')
  if (!/^\d+\.\d+\.\d+\S*$/u.test(identity.sdk)) throw new Error('Windows CUA helper: sdk must be the dotnet --version output')
  const files = publishedFiles(directory)
  if (readdirSync(directory).includes(WINDOWS_CUA_MANIFEST)) throw new Error(`Windows CUA helper: ${WINDOWS_CUA_MANIFEST} already exists`)
  if (!files.includes(WINDOWS_CUA_EXECUTABLE)) throw new Error(`Windows CUA helper: helper executable is missing: ${join(directory, WINDOWS_CUA_EXECUTABLE)}`)
  const hashes: Record<string, string> = Object.fromEntries(files.map(file => [file, hex(readFileSync(join(directory, file)))]))
  const executable = hashes[WINDOWS_CUA_EXECUTABLE]
  if (executable === undefined) throw new Error('Windows CUA helper: helper executable is missing')
  const version = identity.version ?? (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version
  const manifest: WindowsCuaHelperManifest = {
    schemaVersion: 1, platform: 'windows', buildKey: windowsCuaBuildKey(identity.commit, identity.sdk), version,
    commit: identity.commit, architecture: 'x64', executable: WINDOWS_CUA_EXECUTABLE, sha256: executable,
    signing: 'unsigned', files: hashes,
  }
  writeFileSync(join(directory, WINDOWS_CUA_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' })
  return manifest
}

/**
 * Check every file against the standalone CUA record and, for Desktop, the separate app-cast build.
 * @param directory - Directory holding the record, such as the staged or packaged `native/bin/win-x64`.
 * @param expected - Expected commit and, for the unpacked installer, the directory where Desktop built app-cast.
 * @returns The record with the file count and total bytes.
 */
export function verifyWindowsCuaHelper(
  directory: string, expected: { commit?: string; appCastFrom?: string } = {},
): { manifest: WindowsCuaHelperManifest; files: number; bytes: number } {
  const raw: unknown = JSON.parse(readFileSync(join(directory, WINDOWS_CUA_MANIFEST), 'utf8'))
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Windows CUA helper: record is not an object')
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record).join(',')
  if (keys !== 'schemaVersion,platform,buildKey,version,commit,architecture,executable,sha256,signing,files') throw new Error(`Windows CUA helper: unexpected record fields ${keys}`)
  const { schemaVersion, platform, buildKey, version, commit, architecture, executable, sha256, signing, files: digests } = record
  if (schemaVersion !== 1 || platform !== 'windows' || architecture !== 'x64' || executable !== WINDOWS_CUA_EXECUTABLE
    || (signing !== 'unsigned' && signing !== 'authenticode') || typeof version !== 'string' || typeof sha256 !== 'string') {
    throw new Error('Windows CUA helper: record does not describe the win-x64 helper')
  }
  if (typeof buildKey !== 'string' || !/^[a-f0-9]{64}$/u.test(buildKey)
    || typeof commit !== 'string' || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error('Windows CUA helper: invalid build key or commit')
  if (digests === null || typeof digests !== 'object' || Array.isArray(digests)) {
    throw new Error('Windows CUA helper: files must map paths to SHA-256 digests')
  }
  const recordedFiles: Record<string, string> = {}
  for (const [file, digest] of Object.entries(digests as Record<string, unknown>)) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) throw new Error('Windows CUA helper: files must map paths to SHA-256 digests')
    recordedFiles[file] = digest
  }
  // Built from the checked fields, in upstream's field order, which the record was checked to have.
  const manifest: WindowsCuaHelperManifest = {
    schemaVersion, platform, buildKey, version, commit, architecture, executable, sha256, signing, files: recordedFiles,
  }
  if (expected.commit !== undefined && manifest.commit !== expected.commit) throw new Error(`Windows CUA helper: built from ${manifest.commit}, expected ${expected.commit}`)
  const files = publishedFiles(directory)
  // Desktop adds app-cast after dotnet publish. Its three files must match the build output byte for byte.
  const expectedDigests = { ...manifest.files }
  if (expected.appCastFrom !== undefined) {
    if (resolve(expected.appCastFrom) === resolve(directory)) throw new Error('Windows CUA helper: app-cast requires a separate build directory')
    for (const name of ['dsh-app-cast-helper.exe', 'dsh-app-cast-helper.json', 'dsh-app-cast-helper.LICENSE']) {
      const source = join(expected.appCastFrom, name)
      if (Object.hasOwn(manifest.files, name) || !lstatSync(source).isFile()) {
        throw new Error(`Windows CUA helper: invalid app-cast build output ${name}`)
      }
      expectedDigests[name] = hex(readFileSync(source))
    }
  }
  const recorded = Object.keys(expectedDigests)
  const missing = recorded.filter(file => !files.includes(file))
  const extra = files.filter(file => !Object.hasOwn(expectedDigests, file))
  if (missing.length > 0 || extra.length > 0) throw new Error(`Windows CUA helper: files differ from the record; missing ${JSON.stringify(missing.slice(0, 10))}, extra ${JSON.stringify(extra.slice(0, 10))}`)
  let bytes = 0
  for (const file of files) {
    const content = readFileSync(join(directory, file))
    bytes += content.length
    if (hex(content) !== expectedDigests[file]) throw new Error(`Windows CUA helper: ${file} differs from its recorded SHA-256`)
  }
  if (manifest.sha256 !== manifest.files[WINDOWS_CUA_EXECUTABLE]) throw new Error('Windows CUA helper: sha256 is not the executable entry')
  if (windowsCetCompatible(readFileSync(join(directory, WINDOWS_CUA_EXECUTABLE)))) {
    throw new Error('Windows CUA helper: the executable is marked CET-compatible, which unpatched Windows 10 stops at startup; publish with -p:CETCompat=false')
  }
  return { manifest, files: files.length, bytes }
}

/** Outcome of one helper start. */
export interface ProbeResult { exitCode: number | null; stdout: string; stderr: string }

/**
 * Judge the two read-only starts: a wrong runtime key must stop at the executable digest check, and the provider's own key
 * (the executable's SHA-256) must pass it and stop at the missing mode. Neither start serves, reads the desktop or sends input.
 * @param wrongKey - Result of the start with a wrong runtime key.
 * @param ownKey - Result of the start with the executable's SHA-256.
 * @returns Nothing; throws with the helper's output when either start differs.
 */
export function judgeWindowsCuaProbes(wrongKey: ProbeResult, ownKey: ProbeResult): void {
  const check = (result: ProbeResult, label: string, line: string): void => {
    if (result.exitCode === 0 || result.stdout.trim() !== '' || result.stderr.trim() !== line) {
      throw new Error(`Windows CUA helper: ${label} start ended with ${String(result.exitCode)}; stdout ${JSON.stringify(result.stdout)}, stderr ${JSON.stringify(result.stderr)}; expected ${JSON.stringify(line)}`)
    }
  }
  check(wrongKey, 'wrong-key', 'NATIVE_STARTUP: The helper executable changed before startup')
  check(ownKey, 'own-key', 'INVALID_ARGUMENT: The helper must be launched by the dsh Windows provider')
}

function start(executable: string, args: string[]): Promise<ProbeResult> {
  return new Promise((resolvePromise) => {
    execFile(executable, args, { timeout: 60_000, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null
      if (error !== null && error.killed) resolvePromise({ exitCode: null, stdout, stderr: `${stderr}\n(timed out)` })
      else resolvePromise({ exitCode: code, stdout, stderr })
    }).stdin?.end()
  })
}

/**
 * Start the packaged helper twice without a serving mode, proving the self-contained runtime loads from that directory.
 * @param directory - Directory holding the helper executable.
 * @returns Resolves when both starts end as `judgeWindowsCuaProbes` expects.
 */
export async function probeWindowsCuaHelper(directory: string): Promise<void> {
  const executable = join(directory, WINDOWS_CUA_EXECUTABLE)
  const key = hex(readFileSync(executable))
  const wrongKey = await start(executable, ['--runtime-key', '0'.repeat(64), '--connect-timeout-ms', '1000'])
  const ownKey = await start(executable, ['--runtime-key', key, '--connect-timeout-ms', '1000'])
  judgeWindowsCuaProbes(wrongKey, ownKey)
}

if (isEntry(import.meta.url)) {
  const { positionals, values } = parseArgs({ allowPositionals: true,
    options: { commit: { type: 'string' }, sdk: { type: 'string' }, 'app-cast-from': { type: 'string' }, probe: { type: 'boolean', default: false } } })
  const [command, target] = positionals
  if (target === undefined || positionals.length !== 2) throw new Error('Usage: windows-cua-helper.ts write|check <directory> [options]')
  const directory = resolve(target)
  if (command === 'write') {
    if (values.commit === undefined || values.sdk === undefined) throw new Error('write needs --commit and --sdk')
    const manifest = writeWindowsCuaHelperManifest(directory, { commit: values.commit, sdk: values.sdk })
    console.log(`Windows CUA helper record: ${Object.keys(manifest.files).length} files, build key ${manifest.buildKey}`)
  } else if (command === 'check') {
    const { manifest, files, bytes } = verifyWindowsCuaHelper(directory, {
      ...values.commit === undefined ? {} : { commit: values.commit },
      ...values['app-cast-from'] === undefined ? {} : { appCastFrom: values['app-cast-from'] },
    })
    if (values.probe) await probeWindowsCuaHelper(directory)
    console.log(`Windows CUA helper ${directory}: ${files} files, ${bytes} bytes (${(bytes / 1024 / 1024).toFixed(1)} MiB), commit ${manifest.commit}, executable ${manifest.sha256}${values.probe ? ', both read-only starts as expected' : ''}`)
  } else throw new Error(`Unknown command ${String(command)}`)
}
