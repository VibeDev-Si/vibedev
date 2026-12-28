/** Select and copy the local npm tarball closures that supply Desktop dsh and its private Host. */

import { createHash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  globSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import * as yaml from 'js-yaml'
import {
  DESKTOP_HOST_PACKAGE,
  DESKTOP_HOST_RUNTIME_FILES,
  DESKTOP_PACKAGES_DIR,
  DESKTOP_PACKAGE_SET_FILE,
  parseDesktopCorePackageSet,
  type DesktopCorePackageRecord,
} from '../src/core-package-set.ts'
import { capture } from '../../../scripts/release/process.ts'
import { tarballFiles } from '../../../scripts/release/tarball.ts'
import { desktopTargetPlatform, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'

const DSH_PACKAGE = '@deepseek-ai/dsh'
const ROOT_PACKAGES = [DSH_PACKAGE, DESKTOP_HOST_PACKAGE] as const
const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')

/**
 * The independently versioned VibeDev plugins the installer carries (the Desktop Host's `installationPlugins`): each is
 * the npm tarball of the exact version the CLI anchor pins, checked in under `resources/<directory>`.
 */
export const BUNDLED_PLUGIN_ARCHIVES = [
  { name: '@vibedev-si/dsh-cc', directory: 'bundled-fk-claude' },
  { name: '@vibedev-si/dsh-vibedev', directory: 'bundled-account' },
  { name: '@vibedev-si/dsh-vibedev-messages', directory: 'bundled-messages' },
  { name: '@vibedev-si/dsh-vibedev-remote-access', directory: 'bundled-remote-access' },
  { name: '@vibedev-si/dsh-vibedev-super', directory: 'bundled-guide' },
] as const

const REQUIRED_DEPENDENCY_SECTIONS = ['dependencies', 'peerDependencies'] as const
const OPTIONAL_DEPENDENCY_SECTION = 'optionalDependencies'
/** An exact npm version: no range, tag, URL or path can name a built-in plugin. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** Packed package information needed to form the local Desktop closure. */
export interface PackedDesktopPackage {
  readonly tarball: string
  readonly manifest: Readonly<Record<string, unknown>>
}

function supportsTarget(manifest: Readonly<Record<string, unknown>>, field: 'os' | 'cpu', target: string): boolean {
  const values = manifest[field]
  if (values === undefined) return true
  if (!Array.isArray(values) || !values.every((value): value is string => typeof value === 'string')) {
    throw new Error(`desktop package set: ${String(manifest.name)} has invalid ${field}`)
  }
  if (values.includes(`!${target}`)) return false
  return values.length === 0 || (values.length === 1 && values[0] === 'any') || values.includes(target)
    || values.every(value => value.startsWith('!'))
}

function dependencyNames(manifest: Readonly<Record<string, unknown>>, section: string): string[] {
  const value = manifest[section]
  if (value === undefined) return []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`desktop package set: ${String(manifest.name)} has invalid ${section}`)
  }
  return Object.keys(value).sort()
}

/**
 * Select workspace dependencies rooted at dsh and its private Host; npm resolves external packages.
 * Reads the repository workspace manifest and package manifests to distinguish required local packages from npm-resolved externals.
 * @param available - Packed packages indexed by package name.
 * @param target - Platform and architecture of the installer payload.
 * @returns Selected packages sorted by name.
 */
export function selectDesktopPackageClosure(
  available: ReadonlyMap<string, PackedDesktopPackage>,
  target: ReturnType<typeof desktopTargetPlatform>,
): PackedDesktopPackage[] {
  const workspace = yaml.load(readFileSync(join(REPOSITORY_ROOT, 'pnpm-workspace.yaml'), 'utf8')) as { packages: string[] }
  const workspaceNames = new Set(globSync(workspace.packages.map(pattern => `${pattern}/package.json`), { cwd: REPOSITORY_ROOT })
    .map(path => (JSON.parse(readFileSync(join(REPOSITORY_ROOT, path), 'utf8')) as { name: string }).name))
  // The built-in plugins are independently versioned, but must ship from verified local archives too.
  for (const archive of BUNDLED_PLUGIN_ARCHIVES) workspaceNames.add(archive.name)
  const selected = new Map<string, PackedDesktopPackage>()
  const visit = (name: string): void => {
    if (selected.has(name)) return
    const packed = available.get(name)
    if (packed === undefined) throw new Error(`desktop package set: packed inputs omit required package ${name}`)
    selected.set(name, packed)
    for (const section of REQUIRED_DEPENDENCY_SECTIONS) {
      for (const dependency of dependencyNames(packed.manifest, section)) {
        if (available.has(dependency)) visit(dependency)
        else if (workspaceNames.has(dependency)) {
          throw new Error(`desktop package set: ${name} requires unpacked package ${dependency}`)
        }
      }
    }
    for (const dependency of dependencyNames(packed.manifest, OPTIONAL_DEPENDENCY_SECTION)) {
      const optional = available.get(dependency)
      if (optional && supportsTarget(optional.manifest, 'os', target.platform)
        && supportsTarget(optional.manifest, 'cpu', target.arch)) visit(dependency)
    }
  }
  for (const name of ROOT_PACKAGES) {
    if (!available.has(name)) throw new Error(`desktop package set: packed inputs omit ${name}`)
    visit(name)
  }
  return [...selected.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, packed]) => packed)
}

function packedManifest(tarball: string): Record<string, unknown> {
  const value: unknown = JSON.parse(capture('tar', ['-xOzf', tarball, 'package/package.json']))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`desktop package set: ${tarball} has no package manifest`)
  }
  return value as Record<string, unknown>
}

function packedPackages(inputs: readonly string[]): Map<string, PackedDesktopPackage> {
  const available = new Map<string, PackedDesktopPackage>()
  for (const input of inputs) {
    const tarballs = readdirSync(input).filter(file => file.endsWith('.tgz')).sort()
    if (tarballs.length === 0) throw new Error(`desktop package set: ${input} contains no tarballs`)
    for (const file of tarballs) {
      const tarball = join(input, file)
      const manifest = packedManifest(tarball)
      const name = manifest.name
      if (typeof name !== 'string' || name === '') throw new Error(`desktop package set: ${tarball} has no package name`)
      if (available.has(name)) throw new Error(`desktop package set: duplicate packed package ${name}`)
      available.set(name, { tarball, manifest })
    }
  }
  return available
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** The pins production Desktop packaging verifies the built-in plugin archives against. */
export interface DesktopPluginPins {
  /** The CLI anchor's `dependencies`, where each built-in plugin's exact npm version is read. */
  readonly dependencies: Readonly<Record<string, unknown>>
  /** Repository lockfile text containing the SHA-512 integrity of each pinned version. */
  readonly lockfile: string
}

/**
 * Verify each checked-in built-in plugin archive against the CLI anchor's exact npm version and the lockfile's
 * registry or workspace-pinned archive integrity for that version before adding it to the local runtime.
 * @param available - Prepared archives indexed by package name.
 * @param pins - The CLI anchor's dependencies and the repository lockfile.
 * @param plugins - Built-in plugin package names; defaults to every {@link BUNDLED_PLUGIN_ARCHIVES} entry.
 */
export function assertPinnedDesktopPluginPackages(
  available: ReadonlyMap<string, PackedDesktopPackage>,
  pins: DesktopPluginPins,
  plugins: readonly string[] = BUNDLED_PLUGIN_ARCHIVES.map(archive => archive.name),
): void {
  const lock = record(yaml.load(pins.lockfile))
  const locked = record(lock?.packages)
  const overrides = record(lock?.overrides)
  for (const name of plugins) {
    const specifier = pins.dependencies[name]
    if (typeof specifier !== 'string') throw new Error(`desktop package set: the CLI anchor omits the built-in ${name} pin`)
    if (!EXACT_VERSION.test(specifier)) throw new Error(`desktop package set: the ${name} pin must be an exact npm version`)
    const packed = available.get(name)
    if (packed === undefined) throw new Error(`desktop package set: missing built-in ${name} archive`)
    const key = `${name}@${specifier}`
    const override = overrides?.[key]
    const directory = BUNDLED_PLUGIN_ARCHIVES.find(archive => archive.name === name)?.directory
    const expected = `file:apps/desktop/resources/${directory}/${basename(packed.tarball)}`
    if (override !== undefined && (directory === undefined || override !== expected)) {
      throw new Error(`desktop package set: unexpected ${name} lockfile override`)
    }
    const resolution = record(record(locked?.[override === undefined ? key : `${name}@${expected}`])?.resolution)
    if (override !== undefined && resolution?.tarball !== expected) {
      throw new Error(`desktop package set: unexpected ${name} lockfile tarball`)
    }
    if (typeof resolution?.integrity !== 'string') {
      throw new Error(`desktop package set: the ${name} lockfile pin is missing or mismatched`)
    }
    if (packed.manifest.name !== name || packed.manifest.version !== specifier) {
      throw new Error(`desktop package set: the ${name} archive identity does not match its pin`)
    }
    const integrity = `sha512-${createHash('sha512').update(readFileSync(packed.tarball)).digest('base64')}`
    if (resolution.integrity !== integrity) throw new Error(`desktop package set: ${name} archive integrity mismatch`)
  }
}

/**
 * Require every private Host file used before the Desktop profile can pass its health check.
 * @param files - Tarball paths rooted at `package/`.
 * @returns Nothing.
 */
export function assertDesktopHostPackageFiles(files: readonly string[]): void {
  const available = new Set(files)
  const missing = DESKTOP_HOST_RUNTIME_FILES
    .map(file => `package/${file}`)
    .filter(file => !available.has(file))
  if (missing.length > 0) {
    throw new Error(`desktop package set: ${DESKTOP_HOST_PACKAGE} tarball omits required file(s): ${missing.join(', ')}`)
  }
}

/**
 * Prepare a package set from release tarball directories.
 * @param inputs - Release tarball directories, including the checked-in built-in plugin archive directories.
 * @param output - Destination package-set directory.
 * @param target - Platform and architecture of the installer payload.
 * @param pins - Optional CLI anchor pins and lockfile that production Desktop packaging verifies the built-in plugin
 * archives against.
 */
export function prepareDesktopPackageSet(
  inputs: readonly string[],
  output: string,
  target: ReturnType<typeof desktopTargetPlatform>,
  pins?: DesktopPluginPins,
): void {
  const available = packedPackages(inputs)
  if (pins !== undefined) assertPinnedDesktopPluginPackages(available, pins)
  const selected = selectDesktopPackageClosure(available, target)
  const host = selected.find(packed => packed.manifest.name === DESKTOP_HOST_PACKAGE)
  if (host === undefined) throw new Error(`desktop package set: selected closure omits ${DESKTOP_HOST_PACKAGE}`)
  assertDesktopHostPackageFiles(tarballFiles(host.tarball))
  rmSync(output, { recursive: true, force: true })
  const packageDir = join(output, DESKTOP_PACKAGES_DIR)
  mkdirSync(packageDir, { recursive: true })
  const records: DesktopCorePackageRecord[] = selected.map((packed) => {
    const name = packed.manifest.name
    const version = packed.manifest.version
    if (typeof name !== 'string' || typeof version !== 'string') {
      throw new Error(`desktop package set: ${packed.tarball} has no package identity`)
    }
    const file = basename(packed.tarball)
    const destination = join(packageDir, file)
    copyFileSync(packed.tarball, destination, constants.COPYFILE_EXCL)
    const body = readFileSync(destination)
    return {
      name,
      version,
      file,
      bytes: statSync(destination).size,
      integrity: `sha512-${createHash('sha512').update(body).digest('base64')}`,
    }
  })
  const packageSet = parseDesktopCorePackageSet({ schemaVersion: 1, packages: records })
  writeFileSync(join(output, DESKTOP_PACKAGE_SET_FILE), `${JSON.stringify(packageSet, undefined, 2)}\n`, { mode: 0o600 })
}

function main(): void {
  const buildPaths = resolveDesktopTargetBuildPaths()
  const defaultInputs = [
    buildPaths.packedDsh,
    buildPaths.packedVendor,
    buildPaths.packedLandlock,
    ...BUNDLED_PLUGIN_ARCHIVES.map(archive => join(APP_ROOT, 'resources', archive.directory)),
  ]
  const { values } = parseArgs({
    options: { from: { type: 'string', multiple: true }, out: { type: 'string' } },
    allowPositionals: false,
  })
  const inputs = (values.from ?? defaultInputs).map(path => resolve(REPOSITORY_ROOT, path))
  const output = values.out === undefined ? buildPaths.packageSet : resolve(REPOSITORY_ROOT, values.out)
  const cli = record(JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'apps/cli/package.json'), 'utf8')))
  const dependencies = record(cli?.dependencies)
  if (dependencies === undefined) throw new Error('desktop package set: the CLI anchor declares no dependencies')
  prepareDesktopPackageSet(inputs, output, desktopTargetPlatform(resolveDesktopBuildTarget()), {
    dependencies, lockfile: readFileSync(join(REPOSITORY_ROOT, 'pnpm-lock.yaml'), 'utf8'),
  })
  console.log(`desktop package set: prepared ${output}`)
}

if (import.meta.main) main()
