/**
 * VibeDev fork: finding the packages a failed pnpm run left incomplete, and setting them aside for a re-import.
 *
 * A hoisted re-import that fails on Windows (EPERM renaming `<name>_tmp_*` over `<name>`) leaves the old directory
 * partly deleted, and later installations never import it again: pnpm trusts its own record of what it installed. A
 * package whose directory is missing, however, is imported again by `pnpm install` once its repeat-install shortcut
 * is off, without touching any other package. So an incomplete package is moved aside and the restored lockfile is
 * installed again.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import semver from 'semver'
import YAML from 'yaml'
import { isInside } from './module-processes.ts'

/** A package directory that is missing files its manifest promises. */
export interface IncompletePackage {
  /** The package name, or the directory relative to `node_modules` when the manifest is unreadable. */
  name: string
  dir: string
  reason: string
}

/**
 * Files a package needs at runtime that its manifest's entry points do not name. VibeDev fork: dsh-film starts its
 * workbench server from these, and an incomplete copy otherwise only fails when the workbench is opened.
 */
export const REQUIRED_PACKAGE_FILES: Readonly<Record<string, readonly string[]>> = {
  'dsh-film': ['apps/toonflow/build/web/index.html', 'apps/toonflow/build/server/film.js'],
}

/** Glob characters, which make a `files` entry a pattern rather than a path. */
const GLOB = /[*?[\]{}!]/

/** The dependency fields a profile installs from. */
const DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'devDependencies'] as const

/** Whether a directory holds at least one file at any depth; stops at the first one. */
function holdsFile(dir: string): boolean {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
  for (const entry of entries) {
    if (entry.isFile() || entry.isSymbolicLink()) return true
    if (entry.isDirectory() && holdsFile(join(dir, entry.name))) return true
  }
  return false
}

/** Whether an entry point exists as Node would resolve it without extensions guessing beyond `.js` and `index.js`. */
function entryExists(dir: string, target: string): boolean {
  const path = resolve(dir, target)
  if (existsSync(path) && statSync(path).isFile()) return true
  return existsSync(`${path}.js`) || existsSync(join(path, 'index.js'))
}

/** The string targets of the package's main export (`.`), conditions included. */
function mainExportTargets(exports: unknown): string[] {
  const root = typeof exports === 'string' || Array.isArray(exports) ? exports
    : typeof exports === 'object' && exports !== null && Object.keys(exports).some(key => key.startsWith('.'))
      ? (exports as Record<string, unknown>)['.'] : exports
  const targets: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value === 'string') { if (!value.includes('*')) targets.push(value); return }
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (typeof value === 'object' && value !== null) Object.values(value).forEach(visit)
  }
  visit(root)
  return targets
}

/**
 * Why an installed package directory is incomplete, if it is: its manifest is unreadable, it is not the version the
 * lockfile names, an entry point or bundle patch is missing, a known runtime file is missing, or a directory its
 * `files` field ships holds no file at all.
 * @param dir The package directory.
 * @param expectedVersion The version the lockfile names, when it names a plain version.
 * @returns The reason, or undefined for a complete package.
 */
export function incompleteReason(dir: string, expectedVersion?: string): string | undefined {
  if (!existsSync(dir)) return 'its directory is missing'
  let manifest: Record<string, unknown>
  try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown> } catch {
    return 'package.json is missing or unreadable'
  }
  const version = typeof manifest.version === 'string' ? manifest.version : undefined
  if (expectedVersion !== undefined && version !== undefined && version !== expectedVersion) {
    return `version ${version} is installed where the lockfile names ${expectedVersion}`
  }
  if (typeof manifest.main === 'string' && !entryExists(dir, manifest.main)) return `its main entry ${manifest.main} is missing`
  for (const target of mainExportTargets(manifest.exports)) {
    if (!existsSync(resolve(dir, target))) return `its export ${target} is missing`
  }
  const dsh = manifest.dsh as { bundle?: { patch?: unknown } } | undefined
  const patches = dsh?.bundle?.patch
  for (const patch of typeof patches === 'string' ? [patches] : Array.isArray(patches) ? patches : []) {
    if (typeof patch === 'string' && !existsSync(resolve(dir, patch))) return `its bundle patch ${patch} is missing`
  }
  const name = typeof manifest.name === 'string' ? manifest.name : undefined
  for (const file of name === undefined ? [] : REQUIRED_PACKAGE_FILES[name] ?? []) {
    if (!existsSync(join(dir, file))) return `${file} is missing`
  }
  for (const entry of Array.isArray(manifest.files) ? manifest.files : []) {
    if (typeof entry !== 'string' || GLOB.test(entry)) continue
    const path = resolve(dir, entry)
    // A listed path the tarball never carried is the publisher's, not pnpm's; only a shipped directory left empty counts.
    if (existsSync(path) && statSync(path).isDirectory() && !holdsFile(path)) return `${entry} contains no files`
  }
  return undefined
}

/** The versions the lockfile's root importer names for its direct dependencies, peer suffixes dropped. */
function lockedVersions(profileDir: string): Map<string, string> {
  const versions = new Map<string, string>()
  let lockfile: unknown
  try { lockfile = YAML.parse(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')) } catch { return versions }
  const importer = (lockfile as { importers?: Record<string, Record<string, unknown>> } | null)?.importers?.['.']
  for (const field of DEPENDENCY_FIELDS) {
    const entries = importer?.[field]
    if (typeof entries !== 'object' || entries === null) continue
    for (const [name, value] of Object.entries(entries)) {
      const raw = typeof value === 'object' && value !== null ? (value as { version?: unknown }).version : undefined
      const version = typeof raw === 'string' ? raw.replace(/\(.*$/, '') : undefined
      if (version !== undefined && semver.valid(version) !== null) versions.set(name, version)
    }
  }
  return versions
}

/**
 * The package directories a pnpm run's output says it was importing when it failed, such as
 * `[ERR_PNPM_EPERM] [importPackage C:\…\node_modules\dsh-film]`, kept only inside `node_modules`.
 * @param output The failed run's output.
 * @param modulesDir The profile's `node_modules` directory; a named directory outside it is dropped.
 * @returns The absolute directories, each once, in the order the output first names them.
 */
export function importedPackageDirs(output: string, modulesDir: string): string[] {
  const dirs = new Set<string>()
  for (const match of output.matchAll(/\[importPackage ([^\]\r\n]+)\]/g)) {
    const dir = (match[1] as string).trim()
    if (isInside(modulesDir, dir)) dirs.add(resolve(dir))
  }
  return [...dirs]
}

/**
 * The profile's incomplete packages: its direct dependencies, and the directories a failed run names as imports.
 * An optional dependency that is not installed is a platform skip, not damage.
 * @param profileDir The profile directory.
 * @param outputs The output of the failed runs.
 * @returns Every incomplete package, once.
 */
export function incompletePackages(profileDir: string, outputs: readonly string[] = []): IncompletePackage[] {
  const modulesDir = join(profileDir, 'node_modules')
  let manifest: Record<string, unknown> = {}
  try {
    manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
  } catch (_profileManifestUnreadable) {
    // An unreadable profile manifest names no dependencies, so only the packages the failed runs name are checked; the
    // next profile read reports the manifest itself.
  }
  const locked = lockedVersions(profileDir)
  const found = new Map<string, IncompletePackage>()
  const check = (name: string, dir: string, optional: boolean): void => {
    const key = resolve(dir).toLowerCase()
    if (found.has(key) || (optional && !existsSync(dir))) return
    const reason = incompleteReason(dir, locked.get(name))
    if (reason !== undefined) found.set(key, { name, dir: resolve(dir), reason })
  }
  for (const field of DEPENDENCY_FIELDS) {
    const entries = manifest[field]
    if (typeof entries !== 'object' || entries === null) continue
    for (const name of Object.keys(entries)) check(name, join(modulesDir, name), field === 'optionalDependencies')
  }
  for (const dir of outputs.flatMap(output => importedPackageDirs(output, modulesDir))) {
    let declared: unknown
    try {
      declared = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown }).name
    } catch (_packageManifestUnreadable) {
      // The package is named by its path below node_modules instead: `check` reports a present directory whose manifest
      // cannot be read as incomplete, and skips a missing one.
    }
    const name = typeof declared === 'string' ? declared : relative(modulesDir, dir).replaceAll('\\', '/')
    // A directory that does not exist was a package the failed run was adding; the restored lockfile does not name it.
    check(name, dir, true)
  }
  return [...found.values()]
}

/** Packages moved out of `node_modules`, and where to. */
export interface Quarantine {
  root: string
  moved: { pkg: IncompletePackage; to: string }[]
  failed: { pkg: IncompletePackage; error: string }[]
}

/**
 * Move incomplete package directories out of `node_modules` into the profile's `.plugin-manager/quarantine`, one
 * atomic rename each, so the next install imports them afresh. A directory that cannot be moved, because something
 * still holds a file in it, stays where it is.
 * @param profileDir The profile directory.
 * @param packages The incomplete packages.
 * @returns What was moved and what was not.
 */
export async function quarantinePackages(profileDir: string, packages: readonly IncompletePackage[]): Promise<Quarantine> {
  const root = join(profileDir, '.plugin-manager', 'quarantine', `${Date.now()}-${randomBytes(4).toString('hex')}`)
  const quarantine: Quarantine = { root, moved: [], failed: [] }
  for (const [index, pkg] of packages.entries()) {
    if (!existsSync(pkg.dir)) continue
    const to = join(root, `${String(index)}-${pkg.name.replace(/[\\/:]/g, '+')}`)
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
      await rename(pkg.dir, to)
      quarantine.moved.push({ pkg, to })
    } catch (error) {
      quarantine.failed.push({ pkg, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return quarantine
}

/**
 * Put a quarantined directory back where it was, when nothing has taken its place.
 * @param entry The moved package and where it was moved to.
 */
export async function returnFromQuarantine(entry: Quarantine['moved'][number]): Promise<void> {
  if (existsSync(entry.pkg.dir)) return
  await rename(entry.to, entry.pkg.dir)
}

/**
 * Delete the quarantine; what cannot be deleted now stays for a later attempt.
 * @param quarantine The quarantine whose root directory is deleted.
 */
export async function discardQuarantine(quarantine: Quarantine): Promise<void> {
  await rm(quarantine.root, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined)
}
