/**
 * VibeDev fork: every release is published to both update channels (`apps/desktop/scripts/publish-release.ts`,
 * RELEASE-CI.md). electron-builder writes only the feed of the channel the installer was built for — nightly up to
 * dsh 0.2.3-alpha.2, stable once alpha.3 made stable the packaging default — so each packaging job of
 * `.github/workflows/vibedev-release.yml` takes whichever one it finds, requires exactly one, and attaches it as
 * `<target>-<feed name>`; the publish script writes both channels' feeds from it. These tests run each job's upload
 * script on a fake artifact directory with `gh` replaced by a recorder. The Linux job attaches its AppImage (whose
 * blockmap is inside the file) and its completion record the same way, with a `<channel>-linux.yml` feed.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'

interface Step {
  readonly name?: string
  readonly run?: string
}

const workflow = parse(readFileSync(new URL('../../../.github/workflows/vibedev-release.yml', import.meta.url), 'utf8')) as {
  readonly jobs: Readonly<Record<string, { readonly steps?: readonly Step[] }>>
}
const VERSION = '0.2.3-alpha.3.20261201.1'
const TAG = `desktop-v${VERSION}`

interface PackagingJob {
  readonly job: 'windows' | 'macos' | 'macos-x64' | 'linux'
  readonly target: 'win-x64' | 'mac-arm64' | 'mac-x64' | 'linux-x64'
  /** The feed electron-builder writes for the nightly, the stable, then the develop channel. */
  readonly feeds: readonly [string, string, string]
  /** Every other file the job attaches. */
  readonly files: readonly string[]
}

const base = (target: string): string => `vibedev-${VERSION}-${target}`
const JOBS: readonly PackagingJob[] = [
  { job: 'windows', target: 'win-x64', feeds: ['nightly.yml', 'stable.yml', 'develop.yml'], files: [`${base('win-x64')}.exe`, `${base('win-x64')}.exe.blockmap`] },
  ...(['mac-arm64', 'mac-x64'] as const).map(target => ({
    job: target === 'mac-arm64' ? 'macos' as const : 'macos-x64' as const,
    target,
    feeds: ['nightly-mac.yml', 'stable-mac.yml', 'develop-mac.yml'] as const,
    files: [`${base(target)}.dmg`, `${base(target)}.zip`, `${base(target)}.zip.blockmap`, `${target}-release.json`],
  })),
  {
    job: 'linux', target: 'linux-x64', feeds: ['nightly-linux.yml', 'stable-linux.yml', 'develop-linux.yml'],
    files: [`vibedev-${VERSION}-linux-x86_64.AppImage`, 'linux-x64-release.json'],
  },
]

function uploadScript(job: string): string {
  const step = workflow.jobs[job]?.steps?.find(candidate => (candidate.run ?? '').includes('gh release upload'))
  expect(step, `${job}: upload step`).toBeDefined()
  return step?.run ?? ''
}

/** The shells the jobs run in: bash 3.2 on the macOS runners, pwsh on the Windows runner (Windows PowerShell here). */
const BASH = process.platform === 'win32'
  ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')].find(path => existsSync(path))
  : ['/bin/bash', '/usr/bin/bash'].find(path => existsSync(path))
const POWERSHELL = process.platform === 'win32'
  ? 'powershell.exe'
  : spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).error === undefined ? 'pwsh' : undefined

/** What one run of an upload script did. */
interface UploadRun {
  readonly status: number | null
  /** The arguments `gh` received, one per line; absent when it was never called. */
  readonly gh: string[] | undefined
  readonly output: string
  /** The job's staging directory for renamed feeds. */
  readonly staged: string
}

/**
 * Run one job's upload script in a fake checkout whose artifact directory holds the job's files and the given feeds.
 * @returns the exit status, what `gh` was asked, and the staging directory.
 */
function runUpload(job: PackagingJob, feeds: readonly string[]): UploadRun {
  const root = mkdtempSync(join(tmpdir(), 'vibedev-release-feeds-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const artifacts = join(root, 'apps', 'desktop', '.desktop-build', 'targets', job.target, 'artifacts')
  mkdirSync(artifacts, { recursive: true })
  for (const name of job.files) writeFileSync(join(artifacts, name), name)
  for (const name of feeds) writeFileSync(join(artifacts, name), `feed written as ${name}\n`)
  // Forward slashes serve Git Bash on Windows as well as both PowerShells.
  const temp = join(root, 'runner-temp').replaceAll('\\', '/')
  mkdirSync(temp)
  const log = join(root, 'gh.log').replaceAll('\\', '/')
  const env = { ...process.env, PACKAGE_VERSION: VERSION, RELEASE_TAG: TAG, RUNNER_TEMP: temp, GH_LOG: log }
  const script = uploadScript(job.job)
  const result = job.job === 'windows'
    ? spawnSync(POWERSHELL as string, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(
      `function gh { [System.IO.File]::WriteAllLines($env:GH_LOG, [string[]]$args) }\n${script}`, 'utf16le').toString('base64')],
    { cwd: root, env, encoding: 'utf8', timeout: 60_000 })
    : spawnSync(BASH as string, ['-c', `gh() { printf '%s\\n' "$@" > "$GH_LOG"; }\n${script}`], { cwd: root, env, encoding: 'utf8', timeout: 60_000 })
  return {
    status: result.status,
    gh: existsSync(log) ? readFileSync(log, 'utf8').split(/\r?\n/u).filter(line => line !== '') : undefined,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error === undefined ? '' : String(result.error)}`,
    staged: join(temp, 'release'),
  }
}

describe.each(JOBS)('the $job job', (job) => {
  it('looks for the feed of either channel instead of naming one, and requires exactly one', () => {
    const script = uploadScript(job.job)
    for (const feed of job.feeds) {
      expect(script).toContain(feed)
      // The asset name follows the feed electron-builder wrote; a fixed name would miss the other channel.
      expect(script).not.toContain(`${job.target}-${feed}`)
    }
    expect(script).toMatch(job.job === 'windows' ? /if \(\$feeds\.Count -ne 1\) \{ throw /u : /\[ "\$feed_count" -ne 1 \]/u)
  })

  const shell = job.job === 'windows' ? POWERSHELL : BASH
  const FEED_INDEX = { nightly: 0, stable: 1, develop: 2 } as const
  it.runIf(shell !== undefined).each([0, 1, 2])('attaches the feed of channel %i under the target name, with the installers', (channel) => {
    const feed = job.feeds[channel] as string
    const result = runUpload(job, [feed])
    expect(result.status, result.output).toBe(0)
    expect(result.gh?.slice(0, 3)).toEqual(['release', 'upload', TAG])
    expect(result.gh?.at(-1)).toBe('--clobber')
    const attached = result.gh?.slice(3, -1) ?? []
    expect(attached.map(path => basename(path)).sort()).toEqual([...job.files, `${job.target}-${feed}`].sort())
    const asset = attached.find(path => basename(path) === `${job.target}-${feed}`) as string
    expect(asset.replaceAll('\\', '/')).toBe(`${result.staged.replaceAll('\\', '/')}/${job.target}-${feed}`)
    expect(readFileSync(asset, 'utf8')).toBe(`feed written as ${feed}\n`)
  })

  it.runIf(shell !== undefined).each([[[]], [['nightly', 'stable']], [['stable', 'develop']]])('uploads nothing when the build holds %j feeds instead of one', (channels) => {
    const result = runUpload(job, channels.map(channel => job.feeds[FEED_INDEX[channel as keyof typeof FEED_INDEX]]))
    expect(result.status).not.toBe(0)
    expect(result.gh).toBeUndefined()
  })
})

it.runIf(BASH !== undefined)('uploads nothing from the linux job when the AppImage or the completion record is missing', () => {
  const linux = JOBS.find(entry => entry.job === 'linux') as PackagingJob
  for (const missing of linux.files) {
    const result = runUpload({ ...linux, files: linux.files.filter(name => name !== missing) }, ['stable-linux.yml'])
    expect(result.status, missing).not.toBe(0)
    expect(result.gh, missing).toBeUndefined()
  }
})
