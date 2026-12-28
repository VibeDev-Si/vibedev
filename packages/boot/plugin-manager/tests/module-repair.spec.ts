/**
 * VibeDev fork: stopping processes that run from a profile's packages, and finding and re-importing packages a
 * failed pnpm run left half deleted (the dsh-film EPERM incident), without deleting anything a user runs.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { expect, it, onTestFinished } from 'vitest'
import { isInside, moduleProcesses, stopModuleProcesses, type ProcessRow } from '../src/module-processes.ts'
import {
  discardQuarantine, importedPackageDirs, incompletePackages, incompleteReason, quarantinePackages, returnFromQuarantine,
} from '../src/module-integrity.ts'
import { changesModules, runProfilePnpm } from '../src/operations.ts'

const MODULES = 'C:\\Users\\me\\.vibedev-app\\profiles\\desktop\\node_modules'

/** The process tree of the incident: the Host runs Bun from the profile and the island through a runner. */
const ROWS: ProcessRow[] = [
  { pid: 1, parentPid: 0, executablePath: 'C:\\vd\\VibeDev.exe' },
  { pid: 10, parentPid: 1, executablePath: 'C:\\vd\\VibeDev.exe' },
  { pid: 11, parentPid: 10, executablePath: `${MODULES}\\@oven\\bun-windows-x64\\bin\\bun.exe` },
  { pid: 12, parentPid: 11, executablePath: `${MODULES}\\@oven\\bun-windows-x64\\bin\\bun.exe` },
  { pid: 13, parentPid: 10, executablePath: 'C:\\vd\\VibeDev.exe' },
  { pid: 14, parentPid: 13, executablePath: `${MODULES.toUpperCase()}\\@VIBEDEV-SI\\DSH-ISLAND\\bin\\island.exe` },
  { pid: 15, parentPid: 10, executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
  { pid: 16, parentPid: 10 },
  // Not the Host's: another VibeDev, or a terminal the user started Bun from in the same profile.
  { pid: 20, parentPid: 0, executablePath: `${MODULES}\\@oven\\bun-windows-x64\\bin\\bun.exe` },
  { pid: 21, parentPid: 20, executablePath: `${MODULES}\\dsh-film\\helper.exe` },
  // The profile directory itself and a sibling profile are not inside node_modules.
  { pid: 17, parentPid: 10, executablePath: 'C:\\Users\\me\\.vibedev-app\\profiles\\desktop\\tool.exe' },
  { pid: 18, parentPid: 10, executablePath: 'C:\\Users\\me\\.vibedev-app\\profiles\\desktop\\node_modules2\\x.exe' },
]

it('selects only the Host descendants whose executable lies inside node_modules, outermost first', () => {
  expect(moduleProcesses(ROWS, 10, MODULES, 'win32')).toEqual([
    { pid: 11, executablePath: `${MODULES}\\@oven\\bun-windows-x64\\bin\\bun.exe` },
    { pid: 14, executablePath: `${MODULES.toUpperCase()}\\@VIBEDEV-SI\\DSH-ISLAND\\bin\\island.exe` },
  ])
  // A cycle in the parent links cannot loop the walk.
  expect(moduleProcesses([{ pid: 5, parentPid: 5 }, { pid: 6, parentPid: 7 }, { pid: 7, parentPid: 6 }], 6, MODULES, 'win32')).toEqual([])
  expect(isInside(MODULES, MODULES, 'win32')).toBe(false)
  expect(isInside('/p/node_modules', '/p/node_modules/a/bin', 'linux')).toBe(true)
  expect(isInside('/p/node_modules', '/P/NODE_MODULES/a/bin', 'linux')).toBe(false)
})

it('stops the selected processes and waits for them on Windows only', async () => {
  const terminated: number[] = []
  const running = new Set([11, 14])
  const internals = {
    platform: 'win32' as const, rootPid: 10, list: () => Promise.resolve(ROWS), waitMs: 1000,
    terminate: (pid: number) => { terminated.push(pid); setTimeout(() => running.delete(pid), 30); return Promise.resolve() },
    alive: (pid: number) => running.has(pid),
  }
  expect((await stopModuleProcesses(MODULES, internals)).map(item => item.pid)).toEqual([11, 14])
  expect(terminated).toEqual([11, 14])
  expect(running.size).toBe(0)
  const listed: string[] = []
  expect(await stopModuleProcesses(MODULES, { ...internals, platform: 'linux', list: () => { listed.push('x'); return Promise.resolve(ROWS) } })).toEqual([])
  expect(listed).toEqual([])
})

it.runIf(process.platform === 'win32')('lists real processes and finds none of this test inside a fresh directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'module-processes-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  expect(await stopModuleProcesses(join(dir, 'node_modules'))).toEqual([])
}, 30_000)

it('reads which pnpm commands may rewrite node_modules', () => {
  expect(changesModules(['add', 'dsh-film', '--save-exact'])).toBe(true)
  expect(changesModules(['--silent', 'remove', 'dsh-film'])).toBe(true)
  expect(changesModules(['install', '--frozen-lockfile'])).toBe(true)
  expect(changesModules(['view', 'dsh-film'])).toBe(false)
  expect(changesModules(['config', 'get', 'registry'])).toBe(false)
  expect(changesModules([])).toBe(false)
})

it('reads the package a failed run was importing from pnpm output, inside node_modules only', () => {
  // Parse the same EPERM diagnostics with the current host's separators.
  const modules = join(tmpdir(), 'vibedev-test-profile', 'node_modules')
  const film = join(modules, 'dsh-film')
  const other = join(tmpdir(), 'elsewhere', 'node_modules', 'x')
  const output = [
    `[ERR_PNPM_EPERM] [importPackage ${film}] EPERM: operation not permitted, rename '${film}_tmp_82708_4' -> '${film}'`,
    `[importPackage ${other}] EPERM`,
    `[importPackage ${film}] EPERM`,
  ].join('\n')
  expect(importedPackageDirs(output, modules)).toEqual([film])
})

/** A dsh-film-shaped package directory as its tarball installs it. */
function writeFilm(dir: string, version = '1.0.0'): void {
  for (const sub of ['lib', 'client', 'apps/toonflow/build/web', 'apps/toonflow/build/server']) mkdirSync(join(dir, sub), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-film', version, main: 'lib/index.js', files: ['lib', 'client', 'apps', 'cordis.patch.yml', 'notes/unshipped.txt'],
    exports: { '.': { types: './lib/index.js', default: './lib/index.js' }, './client': './client/client.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(dir, 'lib/index.js'), 'export {}\n')
  writeFileSync(join(dir, 'client/client.js'), 'export {}\n')
  writeFileSync(join(dir, 'apps/toonflow/build/web/index.html'), '<!doctype html>\n')
  writeFileSync(join(dir, 'apps/toonflow/build/server/film.js'), 'console.log("film")\n')
}

/** What the incident left: every file under apps deleted depth first, the directories that held a working directory kept. */
function halfDelete(dir: string): void {
  rmSync(join(dir, 'apps/toonflow'), { recursive: true, force: true })
  mkdirSync(join(dir, 'apps/toonflow'), { recursive: true })
}

it('reports a half-deleted package and accepts a complete one, whatever its publisher left out of files', () => {
  const root = mkdtempSync(join(tmpdir(), 'module-integrity-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const film = join(root, 'dsh-film')
  writeFilm(film)
  expect(incompleteReason(film)).toBeUndefined()
  expect(incompleteReason(film, '1.0.0')).toBeUndefined()
  expect(incompleteReason(film, '2.0.0')).toBe('version 1.0.0 is installed where the lockfile names 2.0.0')
  halfDelete(film)
  expect(incompleteReason(film)).toBe('apps/toonflow/build/web/index.html is missing')
  // Another package with the same damage is found through the directory its files field ships.
  const other = join(root, 'other')
  mkdirSync(join(other, 'apps/app'), { recursive: true })
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0', files: ['apps'] }))
  expect(incompleteReason(other)).toBe('apps contains no files')
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0', main: 'lib/index.js' }))
  expect(incompleteReason(other)).toBe('its main entry lib/index.js is missing')
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0', exports: { '.': './lib/x.js', './*': './lib/*.js' } }))
  expect(incompleteReason(other)).toBe('its export ./lib/x.js is missing')
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  expect(incompleteReason(other)).toBe('its bundle patch ./cordis.patch.yml is missing')
  rmSync(join(other, 'package.json'))
  expect(incompleteReason(other)).toBe('package.json is missing or unreadable')
  expect(incompleteReason(join(root, 'absent'))).toBe('its directory is missing')
})

it('checks the direct dependencies against the lockfile and skips optional ones that are not installed', () => {
  const profile = mkdtempSync(join(tmpdir(), 'module-integrity-'))
  onTestFinished(() => { rmSync(profile, { recursive: true, force: true }) })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    dependencies: { 'dsh-film': '1.0.0', '@vibedev-si/dsh-vibedev': '0.8.1' }, optionalDependencies: { '@oven/bun-linux-x64': '1.0.0' },
  }))
  writeFileSync(join(profile, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'", 'importers:', '  .:', '    dependencies:',
    '      dsh-film:', '        specifier: 1.0.0', '        version: 1.0.0(@vibedev-si/dsh-vibedev@0.8.1)',
    "      '@vibedev-si/dsh-vibedev':", '        specifier: 0.8.1', '        version: 0.8.1', '',
  ].join('\n'))
  writeFilm(join(profile, 'node_modules/dsh-film'))
  // The failed run had already imported the version the restored lockfile no longer names.
  const vibedev = join(profile, 'node_modules/@vibedev-si/dsh-vibedev')
  mkdirSync(vibedev, { recursive: true })
  writeFileSync(join(vibedev, 'package.json'), JSON.stringify({ name: '@vibedev-si/dsh-vibedev', version: '0.11.6' }))
  expect(incompletePackages(profile)).toEqual([
    { name: '@vibedev-si/dsh-vibedev', dir: vibedev, reason: 'version 0.11.6 is installed where the lockfile names 0.8.1' },
  ])
  writeFileSync(join(vibedev, 'package.json'), JSON.stringify({ name: '@vibedev-si/dsh-vibedev', version: '0.8.1' }))
  expect(incompletePackages(profile)).toEqual([])
  halfDelete(join(profile, 'node_modules/dsh-film'))
  // A transitive package the failed run names is checked too; one it was adding and never wrote is not damage.
  const bun = join(profile, 'node_modules/@oven/bun-windows-x64')
  mkdirSync(join(bun, 'bin'), { recursive: true })
  writeFileSync(join(bun, 'package.json'), JSON.stringify({ name: '@oven/bun-windows-x64', version: '1.0.0', files: ['bin'] }))
  const output = `[importPackage ${bun}] EPERM\n[importPackage ${join(profile, 'node_modules/new-package')}] EPERM`
  expect(incompletePackages(profile, [output]).map(pkg => [pkg.name, pkg.reason])).toEqual([
    ['dsh-film', 'apps/toonflow/build/web/index.html is missing'],
    ['@oven/bun-windows-x64', 'bin contains no files'],
  ])
})

it('moves an incomplete package aside atomically and can put it back', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'module-integrity-'))
  onTestFinished(() => { rmSync(profile, { recursive: true, force: true }) })
  const film = join(profile, 'node_modules/dsh-film')
  writeFilm(film)
  halfDelete(film)
  const pkg = { name: 'dsh-film', dir: film, reason: 'x' }
  const quarantine = await quarantinePackages(profile, [pkg, { name: 'gone', dir: join(profile, 'node_modules/gone'), reason: 'y' }])
  expect(quarantine.failed).toEqual([])
  expect(quarantine.moved).toHaveLength(1)
  expect(existsSync(film)).toBe(false)
  expect(existsSync(join(quarantine.moved[0]!.to, 'lib/index.js'))).toBe(true)
  await returnFromQuarantine(quarantine.moved[0]!)
  expect(existsSync(join(film, 'lib/index.js'))).toBe(true)
  await discardQuarantine(quarantine)
  expect(existsSync(quarantine.root)).toBe(false)
})

/** The pnpm the desktop application ships, run as the plugin manager runs it. */
const PNPM = fileURLToPath(new URL('../../../../apps/desktop/node_modules/pnpm/bin/pnpm.mjs', import.meta.url))

it('re-imports a half-deleted hoisted package with real pnpm once it is moved aside, and only then', async () => {
  const root = await realpath(mkdtempSync(join(tmpdir(), 'module-repair-')))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  // A packed dsh-film-shaped package and a second package that must stay untouched, installed offline from tarballs.
  for (const [name, write] of [['film', (dir: string) => { writeFilm(dir) }], ['sibling', (dir: string) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sibling', version: '1.0.0', main: 'index.js' }))
    writeFileSync(join(dir, 'index.js'), 'module.exports = 1\n')
  }]] as const) {
    const source = join(root, 'src', name)
    write(source)
    mkdirSync(join(source, 'docs'), { recursive: true })
    await execa(process.execPath, [PNPM, 'pack', '--pack-destination', root], { cwd: source })
  }
  const profile = join(root, 'profile')
  mkdirSync(profile)
  writeFileSync(join(root, 'anchor.json'), JSON.stringify({ name: 'installation', dependencies: {} }))
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile', private: true, dependencies: {
    'dsh-film': 'file:../dsh-film-1.0.0.tgz', sibling: 'file:../sibling-1.0.0.tgz',
  } }))
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  const pnpm = (args: string[]) => execa(process.execPath, [PNPM, ...args], { cwd: profile, reject: false })
  expect((await pnpm(['install'])).exitCode).toBe(0)
  const film = join(profile, 'node_modules/dsh-film')
  const marker = join(profile, 'node_modules/sibling/MARKER')
  writeFileSync(marker, 'kept')
  expect(incompletePackages(profile)).toEqual([])
  halfDelete(film)
  expect(incompletePackages(profile).map(pkg => pkg.name)).toEqual(['dsh-film'])
  // What the incident showed: pnpm trusts its own record and leaves the half-deleted directory as it is.
  expect((await pnpm(['install', '--frozen-lockfile'])).exitCode).toBe(0)
  expect(incompletePackages(profile).map(pkg => pkg.name)).toEqual(['dsh-film'])
  // The repair: move it aside, then install the lockfile with the repeat-install shortcut off, as the manager runs it.
  const broken = incompletePackages(profile)
  const quarantine = await quarantinePackages(profile, broken)
  expect(quarantine.moved).toHaveLength(1)
  const run = await runProfilePnpm({ profile: 'test', dir: profile, installAnchor: join(root, 'anchor.json'), cwd: root },
    ['install', '--frozen-lockfile', '--config.optimistic-repeat-install=false'],
    { execution: 'service', command: process.execPath, args: [PNPM], outputBytes: 65536, activateNewBundles: false,
      beforeModulesChange: () => Promise.resolve(['dsh: (test) released module files']) })
  expect(run.exitCode, run.output).toBe(0)
  // The notices go to the run's log and stream, not into the output a failure is classified from.
  expect(run.output).not.toContain('released module files')
  expect(readFileSync(run.logPath, 'utf8')).toContain('dsh: (test) released module files')
  await discardQuarantine(quarantine)
  expect(incompletePackages(profile)).toEqual([])
  expect(existsSync(join(film, 'apps/toonflow/build/server/film.js'))).toBe(true)
  // Nothing else was imported again, and no stray directory is left in node_modules.
  expect(existsSync(marker)).toBe(true)
  expect(readdirSync(join(profile, 'node_modules')).filter(name => !name.startsWith('.')).sort()).toEqual(['dsh-film', 'sibling'])
}, 120_000)
