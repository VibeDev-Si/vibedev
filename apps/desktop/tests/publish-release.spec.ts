import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { load } from 'js-yaml'
import {
  describeReleasePlan, feedAssetFor, feedAssetsFor, isPublishTarget, planReleasePublish, publishReleasePlan, readReleaseFeed,
  releaseVersionFromTag,
} from '../scripts/publish-release.ts'
import type { GitHubAsset, ServerRemote } from '../scripts/upload-server.ts'

const PRODUCT = '0.2.1-alpha.2'
const VERSION = '0.2.1-alpha.2.20261013.4'
const TAG = `desktop-v${VERSION}`
const ROOT = '/data/vibedev-download/public'
/** electron-builder writes the payload digest as base64; the server's sha512sum answers hexadecimal. */
const PAYLOAD_HEX = 'a1'.repeat(64)
const PAYLOAD_BASE64 = Buffer.from(PAYLOAD_HEX, 'hex').toString('base64')

function asset(name: string, size = 1024, digest: string | null = `sha256:${'a'.repeat(64)}`): GitHubAsset {
  return { id: name.length, name, size, digest, state: 'uploaded' }
}

function feed(version: string, payload: string, path = true, blockMapSize?: number): string {
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${payload}`,
    `    sha512: ${PAYLOAD_BASE64}`,
    '    size: 1024',
    ...blockMapSize === undefined ? [] : [`    blockMapSize: ${blockMapSize}`],
    ...path ? [`path: ${payload}`] : [],
    'releaseDate: \'2026-10-13T09:00:00.000Z\'',
    '',
  ].join('\n')
}

function sha512(text: string): string {
  return createHash('sha512').update(text).digest('hex')
}

const WINDOWS_ASSETS = [
  asset(`vibedev-${VERSION}-win-x64.exe`, 283862214, `sha256:${'b'.repeat(64)}`),
  asset(`vibedev-${VERSION}-win-x64.exe.blockmap`, 295571, `sha256:${'c'.repeat(64)}`),
  asset('nightly.yml'),
]
const MAC_ASSETS = [
  asset(`vibedev-${VERSION}-mac-arm64.dmg`, 366582618, `sha256:${'d'.repeat(64)}`),
  asset(`vibedev-${VERSION}-mac-arm64.zip`, 356340863, `sha256:${'e'.repeat(64)}`),
  asset(`vibedev-${VERSION}-mac-arm64.zip.blockmap`, 300000, `sha256:${'f'.repeat(64)}`),
  asset('nightly-mac.yml'),
]
/** electron-builder names the AppImage after `x86_64`, not the target, and appends its blockmap to the file itself. */
const LINUX_APPIMAGE = `vibedev-${VERSION}-linux-x86_64.AppImage`
const LINUX_ASSETS = [
  asset(LINUX_APPIMAGE, 412345678, `sha256:${'9'.repeat(64)}`),
  asset('linux-x64-stable-linux.yml'),
  asset('linux-x64-release.json'),
]
const LINUX_FEED = feed(VERSION, LINUX_APPIMAGE, true, 412345)

describe('releaseVersionFromTag', () => {
  it('reads the build version a release tag names', () => {
    expect(releaseVersionFromTag(TAG, PRODUCT)).toBe(VERSION)
  })

  it('refuses a tag that is not a desktop release tag', () => {
    expect(() => releaseVersionFromTag('v0.2.1', PRODUCT)).toThrow('not a desktop-v<version> tag')
    expect(() => releaseVersionFromTag('desktop-v9.9.9', PRODUCT)).toThrow('does not name a build of')
  })
})

describe('planReleasePublish', () => {
  it('publishes the Windows installer, its blockmap, then the rewritten feed for every channel', () => {
    const plan = planReleasePublish({
      assets: WINDOWS_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'win-x64',
      environment: 'production', latest: false, feedText: feed(VERSION, `vibedev-${VERSION}-win-x64.exe`),
    })
    expect(plan.steps.map(step => step.key)).toEqual([
      `dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe`,
      `dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe.blockmap`,
      'dsh-desk/feeds/win-x64/nightly.yml',
      'dsh-desk/feeds/win-x64/stable.yml',
      'dsh-desk/feeds/win-x64/develop.yml',
    ])
    expect(plan.steps.map(step => step.kind)).toEqual(['binary', 'binary', 'feed', 'feed', 'feed'])
    expect(plan.steps.map(step => step.channel)).toEqual([undefined, undefined, 'nightly', 'stable', 'develop'])
    // electron-builder writes a relative payload name; below the feed directory it would 404.
    const rewritten = load(plan.steps[2]?.contents as string) as { files: { url: string; sha512: string }[]; path?: string }
    const payload = `https://download.vibedev.studio/dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe`
    expect(plan.payloadUrl).toBe(payload)
    expect(rewritten.files[0]?.url).toBe(payload)
    expect(rewritten.path).toBe(payload)
    expect(rewritten.files[0]?.sha512).toBe(PAYLOAD_BASE64)
    // Clients up to 0.2.3-alpha.2 read nightly, alpha.3 clients read stable, alpha.4 clients may read develop.
    expect(plan.steps[3]?.contents).toBe(plan.steps[2]?.contents)
    expect(plan.steps[4]?.contents).toBe(plan.steps[2]?.contents)
    // The feed's digest is the strongest check the server can make on the payload.
    expect(plan.steps[0]?.sha512).toBe(PAYLOAD_HEX)
    expect(plan.steps[0]?.sha256).toBe('b'.repeat(64))
  })

  it('publishes the DMG, the update ZIP, its blockmap, then the mac feed for every channel', () => {
    const plan = planReleasePublish({
      assets: MAC_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'mac-arm64',
      environment: 'production', latest: false, feedText: feed(VERSION, `vibedev-${VERSION}-mac-arm64.zip`),
    })
    expect(plan.steps.map(step => step.key)).toEqual([
      `dsh-desk/bin/mac-arm64/vibedev-${VERSION}-mac-arm64.dmg`,
      `dsh-desk/bin/mac-arm64/vibedev-${VERSION}-mac-arm64.zip`,
      `dsh-desk/bin/mac-arm64/vibedev-${VERSION}-mac-arm64.zip.blockmap`,
      'dsh-desk/feeds/mac-arm64/nightly-mac.yml',
      'dsh-desk/feeds/mac-arm64/stable-mac.yml',
      'dsh-desk/feeds/mac-arm64/develop-mac.yml',
    ])
    expect(plan.steps[4]?.contents).toBe(plan.steps[3]?.contents)
    expect(plan.steps[5]?.contents).toBe(plan.steps[3]?.contents)
    // macOS updates run through the ZIP, so that is the file the feed names.
    expect(plan.steps[1]?.sha512).toBe(PAYLOAD_HEX)
    expect(plan.steps[0]?.sha512).toBeUndefined()
    const rewritten = load(plan.steps[5]?.contents as string) as { files: { url: string }[] }
    expect(rewritten.files[0]?.url).toBe(`https://download.vibedev.studio/dsh-desk/bin/mac-arm64/vibedev-${VERSION}-mac-arm64.zip`)
  })

  it('keeps the binaries of both channels in bin/<target>/, not in upstream\'s separate stable directory', () => {
    for (const target of ['win-x64', 'mac-arm64', 'mac-x64'] as const) {
      const windows = target === 'win-x64'
      const base = `vibedev-${VERSION}-${target}`
      const plan = planReleasePublish({
        assets: windows
          ? [asset(`${base}.exe`), asset(`${base}.exe.blockmap`)]
          : [asset(`${base}.dmg`), asset(`${base}.zip`), asset(`${base}.zip.blockmap`)],
        tag: TAG, productVersion: PRODUCT, target, environment: 'production', latest: true,
        feedText: feed(VERSION, `${base}.${windows ? 'exe' : 'zip'}`),
      })
      const binaries = plan.steps.filter(step => step.kind === 'binary').map(step => step.key)
      expect(binaries.every(key => key.startsWith(`dsh-desk/bin/${target}/vibedev-`)), binaries.join()).toBe(true)
      expect(plan.payloadUrl).toBe(`https://download.vibedev.studio/dsh-desk/bin/${target}/${base}.${windows ? 'exe' : 'zip'}`)
      expect(plan.latest?.source).toBe(`dsh-desk/bin/${target}/${base}.${windows ? 'exe' : 'dmg'}`)
      const feeds = plan.steps.filter(step => step.kind === 'feed')
      expect(feeds.map(step => step.key)).toEqual(windows
        ? [`dsh-desk/feeds/${target}/nightly.yml`, `dsh-desk/feeds/${target}/stable.yml`, `dsh-desk/feeds/${target}/develop.yml`]
        : [`dsh-desk/feeds/${target}/nightly-mac.yml`, `dsh-desk/feeds/${target}/stable-mac.yml`, `dsh-desk/feeds/${target}/develop-mac.yml`])
      expect(new Set(feeds.map(step => step.contents)).size).toBe(1)
    }
    // Linux x64 likewise: the AppImage in bin/linux-x64/ for every channel, and the fixed name copies it.
    const linux = planReleasePublish({
      assets: [asset(LINUX_APPIMAGE)], tag: TAG, productVersion: PRODUCT, target: 'linux-x64', environment: 'production',
      latest: true, feedText: feed(VERSION, LINUX_APPIMAGE),
    })
    expect(linux.steps.filter(step => step.kind === 'binary').map(step => step.key)).toEqual([`dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`])
    expect(linux.latest?.source).toBe(`dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`)
    expect(new Set(linux.steps.filter(step => step.kind === 'feed').map(step => step.contents)).size).toBe(1)
  })

  it('publishes the Linux AppImage, which carries its own blockmap, then the Linux feed for every channel', () => {
    const plan = planReleasePublish({
      assets: LINUX_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'linux-x64',
      environment: 'production', latest: false, feedText: LINUX_FEED, feedName: 'linux-x64-stable-linux.yml',
    })
    expect(plan.steps.map(step => step.key)).toEqual([
      `dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`,
      'dsh-desk/feeds/linux-x64/nightly-linux.yml',
      'dsh-desk/feeds/linux-x64/stable-linux.yml',
      'dsh-desk/feeds/linux-x64/develop-linux.yml',
    ])
    expect(plan.steps.map(step => step.kind)).toEqual(['binary', 'feed', 'feed', 'feed'])
    expect(plan.steps.map(step => step.channel)).toEqual([undefined, 'nightly', 'stable', 'develop'])
    // The AppImage is the update payload: the feed's digest checks it on the server, beside GitHub's SHA-256.
    expect(plan.steps[0]).toMatchObject({ assetName: LINUX_APPIMAGE, sha512: PAYLOAD_HEX, sha256: '9'.repeat(64), size: 412345678 })
    const payload = `https://download.vibedev.studio/dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`
    expect(plan.payloadUrl).toBe(payload)
    const rewritten = load(plan.steps[1]?.contents as string) as {
      files: { url: string; sha512: string; blockMapSize: number }[]
      path: string
    }
    expect(rewritten.files).toEqual([{ url: payload, sha512: PAYLOAD_BASE64, size: 1024, blockMapSize: 412345 }])
    expect(rewritten.path).toBe(payload)
    expect(plan.steps[2]?.contents).toBe(plan.steps[1]?.contents)
    expect(plan.steps[3]?.contents).toBe(plan.steps[1]?.contents)
    expect(plan.latest).toBeUndefined()
  })

  it('refuses a Linux feed that names the AppImage after the target instead of x86_64, or a release without it', () => {
    expect(() => planReleasePublish({
      assets: LINUX_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'linux-x64', environment: 'production', latest: false,
      feedText: feed(VERSION, `vibedev-${VERSION}-linux-x64.AppImage`),
    })).toThrow(/must reference vibedev-.*-linux-x86_64\.AppImage/)
    expect(() => planReleasePublish({
      assets: LINUX_ASSETS.filter(entry => !entry.name.endsWith('.AppImage')), tag: TAG, productVersion: PRODUCT,
      target: 'linux-x64', environment: 'production', latest: false, feedText: LINUX_FEED,
    })).toThrow(/has no vibedev-.*-linux-x86_64\.AppImage; it holds/)
  })

  it('names the fixed download after the platform when asked for it', () => {
    const windows = planReleasePublish({
      assets: WINDOWS_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'win-x64',
      environment: 'production', latest: true, feedText: feed(VERSION, `vibedev-${VERSION}-win-x64.exe`),
    })
    expect(windows.latest).toEqual({
      key: 'desktop/vibedev-latest-windows-x64.exe',
      source: `dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe`,
    })
    const mac = planReleasePublish({
      assets: MAC_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'mac-arm64',
      environment: 'production', latest: true, feedText: feed(VERSION, `vibedev-${VERSION}-mac-arm64.zip`),
    })
    expect(mac.latest).toEqual({
      key: 'desktop/vibedev-latest-macos-arm64.dmg',
      source: `dsh-desk/bin/mac-arm64/vibedev-${VERSION}-mac-arm64.dmg`,
    })
    // No x.y.z in the name, so electron-updater replaces a downloaded copy in place instead of renaming it.
    const linux = planReleasePublish({
      assets: LINUX_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'linux-x64',
      environment: 'production', latest: true, feedText: LINUX_FEED,
    })
    expect(linux.latest).toEqual({
      key: 'desktop/vibedev-latest-linux-x64.AppImage',
      source: `dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`,
    })
  })

  it('also writes electron-updater\'s default feed name for a release that is not a prerelease', () => {
    const plan = planReleasePublish({
      assets: [asset('vibedev-0.3.0-win-x64.exe'), asset('vibedev-0.3.0-win-x64.exe.blockmap'), asset('nightly.yml')],
      tag: 'desktop-v0.3.0', productVersion: '0.3.0', target: 'win-x64',
      environment: 'production', latest: false, feedText: feed('0.3.0', 'vibedev-0.3.0-win-x64.exe'),
    })
    expect(plan.steps.filter(step => step.kind === 'feed').map(step => [step.key, step.channel])).toEqual([
      ['dsh-desk/feeds/win-x64/nightly.yml', 'nightly'],
      ['dsh-desk/feeds/win-x64/stable.yml', 'stable'],
      ['dsh-desk/feeds/win-x64/develop.yml', 'develop'],
      ['dsh-desk/feeds/win-x64/latest.yml', 'latest'],
    ])
    const linux = planReleasePublish({
      assets: [asset('vibedev-0.3.0-linux-x86_64.AppImage'), asset('linux-x64-stable-linux.yml')],
      tag: 'desktop-v0.3.0', productVersion: '0.3.0', target: 'linux-x64',
      environment: 'production', latest: false, feedText: feed('0.3.0', 'vibedev-0.3.0-linux-x86_64.AppImage'),
    })
    expect(linux.steps.filter(step => step.kind === 'feed').map(step => step.key)).toEqual([
      'dsh-desk/feeds/linux-x64/nightly-linux.yml',
      'dsh-desk/feeds/linux-x64/stable-linux.yml',
      'dsh-desk/feeds/linux-x64/develop-linux.yml',
      'dsh-desk/feeds/linux-x64/latest-linux.yml',
    ])
  })

  it('refuses a release that is missing a file the target needs', () => {
    expect(() => planReleasePublish({
      assets: WINDOWS_ASSETS.filter(entry => !entry.name.endsWith('.blockmap')), tag: TAG, productVersion: PRODUCT,
      target: 'win-x64', environment: 'production', latest: false, feedText: feed(VERSION, `vibedev-${VERSION}-win-x64.exe`),
    })).toThrow(/has no .*\.blockmap; it holds/)
  })

  it('refuses a feed that describes a different payload', () => {
    expect(() => planReleasePublish({
      assets: WINDOWS_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'win-x64',
      environment: 'production', latest: false, feedText: feed(VERSION, 'vibedev-other-win-x64.exe'),
    })).toThrow(/must reference vibedev-.*win-x64\.exe/)
  })

  it('refuses a feed whose version is not the release version, naming the asset it came from', () => {
    expect(() => planReleasePublish({
      assets: WINDOWS_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'win-x64', environment: 'production', latest: false,
      feedText: feed('0.2.1-alpha.2.20260101.1', `vibedev-${VERSION}-win-x64.exe`), feedName: 'win-x64-stable.yml',
    })).toThrow(/win-x64-stable\.yml holds version/)
  })
})

describe('feedAssetFor', () => {
  const macFeed = asset('mac-x64-nightly-mac.yml')
  const armFeed = asset('mac-arm64-nightly-mac.yml')

  it('picks the feed of the architecture being published from a two-architecture release', () => {
    expect(feedAssetFor([armFeed, macFeed], 'mac-x64', 'nightly-mac.yml')).toBe(macFeed)
    expect(feedAssetFor([armFeed, macFeed], 'mac-arm64', 'nightly-mac.yml')).toBe(armFeed)
  })

  it('accepts the plain feed name of a release published before the split', () => {
    const plain = asset('nightly.yml')
    expect(feedAssetFor([plain], 'win-x64', 'nightly.yml')).toBe(plain)
  })

  it('reports nothing when the release holds neither name', () => {
    expect(feedAssetFor([asset('vibedev-1-win-x64.exe')], 'win-x64', 'nightly.yml')).toBeUndefined()
  })
})

describe('feedAssetsFor', () => {
  it('finds the nightly feed every release so far holds, for each target', () => {
    // The assets of desktop-v0.2.3-alpha.2.20261127.1.
    const assets = ['mac-arm64-nightly-mac.yml', 'mac-x64-nightly-mac.yml', 'win-x64-nightly.yml'].map(name => asset(name))
    expect(feedAssetsFor(assets, 'win-x64', VERSION).map(found => [found.channel, found.asset.name])).toEqual([['nightly', 'win-x64-nightly.yml']])
    expect(feedAssetsFor(assets, 'mac-arm64', VERSION).map(found => [found.channel, found.asset.name])).toEqual([['nightly', 'mac-arm64-nightly-mac.yml']])
    expect(feedAssetsFor(assets, 'mac-x64', VERSION).map(found => [found.channel, found.asset.name])).toEqual([['nightly', 'mac-x64-nightly-mac.yml']])
  })

  it('finds the stable feed a build from dsh 0.2.3-alpha.3 on attaches, each architecture its own', () => {
    const assets = ['mac-arm64-stable-mac.yml', 'mac-x64-stable-mac.yml', 'win-x64-stable.yml'].map(name => asset(name))
    expect(feedAssetsFor(assets, 'win-x64', VERSION).map(found => [found.channel, found.asset.name])).toEqual([['stable', 'win-x64-stable.yml']])
    expect(feedAssetsFor(assets, 'mac-x64', VERSION).map(found => [found.channel, found.asset.name])).toEqual([['stable', 'mac-x64-stable-mac.yml']])
  })

  it('lists both channels, nightly first, when the release holds both', () => {
    const assets = [asset('win-x64-stable.yml'), asset('win-x64-nightly.yml')]
    expect(feedAssetsFor(assets, 'win-x64', VERSION).map(found => found.channel)).toEqual(['nightly', 'stable'])
  })

  it('finds the Linux feed the linux job attaches, and no other target\'s', () => {
    // The feeds of a four-platform release.
    const assets = ['mac-arm64-stable-mac.yml', 'mac-x64-stable-mac.yml', 'win-x64-stable.yml', 'linux-x64-stable-linux.yml'].map(name => asset(name))
    expect(feedAssetsFor(assets, 'linux-x64', VERSION).map(found => [found.channel, found.asset.name])).toEqual([['stable', 'linux-x64-stable-linux.yml']])
    expect(feedAssetsFor(assets, 'win-x64', VERSION).map(found => found.asset.name)).toEqual(['win-x64-stable.yml'])
  })
})

describe('readReleaseFeed', () => {
  const text = feed(VERSION, `vibedev-${VERSION}-win-x64.exe`)
  const reader = (contents: Readonly<Record<string, string>>) => async (entry: GitHubAsset): Promise<string> => {
    const found = contents[entry.name]
    if (found === undefined) throw new Error(`unexpected read of ${entry.name}`)
    return found
  }

  it.each(['win-x64-nightly.yml', 'win-x64-stable.yml', 'win-x64-develop.yml', 'nightly.yml', 'develop.yml'])('publishes every channel from a release that holds only %s', async (name) => {
    const result = await readReleaseFeed({
      assets: [...WINDOWS_ASSETS.filter(entry => !entry.name.endsWith('.yml')), asset(name)], tag: TAG, target: 'win-x64', version: VERSION,
      read: reader({ [name]: text }),
    })
    expect(result).toEqual({ text, sources: [name] })
  })

  it('accepts a nightly and a stable feed that hold the same bytes', async () => {
    const result = await readReleaseFeed({
      assets: [asset('win-x64-nightly.yml'), asset('win-x64-stable.yml')], tag: TAG, target: 'win-x64', version: VERSION,
      read: reader({ 'win-x64-nightly.yml': text, 'win-x64-stable.yml': text }),
    })
    expect(result).toEqual({ text, sources: ['win-x64-nightly.yml', 'win-x64-stable.yml'] })
  })

  it('refuses a nightly and a stable feed that differ: both channels must offer one build', async () => {
    await expect(readReleaseFeed({
      assets: [asset('mac-x64-nightly-mac.yml'), asset('mac-x64-stable-mac.yml')], tag: TAG, target: 'mac-x64', version: VERSION,
      read: reader({ 'mac-x64-nightly-mac.yml': text, 'mac-x64-stable-mac.yml': text.replace('1024', '2048') }),
    })).rejects.toThrow(/holds mac-x64-nightly-mac\.yml and mac-x64-stable-mac\.yml with different contents/)
  })

  it('names every channel when the release holds no feed for the target', async () => {
    await expect(readReleaseFeed({
      assets: [asset('mac-arm64-nightly-mac.yml')], tag: TAG, target: 'mac-x64', version: VERSION, read: reader({}),
    })).rejects.toThrow('has no mac-x64-nightly-mac.yml or mac-x64-stable-mac.yml or mac-x64-develop-mac.yml (nor nightly-mac.yml or stable-mac.yml or develop-mac.yml) to rewrite; it holds mac-arm64-nightly-mac.yml')
    await expect(readReleaseFeed({
      assets: [asset('win-x64-stable.yml')], tag: TAG, target: 'linux-x64', version: VERSION, read: reader({}),
    })).rejects.toThrow('has no linux-x64-nightly-linux.yml or linux-x64-stable-linux.yml or linux-x64-develop-linux.yml (nor nightly-linux.yml or stable-linux.yml or develop-linux.yml) to rewrite; it holds win-x64-stable.yml')
  })

  it('reads the Linux feed under its target name', async () => {
    const result = await readReleaseFeed({
      assets: LINUX_ASSETS, tag: TAG, target: 'linux-x64', version: VERSION,
      read: reader({ 'linux-x64-stable-linux.yml': LINUX_FEED }),
    })
    expect(result).toEqual({ text: LINUX_FEED, sources: ['linux-x64-stable-linux.yml'] })
  })
})

describe('isPublishTarget', () => {
  it.each(['win-x64', 'mac-arm64', 'mac-x64', 'linux-x64'])('publishes %s', (target) => {
    expect(isPublishTarget(target)).toBe(true)
  })

  it.each(['linux-arm64', 'win-arm64', 'linux', '', undefined, 'toString'])('refuses %j', (target) => {
    expect(isPublishTarget(target)).toBe(false)
  })
})

describe('describeReleasePlan', () => {
  it('lists every feed, its channel and the one payload they name, which a dry run prints', () => {
    const plan = planReleasePublish({
      assets: WINDOWS_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'win-x64',
      environment: 'production', latest: true, feedText: feed(VERSION, `vibedev-${VERSION}-win-x64.exe`),
    })
    const payload = `https://download.vibedev.studio/dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe`
    expect(describeReleasePlan(plan, ['win-x64-nightly.yml'])).toEqual([
      `desktop release publish: win-x64 ${VERSION} -> https://download.vibedev.studio (feed from release asset win-x64-nightly.yml)`,
      `  binary dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe`,
      `  binary dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe.blockmap`,
      '  feed   dsh-desk/feeds/win-x64/nightly.yml (nightly channel)',
      '  feed   dsh-desk/feeds/win-x64/stable.yml (stable channel)',
      '  feed   dsh-desk/feeds/win-x64/develop.yml (develop channel)',
      `  feeds  3 files with the same bytes: sha512 ${sha512(plan.steps[2]?.contents as string)}, payload ${payload}`,
      `  latest desktop/vibedev-latest-windows-x64.exe (copy of dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe)`,
    ])
  })

  it('lists the AppImage, the three Linux feeds and the fixed AppImage name', () => {
    const plan = planReleasePublish({
      assets: LINUX_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'linux-x64',
      environment: 'production', latest: true, feedText: LINUX_FEED,
    })
    expect(describeReleasePlan(plan, ['linux-x64-stable-linux.yml'])).toEqual([
      `desktop release publish: linux-x64 ${VERSION} -> https://download.vibedev.studio (feed from release asset linux-x64-stable-linux.yml)`,
      `  binary dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`,
      '  feed   dsh-desk/feeds/linux-x64/nightly-linux.yml (nightly channel)',
      '  feed   dsh-desk/feeds/linux-x64/stable-linux.yml (stable channel)',
      '  feed   dsh-desk/feeds/linux-x64/develop-linux.yml (develop channel)',
      `  feeds  3 files with the same bytes: sha512 ${sha512(plan.steps[1]?.contents as string)}, payload https://download.vibedev.studio/dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`,
      `  latest desktop/vibedev-latest-linux-x64.AppImage (copy of dsh-desk/bin/linux-x64/${LINUX_APPIMAGE})`,
    ])
  })
})

/** The query for a file's hash, and the version query a feed adds to it, exactly as the publish sends them. */
const HASH_QUERY = String.raw`^(sha256|sha512)sum -- '([^']+)' 2>/dev/null \|\| true`
const VERSION_QUERY = String.raw`; grep -m 1 '\^version:' -- '([^']+)' 2>/dev/null \|\| true`
const QUERY = new RegExp(`${HASH_QUERY}(${VERSION_QUERY})?$`, 'u')

/**
 * A server that records what was asked of it and answers the queries the publish makes: the hash of a file and,
 * for a feed, its top-level `version:` line.
 */
function fakeServer() {
  const hashes = new Map<string, string>()
  const versions = new Map<string, string>()
  const commands: string[] = []
  const queries: string[] = []
  const fetched: string[] = []
  const copied: string[] = []
  const renamed: string[] = []
  const remote: ServerRemote = {
    ssh: async (command) => {
      commands.push(command)
      const query = QUERY.exec(command)
      if (query !== null) {
        const [, algorithm, path = '', versionQuery, versionPath] = query
        queries.push(command)
        if (versionQuery !== undefined) expect(versionPath).toBe(path)
        const hash = hashes.get(`${algorithm}:${path}`)
        const version = versionQuery === undefined ? undefined : versions.get(path)
        return `${hash === undefined ? '' : `${hash}  ${path}\n`}${version === undefined ? '' : `version: ${version}\n`}`
      }
      const target = /mv -f -- '[^']+' '([^']+)'/.exec(command)
      if (target !== null) { renamed.push(target[1] as string); return '' }
      return ''
    },
    copy: async (_local, _remotePath) => { copied.push(_remotePath) },
    fetch: async (url, remotePath) => { fetched.push(`${url} -> ${remotePath}`) },
  }
  return { remote, hashes, versions, commands, queries, fetched, copied, renamed }
}

describe('publishReleasePlan', () => {
  const plan = (latest = true) => planReleasePublish({
    assets: WINDOWS_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'win-x64',
    environment: 'production', latest, feedText: feed(VERSION, `vibedev-${VERSION}-win-x64.exe`),
  })
  const publish = (planValue: ReturnType<typeof plan>, remote: ServerRemote) => publishReleasePlan(planValue, {
    assets: WINDOWS_ASSETS, remote, root: ROOT, downloadUrl: async () => 'https://github.test/x', say: () => {},
  })

  it('fetches every binary through GitHub and sends the feeds last, nightly, stable, then develop', async () => {
    const server = fakeServer()
    const order: string[] = []
    const result = await publishReleasePlan(plan(), {
      assets: WINDOWS_ASSETS, remote: server.remote, root: ROOT,
      downloadUrl: async (assetId) => { order.push(`url:${assetId}`); return `https://github.test/${assetId}` },
      say: () => {},
    })
    expect(order).toHaveLength(2)
    expect(result.uploaded).toEqual([
      `dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe`,
      `dsh-desk/bin/win-x64/vibedev-${VERSION}-win-x64.exe.blockmap`,
      'dsh-desk/feeds/win-x64/nightly.yml',
      'dsh-desk/feeds/win-x64/stable.yml',
      'dsh-desk/feeds/win-x64/develop.yml',
      'desktop/vibedev-latest-windows-x64.exe',
    ])
    expect(server.fetched).toHaveLength(2)
    expect(server.copied).toHaveLength(3)
    expect(server.copied[0]).toMatch(/\/feeds\/win-x64\/nightly\.yml\.uploading-/)
    expect(server.copied[1]).toMatch(/\/feeds\/win-x64\/stable\.yml\.uploading-/)
    expect(server.copied[2]).toMatch(/\/feeds\/win-x64\/develop\.yml\.uploading-/)
    expect(server.renamed).toEqual(result.uploaded.slice(0, 5).map(key => `${ROOT}/${key}`))
    // Only a feed query reads the version the file offers.
    expect(server.queries.map(query => query.includes('grep'))).toEqual([false, false, true, true, true])
  })

  it('leaves a file alone when the server already holds exactly those bytes', async () => {
    const server = fakeServer()
    const planValue = plan()
    server.hashes.set(`sha512:${ROOT}/${planValue.steps[0]?.key}`, planValue.steps[0]?.sha512 as string)
    const result = await publish(planValue, server.remote)
    expect(result.unchanged).toEqual([planValue.steps[0]?.key])
    expect(result.uploaded).not.toContain(planValue.steps[0]?.key)
  })

  it('fills in the stable and develop feeds of a release whose binaries and nightly feed are already public', async () => {
    const server = fakeServer()
    const planValue = plan(false)
    const [installer, blockmap, nightly, stable, develop] = planValue.steps
    server.hashes.set(`sha512:${ROOT}/${installer?.key}`, installer?.sha512 as string)
    server.hashes.set(`sha256:${ROOT}/${blockmap?.key}`, blockmap?.sha256 as string)
    server.hashes.set(`sha512:${ROOT}/${nightly?.key}`, sha512(nightly?.contents as string))
    server.versions.set(`${ROOT}/${nightly?.key}`, VERSION)
    const result = await publish(planValue, server.remote)
    expect(result.unchanged).toEqual([installer?.key, blockmap?.key, nightly?.key])
    expect(result.uploaded).toEqual([stable?.key, develop?.key])
    expect(server.fetched).toEqual([])
    expect(server.copied).toHaveLength(2)
    expect(server.copied[0]).toMatch(/\/feeds\/win-x64\/stable\.yml\.uploading-/)
    expect(server.copied[1]).toMatch(/\/feeds\/win-x64\/develop\.yml\.uploading-/)
  })

  it('replaces a feed that offers an older release, or the same release with other bytes', async () => {
    const server = fakeServer()
    const planValue = plan(false)
    const [, , nightly, stable] = planValue.steps
    server.hashes.set(`sha512:${ROOT}/${nightly?.key}`, '1'.repeat(128))
    server.versions.set(`${ROOT}/${nightly?.key}`, '0.2.1-alpha.2.20261012.9')
    server.hashes.set(`sha512:${ROOT}/${stable?.key}`, '2'.repeat(128))
    server.versions.set(`${ROOT}/${stable?.key}`, VERSION)
    const result = await publish(planValue, server.remote)
    expect(result.uploaded).toContain(nightly?.key)
    expect(result.uploaded).toContain(stable?.key)
  })

  it.each([0, 1, 2])('never takes a channel back: a feed offering a newer release stops the publish before it is replaced (feed %i)', async (newer) => {
    const server = fakeServer()
    const planValue = plan()
    const feeds = planValue.steps.filter(step => step.kind === 'feed')
    const offered = feeds[newer]?.key as string
    server.hashes.set(`sha512:${ROOT}/${offered}`, '3'.repeat(128))
    server.versions.set(`${ROOT}/${offered}`, '0.2.1-alpha.2.20261014.1')
    await expect(publish(planValue, server.remote))
      .rejects.toThrow(`${offered} already offers 0.2.1-alpha.2.20261014.1, newer than ${VERSION}; a feed never moves back to an older release`)
    expect(server.renamed).not.toContain(`${ROOT}/${offered}`)
    expect(server.copied.some(path => path.startsWith(`${ROOT}/${offered}.uploading-`))).toBe(false)
    // Nothing after it happens either: no later feed, no fixed download.
    expect(server.copied).toHaveLength(newer)
    expect(server.commands.some(command => command.includes('cp -f'))).toBe(false)
  })

  it('refuses to replace a versioned file that is already public with other bytes', async () => {
    const server = fakeServer()
    const planValue = plan()
    server.hashes.set(`sha512:${ROOT}/${planValue.steps[0]?.key}`, '0'.repeat(128))
    await expect(publish(planValue, server.remote)).rejects.toThrow(/already public with different bytes/)
  })

  it('requires an absolute server root', async () => {
    await expect(publishReleasePlan(plan(), {
      assets: WINDOWS_ASSETS, remote: fakeServer().remote, root: 'data/download',
      downloadUrl: async () => 'https://github.test/x', say: () => {},
    })).rejects.toThrow(/root must be an absolute path/)
  })

  it('fetches the one Linux binary, sends the three Linux feeds, then copies the fixed AppImage name', async () => {
    const server = fakeServer()
    const linux = planReleasePublish({
      assets: LINUX_ASSETS, tag: TAG, productVersion: PRODUCT, target: 'linux-x64',
      environment: 'production', latest: true, feedText: LINUX_FEED,
    })
    const result = await publishReleasePlan(linux, {
      assets: LINUX_ASSETS, remote: server.remote, root: ROOT, downloadUrl: async assetId => `https://github.test/${assetId}`, say: () => {},
    })
    expect(result.uploaded).toEqual([
      `dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}`,
      'dsh-desk/feeds/linux-x64/nightly-linux.yml',
      'dsh-desk/feeds/linux-x64/stable-linux.yml',
      'dsh-desk/feeds/linux-x64/develop-linux.yml',
      'desktop/vibedev-latest-linux-x64.AppImage',
    ])
    expect(server.fetched).toHaveLength(1)
    expect(server.fetched[0]?.startsWith(`https://github.test/${LINUX_APPIMAGE.length} -> ${ROOT}/dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}.uploading-`)).toBe(true)
    expect(server.copied).toHaveLength(3)
    // The staged AppImage must match the feed's SHA-512 and GitHub's SHA-256 before it is renamed into place.
    const verify = server.commands.find(command => command.includes(`mv -f -- '${ROOT}/dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}.uploading-`))
    expect(verify).toContain(`sha512sum < '${ROOT}/dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}.uploading-`)
    expect(verify).toContain(`= '${PAYLOAD_HEX}'`)
    expect(verify).toContain(`= '${'9'.repeat(64)}'`)
    expect(server.commands.some(command => command.includes(`cp -f -- '${ROOT}/dsh-desk/bin/linux-x64/${LINUX_APPIMAGE}' '${ROOT}/desktop/vibedev-latest-linux-x64.AppImage'`))).toBe(true)
  })
})
