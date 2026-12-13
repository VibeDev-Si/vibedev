/**
 * VibeDev fork: the checks `scripts/vibedev/linux-appimage.ts` runs on the Linux x64 AppImage before the `linux` job of
 * `.github/workflows/vibedev-release.yml` attaches it to the draft release (and before `vibedev-linux-verify.yml` keeps
 * it). The AppImage itself is only built on Linux CI; these cases cover each rule on hand-made inputs, and the AppRun
 * rule on the launcher the pinned electron-builder generates.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  appImageHeaderProblem, appRunProblems, appUpdateProblems, desktopEntryProblems, elfX64Problem, findLinuxArtifacts,
  linuxFeedProblems, linuxProductionFeedUrl, linuxRecordProblems, listTree, loadedPages, pathsEndingWith, sharpProbeMatches,
  treeProblems,
} from './linux-appimage.ts'

const VERSION = '0.3.0-alpha.1.20261212.3'
const APPIMAGE = `vibedev-${VERSION}-linux-x86_64.AppImage`
const COMMIT = 'c'.repeat(40)
const FEED_URL = 'https://download.vibedev.studio/dsh-desk/feeds/linux-x64/'
const SHA512 = Buffer.alloc(64, 7).toString('base64')

/** The start of an ELF file: 64-bit, little-endian, the given machine; `appImage` adds the type 2 AppImage magic. */
function elf(machine = 0x3e, appImage = true): Buffer {
  const bytes = Buffer.alloc(64)
  bytes.writeUInt32BE(0x7f454c46, 0)
  bytes[4] = 2
  bytes[5] = 1
  if (appImage) bytes.write('AI\x02', 8, 'latin1')
  bytes.writeUInt16LE(machine, 18)
  return bytes
}

function feed(overrides: Record<string, unknown> = {}, file: Record<string, unknown> = {}): string {
  const entry = { url: APPIMAGE, sha512: SHA512, size: 4096, blockMapSize: 321, ...file }
  const lines = Object.entries({ version: VERSION, files: [entry], path: APPIMAGE, sha512: SHA512, releaseDate: '2026-12-12T00:00:00.000Z', ...overrides })
    .filter(([, value]) => value !== undefined)
  return `${JSON.stringify(Object.fromEntries(lines))}\n`
}

const EXPECTED_FEED = { version: VERSION, appImage: APPIMAGE, sha512: SHA512, size: 4096 }
const RECORD = {
  schemaVersion: 1, target: 'linux-x64', version: VERSION, environment: 'production', channel: 'stable',
  publicUrl: FEED_URL, commit: COMMIT, dirty: false,
}

describe('findLinuxArtifacts', () => {
  const names = [APPIMAGE, 'stable-linux.yml', 'linux-x64-release.json', 'linux-unpacked', 'builder-debug.yml']

  it('picks the AppImage of the build version, its one feed and the completion record', () => {
    expect(findLinuxArtifacts(names, VERSION)).toEqual({ appImage: APPIMAGE, feed: 'stable-linux.yml', channel: 'stable', record: 'linux-x64-release.json' })
    const develop = names.map(name => name === 'stable-linux.yml' ? 'develop-linux.yml' : name)
    expect(findLinuxArtifacts(develop, VERSION)).toMatchObject({ feed: 'develop-linux.yml', channel: 'develop' })
  })

  it.each([
    ['no AppImage', names.filter(name => name !== APPIMAGE), /expected exactly vibedev-.*-linux-x86_64\.AppImage, found no AppImage/u],
    ['another version', [...names.filter(name => name !== APPIMAGE), 'vibedev-0.3.0-alpha.1.20261212.2-linux-x86_64.AppImage'], /found vibedev-0\.3\.0-alpha\.1\.20261212\.2/u],
    ['a second AppImage', [...names, 'vibedev-0.3.0-alpha.1.20261211.1-linux-x86_64.AppImage'], /expected exactly/u],
    ['no feed', names.filter(name => name !== 'stable-linux.yml'), /found none/u],
    ['two feeds', [...names, 'nightly-linux.yml'], /found stable-linux\.yml, nightly-linux\.yml/u],
    ['no completion record', names.filter(name => name !== 'linux-x64-release.json'), /missing linux-x64-release\.json/u],
  ])('refuses a directory with %s', (_label, listing, message) => {
    expect(() => findLinuxArtifacts(listing, VERSION)).toThrow(message)
  })
})

describe('AppImage and ELF headers', () => {
  it('accepts an x86-64 type 2 AppImage', () => {
    expect(appImageHeaderProblem(elf())).toBeUndefined()
    expect(elfX64Problem(elf(0x3e, false))).toBeUndefined()
  })

  it('refuses other files', () => {
    expect(appImageHeaderProblem(elf(0x3e, false))).toMatch(/no type 2 AppImage magic/u)
    expect(appImageHeaderProblem(elf(0xb7))).toMatch(/is not x86-64/u)
    expect(appImageHeaderProblem(Buffer.from('#!/bin/sh\n'))).toBe('not an ELF file')
    const thirtyTwo = elf()
    thirtyTwo[4] = 1
    expect(elfX64Problem(thirtyTwo)).toMatch(/64-bit/u)
  })
})

describe('linuxFeedProblems', () => {
  it('accepts the feed electron-builder writes for the AppImage', () => {
    expect(linuxFeedProblems(feed(), EXPECTED_FEED)).toEqual([])
    expect(linuxFeedProblems(feed({ path: undefined, sha512: undefined }), EXPECTED_FEED)).toEqual([])
  })

  it.each([
    ['another version', feed({ version: '0.3.0-alpha.1.20261212.2' }), /feed version/u],
    ['the payload under the target name', feed({}, { url: `vibedev-${VERSION}-linux-x64.AppImage` }), /feed names vibedev-.*-linux-x64\.AppImage/u],
    ['another digest', feed({}, { sha512: Buffer.alloc(64, 8).toString('base64') }), /SHA-512 differs/u],
    ['another size', feed({}, { size: 4097 }), /feed size 4097/u],
    ['no blockmap size', feed({}, { blockMapSize: undefined }), /no blockMapSize/u],
    ['another path', feed({ path: 'other.AppImage' }), /feed path "other\.AppImage"/u],
    ['another top-level digest', feed({ sha512: 'x' }), /top-level SHA-512/u],
    ['two files', `${JSON.stringify({ version: VERSION, files: [{ url: APPIMAGE }, { url: APPIMAGE }] })}\n`, /exactly one file/u],
    ['no mapping', '- a\n- b\n', /not a YAML mapping/u],
  ])('reports %s', (_label, text, message) => {
    expect(linuxFeedProblems(text, EXPECTED_FEED).join('\n')).toMatch(message)
  })
})

describe('linuxRecordProblems', () => {
  const expected = { version: VERSION, channel: 'stable' as const, publicUrl: FEED_URL, commit: COMMIT }

  it('accepts a clean production record of this commit', () => {
    expect(linuxRecordProblems(RECORD, expected)).toEqual([])
    const { commit: _commit, ...anyCommit } = expected
    expect(linuxRecordProblems(RECORD, anyCommit)).toEqual([])
  })

  it.each([
    ['a dirty tree', { dirty: true }, /dirty is true/u],
    ['the test deployment', { environment: 'test' }, /environment is "test"/u],
    ['another channel', { channel: 'nightly' }, /channel is "nightly"/u],
    ['another feed', { publicUrl: 'https://example.com/feeds/linux-x64/' }, /publicUrl/u],
    ['another commit', { commit: 'd'.repeat(40) }, /commit is "d+"/u],
    ['no commit', { commit: undefined }, /names no commit/u],
    ['another target', { target: 'win-x64' }, /target is "win-x64"/u],
  ])('reports %s', (_label, change, message) => {
    expect(linuxRecordProblems({ ...RECORD, ...change }, expected).join('\n')).toMatch(message)
  })

  it('reads the production Linux feed the packaging embeds', () => {
    expect(linuxProductionFeedUrl()).toBe(FEED_URL)
  })
})

describe('appUpdateProblems', () => {
  const config = (channel = 'stable', url = FEED_URL, provider = 'generic'): string =>
    `provider: ${provider}\nurl: ${url}\nchannel: ${channel}\nupdaterCacheDirName: vibedevapp-desktop-updater\n`

  it('accepts the generic production feed of the packaged channel', () => {
    expect(appUpdateProblems(config(), { publicUrl: FEED_URL, channel: 'stable' })).toEqual([])
  })

  it('reports another channel, feed or provider', () => {
    expect(appUpdateProblems(config('nightly'), { publicUrl: FEED_URL, channel: 'stable' })).toEqual(['app-update.yml channel is nightly, expected stable'])
    expect(appUpdateProblems(config('stable', 'https://example.com/'), { publicUrl: FEED_URL, channel: 'stable' })[0]).toMatch(/url is https:\/\/example\.com\//u)
    expect(appUpdateProblems(config('stable', FEED_URL, 'github'), { publicUrl: FEED_URL, channel: 'stable' })).toEqual(['app-update.yml provider is github'])
    expect(appUpdateProblems('', { publicUrl: FEED_URL, channel: 'stable' })).toEqual(['app-update.yml is not a YAML mapping'])
  })
})

describe('desktopEntryProblems', () => {
  // The entry electron-builder 26.17 computes for linux.executableName `vibedev`, executableArgs [] and the vibedev-app scheme.
  const entry = [
    '[Desktop Entry]', 'Name=VibeDev', 'Exec=AppRun %U', 'Terminal=false', 'Type=Application', 'Icon=vibedev',
    'StartupWMClass=VibeDev', `X-AppImage-Version=${VERSION}`, 'MimeType=x-scheme-handler/vibedev-app;', 'Categories=Development;', '',
  ].join('\n')

  it('accepts the entry that starts AppRun and claims the scheme', () => {
    expect(desktopEntryProblems(entry)).toEqual([])
  })

  it('reports a forced --no-sandbox, another executable, a missing scheme or name', () => {
    expect(desktopEntryProblems(entry.replace('Exec=AppRun %U', 'Exec=AppRun --no-sandbox %U'))).toEqual(['desktop entry forces --no-sandbox'])
    expect(desktopEntryProblems(entry.replace('Exec=AppRun %U', 'Exec=/opt/VibeDev/vibedev %U'))).toEqual(['desktop entry Exec is /opt/VibeDev/vibedev %U'])
    expect(desktopEntryProblems(entry.replace('MimeType=x-scheme-handler/vibedev-app;\n', ''))).toEqual(['desktop entry does not claim x-scheme-handler/vibedev-app'])
    expect(desktopEntryProblems(entry.replace('Name=VibeDev', 'Name=DeepSeek Harness'))).toEqual(['desktop entry Name is DeepSeek Harness'])
  })
})

describe('appRunProblems', () => {
  // The AppRun the pinned electron-builder writes into every static-runtime AppImage (apps/desktop's app-builder-lib).
  const generated = (): string => {
    const require = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))
    const { generateAppRunScript } = require('app-builder-lib/out/targets/appimage/appImageUtil.js') as {
      readonly generateAppRunScript: (config: Record<string, string>) => string
    }
    return generateAppRunScript({
      DesktopFileName: 'vibedev.desktop', ExecutableName: 'vibedev', ProductName: 'VibeDev', ProductFilename: 'VibeDev',
      ResourceName: 'appimagekit-vibedev',
    })
  }

  it('accepts the launcher electron-builder generates for the vibedev executable', () => {
    expect(appRunProblems(generated())).toEqual([])
  })

  it('reports a launcher without the sandbox probe or for another executable', () => {
    expect(appRunProblems(generated().replaceAll('unshare -Ur true', 'true'))).toEqual(['AppRun has no user-namespace probe for the Chromium sandbox'])
    expect(appRunProblems(generated().replace('BIN="$APPDIR/vibedev"', 'BIN="$APPDIR/deepseek-harness"'))).toEqual(['AppRun does not start $APPDIR/vibedev'])
  })
})

describe('listTree and treeProblems', () => {
  function tree(files: Readonly<Record<string, string>>): string {
    const root = mkdtempSync(join(tmpdir(), 'vibedev-linux-tree-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), contents)
    }
    return root
  }
  const unpacked = { 'vibedev': 'elf', 'resources/app.asar': 'asar', 'resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run': 'run' }

  it('accepts an AppImage tree that adds its launcher and entry to every unpacked file', () => {
    const extracted = listTree(tree({ ...unpacked, 'AppRun': '#!/bin/bash', 'vibedev.desktop': '[Desktop Entry]', 'usr/share/icons/vibedev.png': 'png' }))
    expect(treeProblems(listTree(tree(unpacked)), extracted)).toEqual([])
    expect(pathsEndingWith(extracted, '@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run'))
      .toEqual(['resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run'])
    expect(pathsEndingWith(extracted, 'linux-x64/bin/landlock')).toEqual([])
  })

  it('reports a file the AppImage lacks or holds with another size, listing at most 20', () => {
    const smoked = listTree(tree(unpacked))
    expect(treeProblems(smoked, listTree(tree({ 'vibedev': 'elf', 'resources/app.asar': 'asar!' })))).toEqual([
      'resources/app.asar differs between linux-unpacked and the AppImage',
      'resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run is missing from the AppImage',
    ])
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`resources/file-${index}`, 'x']))
    const problems = treeProblems(listTree(tree(many)), listTree(tree({})))
    expect(problems).toHaveLength(21)
    expect(problems.at(-1)).toBe('5 more differences')
  })

  it.skipIf(process.platform === 'win32')('compares executable bits and link targets', () => {
    const smoked = tree(unpacked)
    chmodSync(join(smoked, 'vibedev'), 0o755)
    symlinkSync('vibedev', join(smoked, 'resources', 'link'))
    const extracted = tree(unpacked)
    symlinkSync('other', join(extracted, 'resources', 'link'))
    expect(treeProblems(listTree(smoked), listTree(extracted))).toEqual([
      'resources/link differs between linux-unpacked and the AppImage',
      'vibedev differs between linux-unpacked and the AppImage',
    ])
  })
})

describe('loadedPages', () => {
  it('lists page targets that hold a document', () => {
    expect(loadedPages([
      { type: 'page', url: 'vibedev-app://app/' },
      { type: 'page', url: 'file:///tmp/.mount_vibedev/resources/app.asar/lib/welcome/index.html' },
      { type: 'page', url: 'about:blank' },
      { type: 'page', url: '' },
      { type: 'page', url: 'devtools://devtools/bundled/inspector.html' },
      { type: 'service_worker', url: 'https://chat.vibedev.studio/sw.js' },
      'noise',
    ])).toEqual(['vibedev-app://app/', 'file:///tmp/.mount_vibedev/resources/app.asar/lib/welcome/index.html'])
    expect(loadedPages({ type: 'page', url: 'vibedev-app://app/' })).toEqual([])
  })
})

describe('sharpProbeMatches', () => {
  it('accepts a 2×2 round trip through the Linux Electron sharp distribution', () => {
    expect(sharpProbeMatches({ sharp: '0.35.4-electron.1', width: 2, height: 2 })).toBe(true)
    expect(sharpProbeMatches({ sharp: '0.35.4', width: 2, height: 2 })).toBe(true)
    expect(sharpProbeMatches({ width: 2, height: 2 })).toBe(true)
  })

  it('refuses the official sharp or another image', () => {
    expect(sharpProbeMatches({ sharp: '0.34.5', width: 2, height: 2 })).toBe(false)
    expect(sharpProbeMatches({ sharp: '0.35.4-electron.1', width: 1, height: 2 })).toBe(false)
  })
})
