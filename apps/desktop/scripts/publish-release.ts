/**
 * Publish one CI-built release to the VibeDev download server.
 *
 * The release workflow builds each platform and attaches the installers plus the electron-builder feed
 * to release `desktop-v<version>`. This script takes those assets instead of a local build directory:
 * the server pulls each file through the short-lived URL GitHub answers for it, verifies the bytes and
 * renames it into place, and the feeds go last — rewritten, because electron-builder writes a relative
 * payload name that would otherwise resolve below the feed directory instead of the binary directory.
 *
 * Every release reaches both update channels. electron-builder writes only the feed of the channel the installer
 * was built for (nightly up to dsh 0.2.3-alpha.2, stable once alpha.3 made stable the packaging default); that one
 * feed, rewritten, is published as the target's nightly and its stable feed alike, both naming the same payload in
 * `bin/<target>/`. Clients of 0.2.3-alpha.2 and earlier read nightly; from alpha.3 a client reads stable until its
 * owner unlocks the channel choice. So whichever feed a client reads, it receives every release.
 *
 * Linux x64 (dsh 0.3.0-alpha.1's AppImage target) publishes the same way: the AppImage is both the installer and the
 * update payload, its blockmap is appended to the file itself, and its feeds are `<channel>-linux.yml`.
 *
 * `publish-release.ts --tag desktop-v<version> --target <win-x64|mac-arm64|mac-x64|linux-x64>
 *   --ssh user@host --identity <key> --known-hosts <file> --root <dir> [--latest] [--dry-run]`
 *
 * @module dsh-desktop/publish-release
 */

import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, posix, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { dump, load } from 'js-yaml'
import { gt, prerelease, valid } from 'semver'
import { desktopUpdateMetadataFilename, resolveDesktopAutoUpdateConfig } from '@deepseek-ai/dsh-desktop-publisher/desktop-auto-update-environment.mjs'
import { desktopUpdatePayloadFilename } from '@deepseek-ai/dsh-desktop-publisher/desktop-publish-targets.ts'
import { validateDesktopBuildVersion } from './desktop-build-version.mjs'
import type { DesktopPackageTargetName } from './package-target.ts'
import { githubAssetDownloadUrl, githubRelease, quote, sshRemote, type GitHubAsset, type ServerRemote } from './upload-server.ts'

const APP_ROOT = resolve(import.meta.dirname, '..')

/** The targets a VibeDev release publishes: every packaging target, Linux x64 included since its first release. */
export type PublishTarget = DesktopPackageTargetName

/** Platform and architecture of each publishable target. */
const TARGET_PLATFORM: Readonly<Record<PublishTarget, { platform: 'darwin' | 'win32' | 'linux'; arch: string }>> = {
  'win-x64': { platform: 'win32', arch: 'x64' },
  'win-arm64': { platform: 'win32', arch: 'arm64' },
  'mac-arm64': { platform: 'darwin', arch: 'arm64' },
  'mac-x64': { platform: 'darwin', arch: 'x64' },
  'linux-x64': { platform: 'linux', arch: 'x64' },
}

/**
 * Whether a `--target` value names a target this script publishes.
 * @param value - the value given on the command line.
 * @returns whether it is one of the publishable targets.
 */
export function isPublishTarget(value: unknown): value is PublishTarget {
  return typeof value === 'string' && Object.hasOwn(TARGET_PLATFORM, value)
}

/** The files one target's release consists of, as the packaging job attaches them. */
interface ReleaseFiles {
  /** The file the feed names, which the updater downloads. */
  readonly updater: string
  /** The file a person downloads, which the fixed download name copies. */
  readonly installer: string
  /** Every versioned file to publish, in publication order. */
  readonly binaries: readonly string[]
  /** The fixed download name below the server root. */
  readonly latestKey: string
}

/**
 * The versioned files and the fixed download name of one target.
 * @param version - the release version.
 * @param target - the target being published.
 * @returns what the release holds for the target and where its fixed download goes.
 */
function releaseFiles(version: string, target: PublishTarget): ReleaseFiles {
  const { platform, arch } = TARGET_PLATFORM[target]
  if (platform === 'linux') {
    // The AppImage is installer and update payload at once; electron-builder appends its blockmap to the file.
    const appImage = desktopUpdatePayloadFilename(version, target)
    // No x.y.z in the fixed name: electron-updater then replaces a downloaded copy in place instead of renaming it.
    return { updater: appImage, installer: appImage, binaries: [appImage], latestKey: `desktop/vibedev-latest-linux-${arch}.AppImage` }
  }
  const base = `vibedev-${version}-${target}`
  if (platform === 'darwin') {
    return {
      updater: `${base}.zip`, installer: `${base}.dmg`, binaries: [`${base}.dmg`, `${base}.zip`, `${base}.zip.blockmap`],
      latestKey: `desktop/vibedev-latest-macos-${arch}.dmg`,
    }
  }
  return { updater: `${base}.exe`, installer: `${base}.exe`, binaries: [`${base}.exe`, `${base}.exe.blockmap`], latestKey: `desktop/vibedev-latest-windows-${arch}.exe` }
}

/**
 * The update channels every release is published to, in publication order. Their feeds hold the same bytes and
 * name the same payload, so a client receives each release whichever channel it reads: `nightly` and `stable` since
 * the fork first published to both, and `develop` since dsh 0.2.3-alpha.4 made it a selectable channel whose feed a
 * Development installation reads.
 */
export const RELEASE_CHANNELS = ['nightly', 'stable', 'develop'] as const

/** One update channel a release is published to. */
export type ReleaseChannel = typeof RELEASE_CHANNELS[number]

/** One file to put on the server: a release asset, or contents generated here. */
export interface ReleasePublishStep {
  /** Destination path below the server root. */
  readonly key: string
  /** Binaries are cached as immutable; the feed is meant to change. */
  readonly kind: 'binary' | 'feed'
  /** The channel a feed serves; `latest` is electron-updater's default channel, written for release versions only. */
  readonly channel?: ReleaseChannel | 'latest'
  /** Release asset to fetch; absent for generated contents. */
  readonly assetName?: string
  /** Generated file contents (the rewritten feed). */
  readonly contents?: string
  /** Hash the feed promises for this payload, checked after the server fetched it. */
  readonly sha512?: string
  /** GitHub's own SHA-256 of the stored bytes, checked after the server fetched it. */
  readonly sha256?: string
  /** Size GitHub reports, used only when no digest is available. */
  readonly size?: number
}

/** What one publish will do. */
export interface ReleasePublishPlan {
  readonly version: string
  readonly target: PublishTarget
  readonly origin: string
  /** The absolute payload URL every feed of the plan names. */
  readonly payloadUrl: string
  readonly steps: readonly ReleasePublishStep[]
  /** The fixed-name download rebuilt from the versioned installer, when requested. */
  readonly latest?: { readonly key: string; readonly source: string }
}

/**
 * The build version a release tag names.
 * @param tag - release tag, for example `desktop-v0.2.1-alpha.2.20261013.4`.
 * @param productVersion - the version the desktop package declares.
 * @returns the validated build version.
 * @throws When the tag is not a `desktop-v<version>` tag holding a build of that product version.
 */
export function releaseVersionFromTag(tag: string, productVersion: string): string {
  if (!tag.startsWith('desktop-v')) throw new Error(`desktop release publish: ${JSON.stringify(tag)} is not a desktop-v<version> tag`)
  try {
    return validateDesktopBuildVersion(tag.slice('desktop-v'.length), productVersion)
  }
  catch (error) {
    throw new Error(`desktop release publish: ${tag} does not name a build of ${productVersion}: ${
      error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * The digest of the single update file a feed describes, after checking the feed against the release.
 * @param text - the feed as electron-builder wrote it.
 * @param expectedFilename - the payload this platform updates through.
 * @param expectedVersion - the version the feed must name.
 * @param label - the asset name, for diagnostics.
 * @returns the promised SHA-512 of the payload, as lowercase hexadecimal so it compares with `sha512sum`.
 * @throws When the feed is not a single-file feed for this version and payload.
 */
function feedPayloadSha512(
  text: string, expectedFilename: string, expectedVersion: string, label: string,
): { sha512: string; entry: Record<string, unknown>; metadata: Record<string, unknown> } {
  const loaded = load(text)
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) throw new Error(`desktop release publish: ${label} is not a YAML mapping`)
  const metadata = loaded as Record<string, unknown>
  if (metadata.version !== expectedVersion) {
    throw new Error(`desktop release publish: ${label} holds version ${String(metadata.version)}, expected ${expectedVersion}`)
  }
  if (!Array.isArray(metadata.files) || metadata.files.length !== 1) {
    throw new Error(`desktop release publish: ${label}.files must contain exactly one update file`)
  }
  const entry = metadata.files[0] as Record<string, unknown> | undefined
  if (typeof entry !== 'object' || entry === null || typeof entry.url !== 'string') {
    throw new Error(`desktop release publish: ${label}.files[0].url is missing`)
  }
  if (basename(entry.url) !== expectedFilename) {
    throw new Error(`desktop release publish: ${label} must reference ${expectedFilename}, received ${entry.url}`)
  }
  if (typeof entry.sha512 !== 'string' || entry.sha512 === '') {
    throw new Error(`desktop release publish: ${label}.files[0].sha512 is missing`)
  }
  // electron-builder writes base64; the server's sha512sum answers hexadecimal.
  const digest = Buffer.from(entry.sha512, 'base64')
  if (digest.length !== 64) {
    throw new Error(`desktop release publish: ${label}.files[0].sha512 is not a base64 SHA-512 of 64 bytes`)
  }
  return { sha512: digest.toString('hex'), entry, metadata }
}

/**
 * The feed files one release is published as, in publication order.
 * @param version - the release version.
 * @param platform - the target's platform.
 * @returns each channel with the file electron-updater reads for it below the feed directory.
 */
function releaseFeedFiles(version: string, platform: 'darwin' | 'win32' | 'linux'): { channel: ReleaseChannel | 'latest'; name: string }[] {
  return [
    ...RELEASE_CHANNELS.map(channel => ({ channel, name: desktopUpdateMetadataFilename(version, platform, channel) })),
    // electron-updater's default channel, read by a client that names none; it offers release versions only.
    ...prerelease(version) === null ? [{ channel: 'latest' as const, name: `latest${{ darwin: '-mac', linux: '-linux', win32: '' }[platform]}.yml` }] : [],
  ]
}

/**
 * Turn one release's assets into the steps that publish them, rewriting the feed so its payload points
 * at the download server, and writing that one feed for every channel.
 * @param input - release assets, tag, target, options, the already-read feed text and, for diagnostics, its name.
 * @returns the plan to execute.
 * @throws When the release lacks an asset this target needs, or its feed does not describe it.
 */
export function planReleasePublish(input: {
  readonly assets: readonly GitHubAsset[]
  readonly tag: string
  readonly productVersion: string
  readonly target: PublishTarget
  readonly environment: 'test' | 'production'
  readonly latest: boolean
  readonly feedText: string
  readonly feedName?: string
}): ReleasePublishPlan {
  const { platform, arch } = TARGET_PLATFORM[input.target]
  const version = releaseVersionFromTag(input.tag, input.productVersion)
  // Both channels share one binary directory, so the layout is resolved for nightly explicitly: upstream's stable
  // layout adds `bin/<target>/stable/`, and dsh 0.2.3-alpha.3 makes stable the default channel.
  const update = resolveDesktopAutoUpdateConfig(
    { DSH_DESKTOP_AUTO_UPDATE_ENV: input.environment, DSH_DESKTOP_UPDATE_CHANNEL: 'nightly' }, platform, arch)
  const { updater: updaterFilename, installer: installerFilename, binaries: binaryNames, latestKey } = releaseFiles(version, input.target)
  const assetOf = (name: string): GitHubAsset => {
    const asset = input.assets.find(entry => entry.name === name)
    if (asset === undefined) {
      throw new Error(`desktop release publish: release ${input.tag} has no ${name}; it holds ${
        input.assets.map(entry => entry.name).join(', ')}`)
    }
    return asset
  }
  const digestOf = (asset: GitHubAsset): string | undefined =>
    asset.digest?.startsWith('sha256:') === true ? asset.digest.slice('sha256:'.length) : undefined

  const { sha512, entry, metadata } = feedPayloadSha512(input.feedText, updaterFilename, version, input.feedName ?? 'feed')
  const payloadUrl = `${update.origin}/${update.binaryKeyPrefix}/${updaterFilename}`
  const published = {
    ...metadata,
    files: [{ ...entry, url: payloadUrl }],
    ...metadata.path === undefined ? {} : { path: payloadUrl },
  }
  const rewritten = dump(published)
  const steps: ReleasePublishStep[] = binaryNames.map((name) => {
    const asset = assetOf(name)
    const digest = digestOf(asset)
    return {
      key: `${update.binaryKeyPrefix}/${name}`,
      kind: 'binary' as const,
      assetName: name,
      ...name === updaterFilename ? { sha512 } : {},
      ...digest === undefined ? {} : { sha256: digest },
      ...asset.size === undefined ? {} : { size: asset.size },
    }
  })
  // The feeds come last, so none names a payload that is not public yet; every one holds the same bytes.
  for (const feed of releaseFeedFiles(version, platform)) {
    steps.push({ key: `${update.keyPrefix}/${feed.name}`, kind: 'feed', channel: feed.channel, contents: rewritten })
  }
  return {
    version,
    target: input.target,
    origin: update.origin,
    payloadUrl,
    steps,
    ...input.latest ? {
      latest: {
        key: latestKey,
        source: `${update.binaryKeyPrefix}/${installerFilename}`,
      },
    } : {},
  }
}

/**
 * Execute one plan against the server: fetch each asset through a signed URL, verify the bytes on the
 * server, then rename into place; the feeds are last, so none points at a binary that is not there.
 * A feed may change, but never back: one that already offers a newer version stops the publish before it is
 * replaced, so publishing an older tag (to fill in a missing channel, say) cannot take a channel back.
 * @param plan - the plan to execute.
 * @param options - how to reach GitHub and the server.
 * @returns the keys written and the keys already identical.
 * @throws When the server root is not absolute, a versioned file is already public with other bytes, a feed
 *   already offers a newer version, or a check fails.
 */
export async function publishReleasePlan(plan: ReleasePublishPlan, options: {
  readonly assets: readonly GitHubAsset[]
  readonly downloadUrl: (assetId: number) => Promise<string>
  readonly remote: ServerRemote
  readonly root: string
  readonly say?: (line: string) => void
}): Promise<{ uploaded: string[]; unchanged: string[] }> {
  const { remote, root } = options
  const say = options.say ?? ((line: string) => process.stdout.write(`${line}\n`))
  if (!root.startsWith('/') || root.includes('/../') || root.endsWith('/..')) {
    throw new Error('desktop release publish: root must be an absolute path')
  }
  const idOf = new Map(options.assets.map(asset => [asset.name, asset.id]))
  const scratch = await mkdtemp(join(tmpdir(), 'vibedev-release-publish-'))
  const uploaded: string[] = []
  const unchanged: string[] = []
  try {
    for (const step of plan.steps) {
      const target = posix.join(root, step.key)
      const local = step.contents === undefined ? undefined : join(scratch, basename(step.key))
      if (local !== undefined) await writeFile(local, step.contents as string)
      const expected = step.sha512 ?? (local === undefined ? undefined : createHash('sha512').update(step.contents as string).digest('hex'))
      // A feed the plan generated is hashed here; a release asset is hashed the way its source states:
      // the feed's SHA-512 for the updater payload, GitHub's SHA-256 for everything else.
      const algorithm = expected !== undefined ? 'sha512' as const : step.sha256 === undefined ? undefined : 'sha256' as const
      const wanted = algorithm === 'sha512' ? expected : algorithm === 'sha256' ? step.sha256 : undefined
      // The same connection reads the version a feed offers now, from its top-level `version:` line.
      const answer = algorithm === undefined
        ? ''
        : await remote.ssh(`${algorithm}sum -- ${quote(target)} 2>/dev/null || true${step.kind === 'feed'
          ? `; grep -m 1 '^version:' -- ${quote(target)} 2>/dev/null || true`
          : ''}`)
      const existing = answer.trim().split(/\s+/u)[0] ?? ''
      if (wanted !== undefined && existing === wanted) {
        unchanged.push(step.key)
        say(`desktop release publish: unchanged ${step.key}`)
        continue
      }
      if (step.kind === 'binary' && existing !== '' && wanted !== undefined && existing !== wanted) {
        throw new Error(`desktop release publish: ${step.key} is already public with different bytes; published files are immutable`)
      }
      const offered = step.kind === 'feed' ? /^version:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/mu.exec(answer)?.[1] : undefined
      if (offered !== undefined && valid(offered) !== null && gt(offered, plan.version)) {
        throw new Error(`desktop release publish: ${step.key} already offers ${offered}, newer than ${plan.version}; a feed never moves back to an older release`)
      }
      const staged = `${target}.uploading-${randomBytes(6).toString('hex')}`
      await remote.ssh(`mkdir -p -- ${quote(posix.dirname(target))}`)
      if (local !== undefined) {
        await remote.copy(local, staged)
      }
      else {
        const assetId = step.assetName === undefined ? undefined : idOf.get(step.assetName)
        if (assetId === undefined) throw new Error(`desktop release publish: ${step.key} has no release asset to fetch`)
        await remote.fetch(await options.downloadUrl(assetId), staged)
      }
      const checks: string[] = []
      if (step.sha512 !== undefined) checks.push(`[ "$(sha512sum < ${quote(staged)} | cut -d' ' -f1)" = ${quote(step.sha512)} ]`)
      if (step.sha256 !== undefined) checks.push(`[ "$(sha256sum < ${quote(staged)} | cut -d' ' -f1)" = ${quote(step.sha256)} ]`)
      if (checks.length === 0 && step.size !== undefined) {
        checks.push(`[ "$(stat -c%s -- ${quote(staged)})" = ${quote(String(step.size))} ]`)
      }
      const verify = checks.length === 0 ? ':' : checks.join(' && ')
      await remote.ssh(`if ${verify} && chmod 644 -- ${quote(staged)} && mv -f -- ${quote(staged)} ${quote(target)}; then :; else rm -f -- ${quote(staged)}; exit 1; fi`)
      uploaded.push(step.key)
      say(`desktop release publish: uploaded ${step.key}`)
    }
    if (plan.latest !== undefined) {
      const source = posix.join(root, plan.latest.source)
      const target = posix.join(root, plan.latest.key)
      await remote.ssh(`mkdir -p -- ${quote(posix.dirname(target))}`)
      await remote.ssh(`if cp -f -- ${quote(source)} ${quote(target)} && [ "$(sha512sum < ${quote(source)} | cut -d' ' -f1)" = "$(sha512sum < ${quote(target)} | cut -d' ' -f1)" ]; then chmod 644 -- ${quote(target)}; else rm -f -- ${quote(target)}; exit 1; fi`)
      uploaded.push(plan.latest.key)
      say(`desktop release publish: uploaded ${plan.latest.key} (copy of ${plan.latest.source})`)
    }
  }
  finally {
    await rm(scratch, { recursive: true, force: true })
  }
  return { uploaded, unchanged }
}

/**
 * The feed asset of one target inside a release.
 *
 * Both macOS architectures build a feed of the same name (`nightly-mac.yml`, or `stable-mac.yml`), so each job
 * attaches its copy under `<target>-<feed name>` (Linux too: `linux-x64-stable-linux.yml`); taking the plain name would
 * silently hand an Intel user an Apple-silicon payload. Releases published before 20261013.4 hold only the plain name,
 * so that stays accepted.
 * @param assets - the release's assets.
 * @param target - the target being published.
 * @param metadataFilename - the feed name electron-builder wrote.
 * @returns the asset to rewrite, or undefined when the release holds neither name.
 */
export function feedAssetFor(
  assets: readonly GitHubAsset[], target: PublishTarget, metadataFilename: string,
): GitHubAsset | undefined {
  return assets.find(asset => asset.name === `${target}-${metadataFilename}`)
    ?? assets.find(asset => asset.name === metadataFilename)
}

/**
 * The feed assets of one target inside a release, at most one per channel.
 *
 * electron-builder writes only the feed of the channel the installer was built for: `nightly.yml` /
 * `nightly-mac.yml` up to dsh 0.2.3-alpha.2 (every release published so far), `stable.yml` / `stable-mac.yml`
 * once alpha.3 made stable the packaging default. Either one publishes every channel.
 * @param assets - the release's assets.
 * @param target - the target being published.
 * @param version - the release version.
 * @returns the feed asset of each channel the release holds one for, in channel order.
 */
export function feedAssetsFor(
  assets: readonly GitHubAsset[], target: PublishTarget, version: string,
): { readonly channel: ReleaseChannel; readonly asset: GitHubAsset }[] {
  const { platform } = TARGET_PLATFORM[target]
  return RELEASE_CHANNELS.flatMap((channel) => {
    const asset = feedAssetFor(assets, target, desktopUpdateMetadataFilename(version, platform, channel))
    return asset === undefined ? [] : [{ channel, asset }]
  })
}

/**
 * Read the one feed a target's release publishes to every channel.
 * @param input - the release's assets and tag, the target, the release version, and how to read one asset.
 * @returns the feed text and the names of the assets it was read from.
 * @throws When the release holds no feed for the target, or holds two feeds that differ: every channel must offer
 *   one build.
 */
export async function readReleaseFeed(input: {
  readonly assets: readonly GitHubAsset[]
  readonly tag: string
  readonly target: PublishTarget
  readonly version: string
  readonly read: (asset: GitHubAsset) => Promise<string>
}): Promise<{ readonly text: string; readonly sources: readonly string[] }> {
  const found = feedAssetsFor(input.assets, input.target, input.version)
  if (found.length === 0) {
    const { platform } = TARGET_PLATFORM[input.target]
    const names = RELEASE_CHANNELS.map(channel => desktopUpdateMetadataFilename(input.version, platform, channel))
    throw new Error(`desktop release publish: release ${input.tag} has no ${names.map(name => `${input.target}-${name}`).join(' or ')} (nor ${
      names.join(' or ')}) to rewrite; it holds ${input.assets.map(asset => asset.name).join(', ')}`)
  }
  const texts: string[] = []
  for (const { asset } of found) texts.push(await input.read(asset))
  const [text] = texts
  if (text === undefined || texts.some(other => other !== text)) {
    throw new Error(`desktop release publish: release ${input.tag} holds ${found.map(entry => entry.asset.name).join(' and ')
    } with different contents; every channel must offer the same build`)
  }
  return { text, sources: found.map(entry => entry.asset.name) }
}

/**
 * What a publish prints before it starts, and all a dry run prints: every key in publication order, the channel of
 * each feed, and the one feed (its SHA-512, which the server's copy must equal afterwards) and payload they share.
 * @param plan - the plan to describe.
 * @param sources - the release assets the feed was read from.
 * @returns the lines to print.
 */
export function describeReleasePlan(plan: ReleasePublishPlan, sources: readonly string[]): string[] {
  const feeds = plan.steps.filter(step => step.kind === 'feed')
  const contents = feeds[0]?.contents
  return [
    `desktop release publish: ${plan.target} ${plan.version} -> ${plan.origin} (feed from release asset ${sources.join(', ')})`,
    ...plan.steps.map(step => `  ${step.kind.padEnd(6)} ${step.key}${step.channel === undefined ? '' : ` (${step.channel} channel)`}`),
    `  feeds  ${feeds.length} files with the same bytes: sha512 ${contents === undefined ? 'none' : createHash('sha512').update(contents).digest('hex')}, payload ${plan.payloadUrl}`,
    ...plan.latest === undefined ? [] : [`  latest ${plan.latest.key} (copy of ${plan.latest.source})`],
  ]
}

/**
 * Publish a release's installers and feeds to the download server, then read every key back through nginx.
 * @param args - CLI arguments: `--tag`, `--target`, `--ssh`, `--identity`, `--known-hosts`, `--root`,
 *   optional `--repo`, `--port`, `--environment`, `--latest`, `--dry-run`.
 * @throws When a required argument is missing or any step fails.
 */
export async function publishReleaseToServer(args: string[]): Promise<void> {
  // `pnpm run <script> -- --tag …` forwards its separator, so accept one.
  const cleaned = args[0] === '--' ? args.slice(1) : args
  const { values } = parseArgs({ args: cleaned, options: {
    repo: { type: 'string', default: 'VibeDev-Si/vibedev' }, tag: { type: 'string' }, target: { type: 'string' },
    environment: { type: 'string', default: 'production' }, ssh: { type: 'string' }, identity: { type: 'string' },
    'known-hosts': { type: 'string' }, root: { type: 'string' }, port: { type: 'string' },
    latest: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
  } })
  for (const name of ['tag', 'target', 'ssh', 'identity', 'known-hosts', 'root'] as const) {
    if (values[name] === undefined || values[name] === '') throw new Error(`desktop release publish: --${name} is required`)
  }
  const target = values.target
  if (!isPublishTarget(target)) throw new Error('desktop release publish: --target must be win-x64, mac-arm64, mac-x64 or linux-x64')
  if (values.environment !== 'test' && values.environment !== 'production') {
    throw new Error('desktop release publish: --environment must be test or production')
  }
  const repo = values.repo as string
  const tag = values.tag as string
  const root = values.root as string
  const productVersion = (JSON.parse(await readFile(join(APP_ROOT, 'package.json'), 'utf8')) as { version: string }).version
  const token = (await promisify(execFile)('gh', ['auth', 'token'], { windowsHide: true })).stdout.trim()
  const release = await githubRelease({ repo, tag, token })
  const version = releaseVersionFromTag(tag, productVersion)
  const feed = await readReleaseFeed({
    assets: release.assets, tag, target, version,
    read: async (asset) => {
      const response = await fetch(await githubAssetDownloadUrl({ repo, token }, asset.id))
      if (!response.ok) throw new Error(`desktop release publish: cannot read ${asset.name} (${response.status})`)
      return response.text()
    },
  })
  const plan = planReleasePublish({
    assets: release.assets, tag, productVersion, target,
    environment: values.environment as 'test' | 'production', latest: values.latest === true,
    feedText: feed.text, feedName: feed.sources.join(' / '),
  })
  for (const line of describeReleasePlan(plan, feed.sources)) process.stdout.write(`${line}\n`)
  if (values['dry-run'] === true) { process.stdout.write('desktop release publish: dry run, nothing sent\n'); return }
  const remote = sshRemote({
    destination: values.ssh as string, identity: resolve(values.identity as string),
    knownHosts: resolve(values['known-hosts'] as string),
    ...values.port === undefined ? {} : { port: Number(values.port) },
  })
  const result = await publishReleasePlan(plan, {
    assets: release.assets, remote, root,
    downloadUrl: assetId => githubAssetDownloadUrl({ repo, token }, assetId),
  })
  const host = new URL(plan.origin).hostname
  for (const key of [...result.uploaded, ...result.unchanged]) {
    const answer = (await remote.ssh(`curl -sS -o /dev/null -w '%{http_code}' --resolve ${quote(`${host}:443:127.0.0.1`)} ${quote(`https://${host}/${key}`)}`)).trim()
    if (answer !== '200') throw new Error(`desktop release publish: nginx does not serve ${key} (${answer})`)
  }
  process.stdout.write(`desktop release publish: done (${result.uploaded.length} uploaded, ${result.unchanged.length} unchanged; nginx serves all)\n`)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  publishReleaseToServer(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
