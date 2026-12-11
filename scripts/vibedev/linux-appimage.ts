/**
 * VibeDev fork: check the Linux x64 AppImage that `.github/workflows/vibedev-release.yml` (job `linux`) attaches to the
 * draft release and `.github/workflows/vibedev-linux-verify.yml` keeps as a workflow artifact, before either does so.
 *
 * `check` reads what packaging left in the target's artifact directory: the one AppImage, the one `<channel>-linux.yml`
 * feed electron-builder wrote, the completion record `linux-x64-release.json` and the `linux-unpacked` tree the
 * packaging smoke ran. It extracts the AppImage with its own runtime (`--appimage-extract`, which needs no FUSE),
 * requires the extracted tree to carry every file of `linux-unpacked`, checks the launcher, desktop entry, update feed,
 * Landlock launcher, LibreOffice engine and command launcher in it, then runs two read-only probes with the packaged
 * Electron in Node mode: `vibedev-app --version` through the Linux branch of the command launcher, and a PNG round trip
 * through the packaged sharp (the Linux Electron sharp distribution).
 *
 * `launch` starts an extracted application (its `AppRun`) on the display of its environment (`xvfb-run` in CI) with a
 * throwaway home, waits until the DevTools endpoint lists a loaded page, requires the process to stay up a little
 * longer, then ends its process group. It shows that the packaged Electron starts and loads a window; a desktop session
 * (FUSE mount, Wayland, input methods, notifications, updates) still needs the manual smoke in RELEASE-CI.md.
 *
 * Usage:
 *   tsx scripts/vibedev/linux-appimage.ts check <artifacts> --version <build version> [--commit <sha>]
 *     [--extract <empty directory>] [--summary <file>]
 *   tsx scripts/vibedev/linux-appimage.ts launch <squashfs-root/AppRun> [--timeout <seconds>] [--log <file>]
 */
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { load } from 'js-yaml'
import { desktopUpdatePayloadFilename } from '../../apps/desktop-publisher/src/desktop-publish-targets.ts'
import { resolveDesktopAutoUpdateConfig } from '../../apps/desktop-publisher/src/desktop-auto-update-environment.mjs'
import { isEntry } from '../release/process.ts'

/** The release target this script checks. */
export const LINUX_TARGET = 'linux-x64'
/** The completion record packaging writes beside the artifacts (`desktopBuildRecordFilename`). */
export const LINUX_RECORD = `${LINUX_TARGET}-release.json`
/** The feeds electron-builder can write for the Linux x64 AppImage, one per update channel. */
export const LINUX_FEEDS = { 'nightly-linux.yml': 'nightly', 'stable-linux.yml': 'stable', 'develop-linux.yml': 'develop' } as const
/** The executable electron-builder names after `linux.executableName` (electron-builder-config.mjs). */
export const LINUX_EXECUTABLE = 'vibedev'
/** sharp as `prepare-dsh.ts` replaces it for Linux x64. */
export const LINUX_SHARP_VERSION = '0.35.4-electron.1'

/** The update channel a feed name stands for. */
export type LinuxChannel = typeof LINUX_FEEDS[keyof typeof LINUX_FEEDS]

const REPOSITORY = resolve(import.meta.dirname, '../..')

/**
 * The public feed directory a production Linux x64 build embeds, as packaging resolves it.
 * @returns `https://download.vibedev.studio/dsh-desk/feeds/linux-x64/`.
 */
export function linuxProductionFeedUrl(): string {
  return resolveDesktopAutoUpdateConfig({ DSH_DESKTOP_AUTO_UPDATE_ENV: 'production' }, 'linux', 'x64').publicUrl
}

/** The AppImage, the feed and the completion record found in one artifact directory. */
export interface LinuxArtifacts {
  readonly appImage: string
  readonly feed: keyof typeof LINUX_FEEDS
  readonly channel: LinuxChannel
  readonly record: string
}

/**
 * Pick the release files out of an artifact directory listing.
 * @param names - entries of the artifact directory.
 * @param version - the build version packaging was given.
 * @returns the AppImage, its one feed and the completion record.
 * @throws When an AppImage other than this version's is present, this version's is missing, the directory does not hold
 *   exactly one Linux feed, or the completion record is missing.
 */
export function findLinuxArtifacts(names: readonly string[], version: string): LinuxArtifacts {
  const appImage = desktopUpdatePayloadFilename(version, LINUX_TARGET)
  const problems: string[] = []
  const images = names.filter(name => name.endsWith('.AppImage'))
  if (images.length !== 1 || images[0] !== appImage) problems.push(`expected exactly ${appImage}, found ${images.join(', ') || 'no AppImage'}`)
  const feeds = names.filter((name): name is keyof typeof LINUX_FEEDS => Object.hasOwn(LINUX_FEEDS, name))
  if (feeds.length !== 1) problems.push(`expected exactly one of ${Object.keys(LINUX_FEEDS).join(', ')}, found ${feeds.join(', ') || 'none'}`)
  if (!names.includes(LINUX_RECORD)) problems.push(`missing ${LINUX_RECORD}`)
  const [feed] = feeds
  if (problems.length > 0 || feed === undefined) throw new Error(`linux AppImage: ${problems.join('; ')}`)
  return { appImage, feed, channel: LINUX_FEEDS[feed], record: LINUX_RECORD }
}

/**
 * Whether bytes start an x86-64 little-endian ELF executable.
 * @param header - at least the first 20 bytes of the file.
 * @returns the reason it is not one, or undefined.
 */
export function elfX64Problem(header: Buffer): string | undefined {
  if (header.length < 20 || header.readUInt32BE(0) !== 0x7f454c46) return 'not an ELF file'
  if (header[4] !== 2 || header[5] !== 1) return 'not a 64-bit little-endian ELF file'
  if (header.readUInt16LE(18) !== 0x3e) return `ELF machine ${header.readUInt16LE(18)} is not x86-64`
  return undefined
}

/**
 * Whether bytes start a type 2 AppImage for x86-64: an x86-64 ELF runtime whose identification padding carries `AI\x02`.
 * @param header - at least the first 20 bytes of the file.
 * @returns the reason it is not one, or undefined.
 */
export function appImageHeaderProblem(header: Buffer): string | undefined {
  const elf = elfX64Problem(header)
  if (elf !== undefined) return elf
  if (header[8] !== 0x41 || header[9] !== 0x49 || header[10] !== 0x02) return 'no type 2 AppImage magic (AI\\x02 at offset 8)'
  return undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * Check the feed electron-builder wrote against the AppImage beside it.
 * @param text - the feed as written.
 * @param expected - the build version, the AppImage name, and its SHA-512 (base64, as electron-builder writes it) and size.
 * @returns every difference; empty when the feed describes exactly this AppImage.
 */
export function linuxFeedProblems(text: string, expected: {
  readonly version: string
  readonly appImage: string
  readonly sha512: string
  readonly size: number
}): string[] {
  let metadata: Record<string, unknown> | undefined
  try {
    metadata = record(load(text))
  }
  catch (error) {
    return [`feed is not YAML: ${error instanceof Error ? error.message : String(error)}`]
  }
  if (metadata === undefined) return ['feed is not a YAML mapping']
  const problems: string[] = []
  if (metadata.version !== expected.version) problems.push(`feed version ${String(metadata.version)} is not ${expected.version}`)
  const files = Array.isArray(metadata.files) ? metadata.files : []
  const entry = record(files[0])
  if (files.length !== 1 || entry === undefined) return [...problems, 'feed must list exactly one file']
  if (entry.url !== expected.appImage) problems.push(`feed names ${String(entry.url)}, not ${expected.appImage}`)
  if (entry.sha512 !== expected.sha512) problems.push('feed SHA-512 differs from the AppImage')
  if (entry.size !== expected.size) problems.push(`feed size ${String(entry.size)} differs from the AppImage (${expected.size})`)
  // electron-builder appends the blockmap to the AppImage; differential updates read it through this size.
  if (typeof entry.blockMapSize !== 'number' || entry.blockMapSize <= 0) problems.push('feed has no blockMapSize for the appended blockmap')
  if (metadata.path !== undefined && metadata.path !== entry.url) problems.push(`feed path ${JSON.stringify(metadata.path)} differs from its file`)
  if (metadata.sha512 !== undefined && metadata.sha512 !== entry.sha512) problems.push('feed top-level SHA-512 differs from its file')
  return problems
}

/**
 * Check the completion record packaging writes after its smoke.
 * @param value - the parsed `linux-x64-release.json`.
 * @param expected - build version, the channel of the feed beside it, the production feed URL and, when known, the commit.
 * @returns every difference; empty for a clean production build of this commit.
 */
export function linuxRecordProblems(value: unknown, expected: {
  readonly version: string
  readonly channel: LinuxChannel
  readonly publicUrl: string
  readonly commit?: string
}): string[] {
  const entry = record(value)
  if (entry === undefined) return [`${LINUX_RECORD} is not a JSON object`]
  const problems: string[] = []
  const wanted: Record<string, unknown> = {
    schemaVersion: 1, target: LINUX_TARGET, version: expected.version, environment: 'production',
    channel: expected.channel, publicUrl: expected.publicUrl, dirty: false,
    ...expected.commit === undefined ? {} : { commit: expected.commit },
  }
  for (const [key, value] of Object.entries(wanted)) {
    if (entry[key] !== value) problems.push(`${LINUX_RECORD} ${key} is ${JSON.stringify(entry[key])}, expected ${JSON.stringify(value)}`)
  }
  if (typeof entry.commit !== 'string' || !/^[0-9a-f]{40}$/u.test(entry.commit)) problems.push(`${LINUX_RECORD} names no commit`)
  return problems
}

/**
 * Check the update configuration electron-builder writes into `resources/app-update.yml`.
 * @param text - the file's contents.
 * @param expected - the feed directory and channel the build was packaged for.
 * @returns every difference; empty when the AppImage checks the expected feed.
 */
export function appUpdateProblems(text: string, expected: { readonly publicUrl: string; readonly channel: LinuxChannel }): string[] {
  let config: Record<string, unknown> | undefined
  try {
    config = record(load(text))
  }
  catch {
    config = undefined
  }
  if (config === undefined) return ['app-update.yml is not a YAML mapping']
  const problems: string[] = []
  if (config.provider !== 'generic') problems.push(`app-update.yml provider is ${String(config.provider)}`)
  if (config.url !== expected.publicUrl) problems.push(`app-update.yml url is ${String(config.url)}, expected ${expected.publicUrl}`)
  if (config.channel !== expected.channel) problems.push(`app-update.yml channel is ${String(config.channel)}, expected ${expected.channel}`)
  return problems
}

/**
 * Check the desktop entry the AppImage carries for desktop integration.
 * @param text - the `.desktop` file.
 * @returns every difference; empty when it starts AppRun, leaves the sandbox decision to AppRun and claims the scheme.
 */
export function desktopEntryProblems(text: string): string[] {
  const fields = new Map(text.split(/\r?\n/u).flatMap((line) => {
    const separator = line.indexOf('=')
    return separator > 0 ? [[line.slice(0, separator), line.slice(separator + 1)] as const] : []
  }))
  const problems: string[] = []
  if (fields.get('Name') !== 'VibeDev') problems.push(`desktop entry Name is ${String(fields.get('Name'))}`)
  const exec = fields.get('Exec') ?? ''
  if (!/^AppRun(?:\s|$)/u.test(exec) || !exec.includes('%U')) problems.push(`desktop entry Exec is ${exec || 'missing'}`)
  // AppRun adds --no-sandbox only where user namespaces are unavailable; the entry must not force it everywhere.
  if (exec.includes('--no-sandbox')) problems.push('desktop entry forces --no-sandbox')
  if (!(fields.get('MimeType') ?? '').split(';').includes('x-scheme-handler/vibedev-app')) problems.push('desktop entry does not claim x-scheme-handler/vibedev-app')
  return problems
}

/**
 * Check the AppImage launcher electron-builder generates.
 * @param text - `AppRun`.
 * @returns every difference; empty when it starts the VibeDev executable with the user-namespace sandbox fallback.
 */
export function appRunProblems(text: string): string[] {
  const problems: string[] = []
  if (!text.includes(`BIN="$APPDIR/${LINUX_EXECUTABLE}"`)) problems.push(`AppRun does not start $APPDIR/${LINUX_EXECUTABLE}`)
  if (!text.includes('unshare -Ur true')) problems.push('AppRun has no user-namespace probe for the Chromium sandbox')
  return problems
}

/** One regular file or link of a tree, by its `/`-separated path. */
interface TreeEntry {
  readonly kind: 'file' | 'link'
  readonly size: number
  readonly executable: boolean
  readonly target?: string
}

/**
 * List every regular file and symbolic link below a directory.
 * @param root - directory to walk.
 * @returns entries by relative `/`-separated path.
 * @throws When the tree holds something other than files, links and directories.
 */
export function listTree(root: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>()
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stat = lstatSync(path)
      const key = relative(root, path).split(sep).join('/')
      if (stat.isDirectory()) visit(path)
      else if (stat.isSymbolicLink()) entries.set(key, { kind: 'link', size: 0, executable: false, target: readlinkSync(path) })
      else if (stat.isFile()) entries.set(key, { kind: 'file', size: stat.size, executable: (stat.mode & 0o111) !== 0 })
      else throw new Error(`linux AppImage: ${path} is not a file, link or directory`)
    }
  }
  visit(root)
  return entries
}

/**
 * Require an extracted AppImage to carry the tree packaging smoked: every file and link of `linux-unpacked` at the same
 * path, with the same size, executable bit and link target. The AppImage adds its launcher, desktop entry and icons.
 * @param unpacked - entries of `linux-unpacked`.
 * @param extracted - entries of the extracted AppImage.
 * @returns every difference, at most 20 listed, then a count.
 */
export function treeProblems(unpacked: ReadonlyMap<string, TreeEntry>, extracted: ReadonlyMap<string, TreeEntry>): string[] {
  const problems: string[] = []
  for (const [path, entry] of unpacked) {
    const found = extracted.get(path)
    if (found === undefined) problems.push(`${path} is missing from the AppImage`)
    else if (found.kind !== entry.kind || found.size !== entry.size
      || found.executable !== entry.executable || found.target !== entry.target) {
      problems.push(`${path} differs between linux-unpacked and the AppImage`)
    }
  }
  return problems.length > 20 ? [...problems.slice(0, 20), `${problems.length - 20} more differences`] : problems
}

/**
 * Find the files below a directory whose `/`-separated relative path ends with a suffix.
 * @param entries - entries of the tree.
 * @param suffix - the path ending to look for, starting after a `/`.
 * @returns matching relative paths.
 */
export function pathsEndingWith(entries: ReadonlyMap<string, TreeEntry>, suffix: string): string[] {
  return [...entries.keys()].filter(path => path === suffix || path.endsWith(`/${suffix}`))
}

/**
 * The pages a running application has loaded, from the DevTools endpoint's `/json/list`.
 * @param value - the parsed response.
 * @returns the URLs of page targets that hold a document; the DevTools front end and blank pages are left out.
 */
export function loadedPages(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const target = record(item)
    const url = typeof target?.url === 'string' ? target.url : ''
    return target?.type === 'page' && url !== '' && url !== 'about:blank' && !url.startsWith('devtools:') ? [url] : []
  })
}

function header(path: string, length = 64): Buffer {
  const descriptor = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    return buffer.subarray(0, readSync(descriptor, buffer, 0, length, 0))
  }
  finally {
    closeSync(descriptor)
  }
}

async function digest(path: string, algorithm: 'sha256' | 'sha512', encoding: 'hex' | 'base64'): Promise<string> {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest(encoding)
}

/** Environment for the packaged Electron in Node mode: a throwaway home, nothing inherited from a Desktop session. */
function nodeModeEnvironment(home: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:ELECTRON_|DSH_|APPIMAGE|APPDIR$|npm_|pnpm_)/iu.test(name)))
  return {
    ...inherited, ELECTRON_RUN_AS_NODE: '1', HOME: home, DSH_HOME: join(home, '.vibedev-app'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
  }
}

/**
 * Whether the PNG round trip ran through the Linux Electron sharp distribution: a 2×2 image came back, and the version
 * sharp reports, when it reports one, is that distribution's (its package version, or the sharp release it builds).
 * @param answer - what the probe printed.
 * @returns whether the answer is acceptable; the pixels are compared separately.
 */
export function sharpProbeMatches(answer: { readonly sharp?: unknown; readonly width?: unknown; readonly height?: unknown }): boolean {
  const release = LINUX_SHARP_VERSION.split('-')[0] as string
  const version = answer.sharp
  return answer.width === 2 && answer.height === 2
    && (version === undefined || version === null || version === LINUX_SHARP_VERSION || version === release)
}

/** A PNG round trip through the packaged sharp, in the packaged Electron's Node mode. */
const SHARP_PROBE = [
  "const sharp = require('node:module').createRequire(process.argv[1])('sharp')",
  ';(async () => {',
  '  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer()',
  '  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true })',
  '  process.stdout.write(JSON.stringify({ sharp: sharp.versions?.sharp ?? null, vips: sharp.versions?.vips ?? null,',
  '    width: info.width, height: info.height, pixels: [...data] }))',
  '})().catch((error) => { console.error(error); process.exit(1) })',
].join('\n')

/**
 * What a finished child process wrote, or why it could not start.
 * @param result - the result of `spawnSync` with an encoding.
 * @returns its standard output and the tail of its standard error, or the start failure in place of both.
 */
function processOutput(result: SpawnSyncReturns<string>): { readonly stdout: string; readonly diagnostic: string } {
  // A child that could not start has no output streams; its error says why.
  if (result.error !== undefined) return { stdout: '', diagnostic: result.error.message }
  return { stdout: result.stdout, diagnostic: result.stderr.slice(-2000) }
}

/**
 * Check one artifact directory; see the module description.
 * @param artifacts - `apps/desktop/.desktop-build/targets/linux-x64/artifacts`.
 * @param options - build version, optional commit, extraction directory and job summary file.
 * @returns the summary line for the job summary.
 * @throws With every problem found.
 */
export async function checkLinuxAppImage(artifacts: string, options: {
  readonly version: string
  readonly commit?: string
  readonly extract?: string
}): Promise<string> {
  const found = findLinuxArtifacts(readdirSync(artifacts), options.version)
  const appImage = join(artifacts, found.appImage)
  const publicUrl = linuxProductionFeedUrl()
  const problems: string[] = []
  const imageProblem = appImageHeaderProblem(header(appImage))
  if (imageProblem !== undefined) problems.push(`${found.appImage}: ${imageProblem}`)
  if ((statSync(appImage).mode & 0o111) === 0) problems.push(`${found.appImage} is not executable`)
  const size = statSync(appImage).size
  problems.push(...linuxFeedProblems(readFileSync(join(artifacts, found.feed), 'utf8'), {
    version: options.version, appImage: found.appImage, sha512: await digest(appImage, 'sha512', 'base64'), size,
  }))
  problems.push(...linuxRecordProblems(JSON.parse(readFileSync(join(artifacts, found.record), 'utf8')), {
    version: options.version, channel: found.channel, publicUrl, ...options.commit === undefined ? {} : { commit: options.commit },
  }))
  if (problems.length > 0) throw new Error(`linux AppImage: ${problems.join('\n  ')}`)

  // The AppImage's own runtime extracts it; this also shows the static runtime starts on this machine.
  const workspace = options.extract ?? mkdtempSync(join(tmpdir(), 'vibedev-appimage-'))
  mkdirSync(workspace, { recursive: true })
  if (existsSync(join(workspace, 'squashfs-root'))) throw new Error(`linux AppImage: ${workspace} already holds squashfs-root`)
  const extraction = spawnSync(appImage, ['--appimage-extract'], { cwd: workspace, stdio: 'ignore', timeout: 600_000 })
  const root = join(workspace, 'squashfs-root')
  if (extraction.status !== 0 || !existsSync(root)) {
    throw new Error(`linux AppImage: --appimage-extract failed (${String(extraction.status ?? extraction.signal ?? extraction.error)})`)
  }
  const extracted = listTree(root)
  const unpacked = listTree(join(artifacts, 'linux-unpacked'))
  problems.push(...treeProblems(unpacked, extracted))
  for (const path of [LINUX_EXECUTABLE, 'resources/app.asar', 'resources/app-update.yml']) {
    if (extracted.has(path) && unpacked.has(path)
      && await digest(join(root, path), 'sha256', 'hex') !== await digest(join(artifacts, 'linux-unpacked', path), 'sha256', 'hex')) {
      problems.push(`${path} differs between linux-unpacked and the AppImage`)
    }
  }
  const text = (path: string): string => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : ''
  problems.push(...appRunProblems(text('AppRun')).concat(extracted.get('AppRun')?.executable === true ? [] : ['AppRun is not executable']))
  problems.push(...desktopEntryProblems(text(`${LINUX_EXECUTABLE}.desktop`)))
  problems.push(...appUpdateProblems(text('resources/app-update.yml'), { publicUrl, channel: found.channel }))
  const executableProblem = extracted.get(LINUX_EXECUTABLE)?.executable === true ? elfX64Problem(header(join(root, LINUX_EXECUTABLE))) : 'missing or not executable'
  if (executableProblem !== undefined) problems.push(`${LINUX_EXECUTABLE}: ${executableProblem}`)
  if (!extracted.has('resources/app.asar')) problems.push('resources/app.asar is missing')
  const landlock = pathsEndingWith(extracted, '@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run')
    .filter(path => path.startsWith('resources/app.asar.unpacked/'))
  if (landlock.length === 0) problems.push('the Landlock launcher is not unpacked')
  for (const path of landlock) {
    const problem = extracted.get(path)?.executable === true ? elfX64Problem(header(join(root, path))) : 'not executable'
    if (problem !== undefined) problems.push(`${path}: ${problem}`)
  }
  if (pathsEndingWith(extracted, '@deepseek-ai/libreoffice-kit-linux-x64-glibc/prebuilds.json').length === 0) {
    problems.push('the Linux LibreOffice engine is not unpacked')
  }
  const launcher = 'resources/runtime/cli/bin/vibedev-app'
  if (extracted.get(launcher)?.executable !== true) problems.push(`${launcher} is missing or not executable`)
  if (problems.length > 0) throw new Error(`linux AppImage: ${problems.join('\n  ')}`)

  const home = mkdtempSync(join(tmpdir(), 'vibedev-appimage-home-'))
  try {
    const environment = nodeModeEnvironment(home)
    const productVersion = (JSON.parse(readFileSync(join(REPOSITORY, 'apps/desktop/package.json'), 'utf8')) as { version: string }).version
    const cli = spawnSync(join(root, launcher), ['--version'], { cwd: home, env: environment, encoding: 'utf8', timeout: 120_000 })
    const cliOutput = processOutput(cli)
    const cliVersion = cliOutput.stdout.trim()
    if (cli.status !== 0 || cliVersion !== productVersion) {
      problems.push(`vibedev-app --version answered ${JSON.stringify(cliVersion)} with status ${String(cli.status)}, `
        + `expected ${productVersion}: ${cliOutput.diagnostic}`)
    }
    const probe = spawnSync(join(root, LINUX_EXECUTABLE), ['-e', SHARP_PROBE, join(root, 'resources/app.asar/dsh/package.json')],
      { cwd: home, env: environment, encoding: 'utf8', timeout: 120_000 })
    const probeOutput = processOutput(probe)
    const answer = probeOutput.stdout
    let sharp: { sharp?: unknown; vips?: unknown; width?: unknown; height?: unknown; pixels?: unknown } = {}
    try { sharp = JSON.parse(answer || '{}') as typeof sharp }
    catch { sharp = {} }
    const red = JSON.stringify(Array.from({ length: 4 }, () => [255, 0, 0, 255]).flat())
    if (probe.status !== 0 || !sharpProbeMatches(sharp) || JSON.stringify(sharp.pixels) !== red) {
      problems.push(`packaged sharp PNG round trip failed with status ${String(probe.status)}: ${answer.slice(-500)} ${probeOutput.diagnostic}`)
    }
    if (problems.length > 0) throw new Error(`linux AppImage: ${problems.join('\n  ')}`)
    return `${found.appImage}: ${(size / 1024 / 1024).toFixed(1)} MiB, ${found.feed} (${found.channel}), `
      + `${unpacked.size} files identical to linux-unpacked, vibedev-app ${cliVersion}, sharp ${String(sharp.sharp)} / libvips ${String(sharp.vips)}`
  }
  finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function freePort(): Promise<number> {
  return await new Promise((accept, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (typeof address === 'object' && address !== null) accept(address.port)
        else reject(new Error('linux AppImage: no free local port'))
      })
    })
  })
}

const pause = (milliseconds: number): Promise<void> => new Promise(accept => setTimeout(accept, milliseconds))

/**
 * Ask a starting application's DevTools endpoint for its loaded pages.
 * @param port - the `--remote-debugging-port` it was started with.
 * @returns the loaded page URLs; empty while the endpoint does not answer yet or answers something else.
 */
async function devToolsPages(port: number): Promise<string[]> {
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
  } catch (_notListening) {
    // The browser process opens the endpoint only once it is up; the caller asks again until its deadline.
    return []
  }
  if (!response.ok) return []
  return loadedPages(await response.json().catch((_notJson: unknown) => undefined))
}

/**
 * Start an extracted application and wait for a loaded page; see the module description.
 * @param appRun - `squashfs-root/AppRun`.
 * @param options - how long to wait for a page, how long it must then stay up, and where to write its output.
 * @returns the loaded page URLs.
 * @throws When the application exits, reports a fatal startup error or loads no page in time.
 */
export async function launchLinuxApplication(appRun: string, options: {
  readonly timeoutMs: number
  readonly settleMs: number
  readonly log: string
}): Promise<string[]> {
  const home = mkdtempSync(join(tmpdir(), 'vibedev-appimage-launch-'))
  const fatal = join(home, 'fatal.txt')
  const port = await freePort()
  mkdirSync(dirname(options.log), { recursive: true })
  const output = openSync(options.log, 'a')
  const { ELECTRON_RUN_AS_NODE: _node, ...graphical } = nodeModeEnvironment(home)
  const child = spawn(appRun, [`--remote-debugging-port=${port}`], {
    cwd: home, detached: true, stdio: ['ignore', output, output],
    env: { ...graphical, DSH_DESKTOP_DIAGNOSTIC_FILE: fatal, ELECTRON_ENABLE_LOGGING: '1' },
  })
  // The child's listeners set this while the code below awaits, so it is read through a call, never a narrowed variable.
  const state: { exit: string | undefined } = { exit: undefined }
  const exited = (): string | undefined => state.exit
  child.once('exit', (code, signal) => { state.exit = `exited with ${String(code ?? signal)}` })
  child.once('error', (error) => { state.exit = `failed to start: ${error.message}` })
  const stop = async (): Promise<void> => {
    if (child.pid === undefined || exited() !== undefined) return
    try { process.kill(-child.pid, 'SIGTERM') } catch (_alreadyGone) { return }
    for (let waited = 0; waited < 10_000 && exited() === undefined; waited += 250) await pause(250)
    if (exited() !== undefined) return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (_alreadyGone) {
      // The process group ended between the last check and the kill; nothing is left to stop.
    }
  }
  const failure = (reason: string): Error => {
    const tail = existsSync(options.log) ? readFileSync(options.log, 'utf8').slice(-4000) : ''
    const diagnostic = existsSync(fatal) ? readFileSync(fatal, 'utf8') : ''
    return new Error(`linux AppImage: the application ${reason}${diagnostic ? `\nfatal: ${diagnostic}` : ''}\n--- output tail ---\n${tail}`)
  }
  try {
    const deadline = Date.now() + options.timeoutMs
    let pages: string[] = []
    while (pages.length === 0) {
      const exit = exited()
      if (exit !== undefined) throw failure(exit)
      if (existsSync(fatal)) throw failure('reported a fatal startup error')
      if (Date.now() > deadline) throw failure(`loaded no page within ${options.timeoutMs / 1000} seconds`)
      pages = await devToolsPages(port)
      if (pages.length === 0) await pause(1000)
    }
    await pause(options.settleMs)
    const exit = exited()
    if (exit !== undefined) throw failure(`${exit} after loading ${pages.join(', ')}`)
    if (existsSync(fatal)) throw failure('reported a fatal error after loading its page')
    return pages
  }
  finally {
    await stop()
    closeSync(output)
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    version: { type: 'string' }, commit: { type: 'string' }, extract: { type: 'string' }, summary: { type: 'string' },
    timeout: { type: 'string', default: '120' }, log: { type: 'string' },
  } })
  const [path] = positionals
  if (positionals.length !== 1 || path === undefined) throw new Error('usage: linux-appimage.ts check <artifacts> --version <v> | launch <AppRun>')
  if (command === 'check') {
    if (values.version === undefined || values.version === '') throw new Error('linux AppImage: --version is required')
    const line = await checkLinuxAppImage(resolve(path), {
      version: values.version,
      ...values.commit === undefined ? {} : { commit: values.commit },
      ...values.extract === undefined ? {} : { extract: resolve(values.extract) },
    })
    process.stdout.write(`${line}\n`)
    if (values.summary !== undefined) appendFileSync(values.summary, `- ${line}\n`)
  }
  else if (command === 'launch') {
    const timeout = Number(values.timeout)
    if (!Number.isInteger(timeout) || timeout <= 0) throw new Error('linux AppImage: --timeout must be a positive number of seconds')
    const log = resolve(values.log ?? join(tmpdir(), 'vibedev-appimage-launch.log'))
    const pages = await launchLinuxApplication(resolve(path), { timeoutMs: timeout * 1000, settleMs: 10_000, log })
    process.stdout.write(`linux AppImage: started and loaded ${pages.join(', ')}; output in ${log}\n`)
    if (values.summary !== undefined) appendFileSync(values.summary, `- xvfb start: loaded ${pages.join(', ')}\n`)
  }
  else {
    throw new Error(`linux AppImage: unknown command ${JSON.stringify(command)}; use check or launch`)
  }
}

if (isEntry(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
