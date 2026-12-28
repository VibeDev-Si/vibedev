import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP_HOST_RUNTIME_FILES, DESKTOP_PACKAGES_DIR } from '../src/core-package-set.ts'
import {
  BUNDLED_PLUGIN_ARCHIVES,
  assertDesktopHostPackageFiles,
  assertPinnedDesktopPluginPackages,
  prepareDesktopPackageSet,
  selectDesktopPackageClosure,
  type PackedDesktopPackage,
} from '../scripts/prepare-package-set.ts'

function packed(name: string, manifest: Record<string, unknown> = {}): PackedDesktopPackage {
  return { tarball: `${name}.tgz`, manifest: { name, version: '1.0.0', ...manifest } }
}

describe('desktop package-set selection', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('does not select a packaging target when imported as a library', async () => {
    vi.stubEnv('DSH_DESKTOP_TARGET_PLATFORM', 'linux')
    vi.stubEnv('DSH_DESKTOP_TARGET_ARCH', 'x64')
    vi.resetModules()
    await expect(import('../scripts/prepare-package-set.ts')).resolves.toHaveProperty('prepareDesktopPackageSet')
  })

  it('includes only the available internal production closure', () => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: { '@deepseek-ai/dsh-base': '^1.0.0', external: '^2.0.0' },
        optionalDependencies: { '@deepseek-ai/platform-package': '1.0.0', '@deepseek-ai/missing-platform': '1.0.0' },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host', {
        dependencies: { '@deepseek-ai/dsh': '^1.0.0' },
      })],
      ['@deepseek-ai/dsh-base', packed('@deepseek-ai/dsh-base', {
        peerDependencies: { '@deepseek-ai/cordis': '^1.0.0' },
      })],
      ['@deepseek-ai/cordis', packed('@deepseek-ai/cordis')],
      ['@deepseek-ai/platform-package', packed('@deepseek-ai/platform-package')],
      ['@deepseek-ai/unused', packed('@deepseek-ai/unused')],
    ])
    expect(selectDesktopPackageClosure(available, { platform: 'win32', arch: 'x64' }).map(entry => entry.manifest.name)).toEqual([
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh',
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-desktop-host',
      '@deepseek-ai/platform-package',
    ])
  })

  it.each([
    '@deepseek-ai/dsh-base', '@deepseek-ai/cordis', '@deepseek-ai/node-addon-system',
  ])('rejects required prepared package %s absent from the packed release inputs', (dependency) => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: { [dependency]: '^1.0.0' },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host', {
        dependencies: { '@deepseek-ai/dsh': '^1.0.0' },
      })],
    ])
    expect(() => selectDesktopPackageClosure(available, { platform: 'win32', arch: 'x64' })).toThrow(/unpacked package/u)
    expect(() => selectDesktopPackageClosure(new Map([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh')],
    ]), { platform: 'win32', arch: 'x64' })).toThrow(/omit @deepseek-ai\/dsh-desktop-host/u)
  })

  it('leaves independently published Office packages to npm resolution', () => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: {
          '@deepseek-ai/libreoffice-kit': '0.0.1',
          '@deepseek-ai/libreoffice-kit-wasm': '0.0.1',
        },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host')],
    ])
    expect(selectDesktopPackageClosure(available, { platform: 'win32', arch: 'x64' }).map(entry => entry.manifest.name)).toEqual([
      '@deepseek-ai/dsh', '@deepseek-ai/dsh-desktop-host',
    ])
  })

  it('requires both Desktop Host and public CLI entries', () => {
    const files = [
      'package/lib/index.js',
      'package/lib/cli.js',
      'package/cordis.patch.yml',
    ]
    expect(() => {
      assertDesktopHostPackageFiles(files)
    }).not.toThrow()
    expect(() => { assertDesktopHostPackageFiles(files.slice(0, 2)) }).toThrow(/cordis\.patch\.yml/u)
    expect(() => {
      assertDesktopHostPackageFiles(files.slice(1))
    }).toThrow(/lib\/index\.js/u)
    expect(() => { assertDesktopHostPackageFiles(files.slice(0, 1)) }).toThrow(/lib\/cli\.js/u)
  })

  it.each(BUNDLED_PLUGIN_ARCHIVES.map(archive => archive.name))('requires the built-in %s archive in the local production closure', (name) => {
    const available = new Map([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', { dependencies: { [name]: '1.0.0' } })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host')],
    ])
    expect(() => selectDesktopPackageClosure(available, { platform: 'win32', arch: 'x64' })).toThrow(/unpacked package/u)
    available.set(name, packed(name))
    expect(selectDesktopPackageClosure(available, { platform: 'win32', arch: 'x64' })
      .some(entry => entry.manifest.name === name)).toBe(true)
  })
})

describe('locked built-in plugin archives', () => {
  it('ships FK Claude, the account plugin, Messages, remote access and the guide, each from its own resources directory', () => {
    expect(BUNDLED_PLUGIN_ARCHIVES).toEqual([
      { name: '@vibedev-si/dsh-cc', directory: 'bundled-fk-claude' },
      { name: '@vibedev-si/dsh-vibedev', directory: 'bundled-account' },
      { name: '@vibedev-si/dsh-vibedev-messages', directory: 'bundled-messages' },
      { name: '@vibedev-si/dsh-vibedev-remote-access', directory: 'bundled-remote-access' },
      { name: '@vibedev-si/dsh-vibedev-super', directory: 'bundled-guide' },
    ])
  })

  it.each(BUNDLED_PLUGIN_ARCHIVES.map(archive => archive.name))(
    'verifies the exact npm version, identity and complete archive bytes of %s against the lockfile before packaging',
    (name) => {
      const dir = mkdtempSync(join(tmpdir(), 'desktop-plugin-archive-'))
      try {
        const version = '0.2.8-us.3'
        const tarball = join(dir, 'plugin.tgz')
        const bytes = Buffer.from('fixture archive bytes')
        writeFileSync(tarball, bytes)
        const available = new Map([[name, { tarball, manifest: { name, version } }]])
        const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
        const lock = JSON.stringify({ packages: { [`${name}@${version}`]: { resolution: { integrity } } } })
        const pins = (specifier: unknown, lockfile = lock) => ({ dependencies: { [name]: specifier }, lockfile })
        const check = (map: ReadonlyMap<string, PackedDesktopPackage>, specifier: unknown, lockfile = lock): void => {
          assertPinnedDesktopPluginPackages(map, pins(specifier, lockfile), [name])
        }
        expect(() => { check(available, version) }).not.toThrow()
        const directory = BUNDLED_PLUGIN_ARCHIVES.find(entry => entry.name === name)!.directory
        const source = `file:apps/desktop/resources/${directory}/plugin.tgz`
        const local = (path: string, sum: string) => JSON.stringify({
          overrides: { [`${name}@${version}`]: path },
          packages: { [`${name}@${path}`]: { resolution: { tarball: path, integrity: sum } } },
        })
        expect(() => { check(available, version, local(source, integrity)) }).not.toThrow()
        expect(() => { check(available, version, local('file:other/plugin.tgz', integrity)) }).toThrow(/override/u)
        expect(() => { check(available, version, local(source, 'sha512-invalid')) }).toThrow(/integrity/u)
        expect(() => { check(new Map(), version) }).toThrow(/missing/u)
        expect(() => { check(available, undefined) }).toThrow(/omits the built-in/u)
        for (const pin of [
          `^${version}`, 'latest', 'file:C:/local/plugin.tgz',
          `https://raw.githubusercontent.com/VibeDev-Si/dsh-vibedev/${'a'.repeat(40)}/bundled/vibedev-si-dsh-vibedev-${version}.tgz`,
        ]) {
          expect(() => { check(available, pin) }, pin).toThrow(/exact npm version/u)
        }
        expect(() => { check(available, version, lock.replace(version, '0.2.0')) }).toThrow(/lockfile/u)
        available.get(name)!.manifest.version = '0.2.0'
        expect(() => { check(available, version) }).toThrow(/identity/u)
        available.get(name)!.manifest.version = version
        writeFileSync(tarball, 'tampered fixture archive')
        expect(() => { check(available, version) }).toThrow(/integrity/u)
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },
  )

  it('checks every built-in plugin by default, so a missing Messages archive stops packaging', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-plugin-archives-'))
    try {
      const available = new Map<string, PackedDesktopPackage>()
      const dependencies: Record<string, string> = {}
      const packages: Record<string, unknown> = {}
      for (const [index, { name }] of BUNDLED_PLUGIN_ARCHIVES.entries()) {
        const tarball = join(dir, `${String(index)}.tgz`)
        const bytes = Buffer.from(`fixture archive ${name}`)
        writeFileSync(tarball, bytes)
        available.set(name, { tarball, manifest: { name, version: '1.0.0' } })
        dependencies[name] = '1.0.0'
        packages[`${name}@1.0.0`] = { resolution: { integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` } }
      }
      const lockfile = JSON.stringify({ packages })
      expect(() => { assertPinnedDesktopPluginPackages(available, { dependencies, lockfile }) }).not.toThrow()
      available.delete('@vibedev-si/dsh-vibedev-messages')
      expect(() => { assertPinnedDesktopPluginPackages(available, { dependencies, lockfile }) })
        .toThrow(/missing built-in @vibedev-si\/dsh-vibedev-messages archive/u)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('keeps exactly the pinned npm tarball of each built-in plugin in its resources directory', () => {
    const cli = JSON.parse(readFileSync(new URL('../../cli/package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> }
    const lockfile = readFileSync(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8')
    const available = new Map<string, PackedDesktopPackage>()
    for (const { name, directory } of BUNDLED_PLUGIN_ARCHIVES) {
      const folder = new URL(`../resources/${directory}/`, import.meta.url)
      const version = cli.dependencies[name]!
      const file = `${name.slice(1).replace('/', '-')}-${version}.tgz`
      expect(readdirSync(folder), directory).toEqual([file])
      available.set(name, { tarball: fileURLToPath(new URL(file, folder)), manifest: { name, version } })
    }
    expect(() => { assertPinnedDesktopPluginPackages(available, { dependencies: cli.dependencies, lockfile }) }).not.toThrow()
  })
})

const macProvider = '@deepseek-ai/dsh-cua-macos'
const webBundle = '@deepseek-ai/dsh-web-app'
const targetManifests = () => new Map<string, PackedDesktopPackage>([
  ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', { dependencies: { [webBundle]: '1.0.0' } })],
  ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host')],
  [webBundle, packed(webBundle, {
    optionalDependencies: { [macProvider]: '1.0.0' }, dependencies: { '@deepseek-ai/dsh-cua': '1.0.0' },
  })],
  ['@deepseek-ai/dsh-cua', packed('@deepseek-ai/dsh-cua')],
  [macProvider, packed(macProvider, { os: ['darwin'] })],
])

it.each([
  ['darwin', 'arm64', true], ['darwin', 'x64', true], ['win32', 'x64', false],
] as const)('selects the CUA native tarball for target %s/%s independently of the host', (platform, arch, included) => {
  const selected = selectDesktopPackageClosure(targetManifests(), { platform, arch }).map(entry => entry.manifest.name)
  expect(selected.includes(macProvider)).toBe(included)
  expect(selected).toContain('@deepseek-ai/dsh-cua')
  expect(selected).toContain(webBundle)
})

it.each([
  [{ cpu: ['arm64'] }, false], [{ os: ['!win32'] }, false], [{ os: ['!linux'] }, true],
  [{ os: [] }, true], [{ os: ['any'] }, true], [{ os: ['any', '!win32'] }, false],
  [{ cpu: ['x64'] }, true],
])('honors optional package platform constraints %j', (constraints, included) => {
  const packages = targetManifests()
  packages.set(macProvider, packed(macProvider, constraints))
  expect(selectDesktopPackageClosure(packages, { platform: 'win32', arch: 'x64' })
    .some(entry => entry.manifest.name === macProvider)).toBe(included)
})

it.each([{ os: 'darwin' }, { cpu: [42] }])('rejects malformed platform constraints %j', (constraints) => {
  const packages = targetManifests()
  packages.set(macProvider, packed(macProvider, constraints))
  expect(() => selectDesktopPackageClosure(packages, { platform: 'win32', arch: 'x64' })).toThrow(/has invalid/u)
})

it('copies no macOS tarball into the Windows package set', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-platform-packages-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const inputs = join(root, 'inputs')
  mkdirSync(inputs)
  for (const [name, entry] of targetManifests()) {
    const stem = name.replace('@deepseek-ai/', '')
    const folder = join(root, stem, 'package')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'package.json'), JSON.stringify(entry.manifest))
    if (name === '@deepseek-ai/dsh-desktop-host') {
      for (const file of DESKTOP_HOST_RUNTIME_FILES) {
        mkdirSync(join(folder, file, '..'), { recursive: true })
        writeFileSync(join(folder, file), '')
      }
    }
    execFileSync('tar', ['-czf', join(inputs, `${stem}.tgz`), '-C', join(folder, '..'), 'package'])
  }
  const output = join(root, 'output')
  prepareDesktopPackageSet([inputs], output, { platform: 'win32', arch: 'x64' })
  expect(readdirSync(join(output, DESKTOP_PACKAGES_DIR))).not.toContain('dsh-cua-macos.tgz')
  prepareDesktopPackageSet([inputs], output, { platform: 'darwin', arch: 'arm64' })
  expect(readFileSync(join(output, DESKTOP_PACKAGES_DIR, 'dsh-cua-macos.tgz')))
    .toEqual(readFileSync(join(inputs, 'dsh-cua-macos.tgz')))
})
