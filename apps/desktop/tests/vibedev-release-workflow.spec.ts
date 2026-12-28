/**
 * VibeDev fork: `.github/workflows/vibedev-release.yml` builds, signs and notarizes the macOS Computer Use helper once in
 * the `macos-helper` job, and each macOS packaging job stages that artifact before it packages and checks the shipped ZIP
 * for it. Without the helper the Mac installer has no Computer Use and reports "helper application is missing"
 * (desktop-v0.2.3-alpha.2.20261123.1 and earlier).
 *
 * The `linux` job packages the Linux x64 AppImage on ubuntu-24.04 with the production settings, checks it with
 * `scripts/vibedev/linux-appimage.ts` and starts it under xvfb before attaching it; `vibedev-linux-verify.yml` runs the
 * same steps without a tag or a release.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lt } from 'semver'
import { describe, expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'
import { validateDesktopBuildVersion } from '../scripts/desktop-build-version.mjs'

interface Step {
  readonly name?: string
  readonly id?: string
  readonly run?: string
  readonly if?: string
  readonly uses?: string
  readonly with?: Readonly<Record<string, unknown>>
  readonly env?: Readonly<Record<string, unknown>>
  readonly 'continue-on-error'?: unknown
}
const LEAKS = /set -x|set -o xtrace|Set-PSDebug|printenv|(?:^|[\s;|&(])env(?:\s|$)|Get-ChildItem\s+env:|\bdir\s+env:|ls\s+env:/imu
interface Job {
  readonly 'runs-on'?: string
  readonly needs?: unknown
  readonly if?: string
  readonly strategy?: unknown
  readonly env?: Readonly<Record<string, unknown>>
  readonly steps?: readonly Step[]
}
/**
 * The default Xcode of the macos-26 image (actions/runner-images macos-26-arm64-Readme.md). dsh 0.3.0-alpha.1's helper
 * needs Xcode 26.5 or later; the macos-15 images stop at Xcode 26.3, whose Swift 6.2.4 rejects five of its closure captures.
 */
const HELPER_XCODE = '/Applications/Xcode_26.6.app/Contents/Developer'
/** The artifact the helper job uploads and both macOS packaging jobs download. */
const HELPER_ARTIFACT = 'cua-helper-macos-${{ github.run_id }}'

const workflow = parse(readFileSync(new URL('../../../.github/workflows/vibedev-release.yml', import.meta.url), 'utf8')) as {
  readonly jobs: Readonly<Record<string, Job>>
}
/** Runs the `linux` job's steps on any branch, without a tag, a release or a secret. */
const verification = parse(readFileSync(new URL('../../../.github/workflows/vibedev-linux-verify.yml', import.meta.url), 'utf8')) as {
  readonly on?: unknown
  readonly permissions?: unknown
  readonly env?: unknown
  readonly jobs: Readonly<Record<string, Job>>
}
/** Where packaging leaves the Linux x64 artifacts. */
const LINUX_ARTIFACTS = 'apps/desktop/.desktop-build/targets/linux-x64/artifacts'

function steps(job: string): readonly Step[] {
  const found = workflow.jobs[job]?.steps
  expect(found, `job ${job}`).toBeDefined()
  return found ?? []
}

function index(job: string, predicate: (step: Step) => boolean, label: string): number {
  const position = steps(job).findIndex(predicate)
  expect(position, `${job}: ${label}`).toBeGreaterThanOrEqual(0)
  return position
}

const run = (step: Step): string => step.run ?? ''

describe('the macos-helper job', () => {
  const job = 'macos-helper'
  const build = (): Step => steps(job)[index(job, step => run(step).includes('scripts/cua-helper/package.ts'), 'helper build')]!
  const upload = (): Step => steps(job)[index(job, step => step.with?.name === HELPER_ARTIFACT, 'helper upload')]!

  it('runs once on the macos-26 image, after the draft exists', () => {
    expect(workflow.jobs[job]?.['runs-on']).toBe('macos-26')
    expect(workflow.jobs[job]?.needs).toBe('prepare')
  })

  it('builds with package.ts after writing .env.macos, in one failing step, then uploads the archive', () => {
    const settings = index(job, step => run(step).includes("writeFileSync('apps/desktop/.env.macos'"), 'write .env.macos')
    const built = index(job, step => run(step).includes('scripts/cua-helper/package.ts'), 'helper build')
    const uploaded = index(job, step => step.with?.name === HELPER_ARTIFACT, 'helper upload')
    expect(settings).toBeLessThan(built)
    expect(built).toBeLessThan(uploaded)
    const script = run(build())
    expect(script).toMatch(/^set -euo pipefail$/mu)
    expect(script.split('\n').map(line => line.trim())).toContain('pnpm exec tsx scripts/cua-helper/package.ts --out dist/cua-helper')
    // Upstream's macos-package.yml skips with exit 0 or a warning; a VibeDev release fails instead.
    expect(script).not.toMatch(/exit 0|::warning::|\|\| true/u)
    for (const step of [build(), upload()]) {
      expect(step.if).toBeUndefined()
      expect(step['continue-on-error']).toBeUndefined()
    }
    expect(upload().uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/u)
    expect(upload().with).toMatchObject({ path: 'dist/cua-helper/cua-helper.tgz', 'if-no-files-found': 'error', overwrite: true })
  })

  it('compiles the helper with Xcode 26.6 in that step only', () => {
    const step = build()
    expect(step.env).toEqual({ DEVELOPER_DIR: HELPER_XCODE })
    const script = run(step)
    expect(script).toContain('xcode="$(xcodebuild -version)"')
    expect(script).toContain('xcrun swift --version')
    expect(script).toContain("if ! grep -qx 'Xcode 26.6' <<<\"$xcode\" || ! grep -qx 'Build version 17F113' <<<\"$xcode\"; then")
    expect(script.indexOf('xcodebuild -version')).toBeLessThan(script.indexOf('scripts/cua-helper/package.ts'))
    expect(workflow.jobs[job]?.env?.DEVELOPER_DIR).toBeUndefined()
    const others = steps(job).filter(other => other !== step)
    expect(others.some(other => other.env?.DEVELOPER_DIR !== undefined || /DEVELOPER_DIR|xcode-select/u.test(run(other)))).toBe(false)
  })
})

describe.each([['macos', 'arm64'], ['macos-x64', 'x64']] as const)('the %s job (%s)', (job, arch) => {
  const isDownload = (step: Step): boolean => step.uses?.startsWith('actions/download-artifact@') === true
  const isStage = (step: Step): boolean => run(step).includes('scripts/cua-helper/stage.ts')
  const stage = (): Step => steps(job)[index(job, isStage, 'helper staging')]!

  it('stages the helper job\'s artifact after the configuration check and before packaging, then checks the ZIP before uploading', () => {
    const settings = index(job, step => run(step).includes("writeFileSync('apps/desktop/.env.macos'"), 'write .env.macos')
    const check = index(job, step => run(step).includes(`package:mac:${arch} --check`), 'configuration check')
    const downloaded = index(job, isDownload, 'helper download')
    const staged = index(job, isStage, 'helper staging')
    const packaged = index(job, step => new RegExp(`package:mac:${arch} --build-version`, 'u').test(run(step)), 'packaging')
    const verified = index(job, step => run(step).includes('zipinfo -1'), 'ZIP check')
    const uploaded = index(job, step => run(step).includes('gh release upload'), 'upload')
    expect(settings).toBeLessThan(check)
    expect(check).toBeLessThan(downloaded)
    expect(downloaded).toBeLessThan(staged)
    expect(staged).toBeLessThan(packaged)
    expect(packaged).toBeLessThan(verified)
    expect(verified).toBeLessThan(uploaded)
    expect(workflow.jobs[job]?.needs).toEqual(['prepare', 'macos-helper'])
  })

  it('downloads exactly the archive the helper job uploads', () => {
    const step = steps(job)[index(job, isDownload, 'helper download')]!
    expect(step.uses).toMatch(/^actions\/download-artifact@[0-9a-f]{40}$/u)
    expect(step.with).toEqual({ name: HELPER_ARTIFACT, path: 'dist/cua-helper' })
  })

  it('extracts and stages with stage.ts in one failing step, never skipping', () => {
    const step = stage()
    const script = run(step)
    expect(script).toMatch(/^set -euo pipefail$/mu)
    const lines = script.split('\n').map(line => line.trim())
    const extractLine = lines.indexOf('tar -xzf dist/cua-helper/cua-helper.tgz -C dist/cua-helper/extracted')
    const stageLine = lines.indexOf('pnpm exec tsx scripts/cua-helper/stage.ts --from dist/cua-helper/extracted')
    expect(extractLine).toBeGreaterThanOrEqual(0)
    expect(extractLine).toBeLessThan(stageLine)
    expect(script).not.toMatch(/exit 0|::warning::|\|\| true/u)
    expect(step.if).toBeUndefined()
    expect(step['continue-on-error']).toBeUndefined()
  })

  it('packages with the runner\'s own toolchain: no step selects another Xcode', () => {
    expect(workflow.jobs[job]?.env?.DEVELOPER_DIR).toBeUndefined()
    expect(steps(job).some(step => step.env?.DEVELOPER_DIR !== undefined || /DEVELOPER_DIR|xcode-select/u.test(run(step)))).toBe(false)
  })

  it('verifies both staged architectures under the VibeDev identity', () => {
    const script = run(stage())
    expect(script).toContain('for arch in arm64 x64; do')
    expect(script).toContain('VibeDev Computer Use.app')
    expect(script).toContain('studio.vibedev.computer-use')
    expect(script).toContain('test -x "$app/Contents/Helpers/dsh-app-cast-helper"')
    for (const command of ['codesign --verify --deep --strict', 'xcrun stapler validate', 'spctl --assess --type execute']) {
      expect(script).toContain(command)
    }
  })

  it('requires the signed, stapled helper of the package architecture in the shipped ZIP', () => {
    const script = run(steps(job)[index(job, step => run(step).includes('zipinfo -1'), 'ZIP check')]!)
    expect(script).toContain(`targets/mac-${arch}/artifacts/vibedev-"$PACKAGE_VERSION"-mac-${arch}*.zip`)
    expect(script).toContain(`for helper in ${arch}; do`)
    // dsh 0.3.0 ships the application cast helper inside the same bundle.
    expect(script).toContain('VibeDev Computer Use\\.app/Contents/(_CodeSignature/CodeResources|MacOS/dsh-cua-native|Helpers/dsh-app-cast-helper|CodeResources)$')
    expect(script).toContain('-lt 4')
  })
})

it('builds no macOS helper in the Windows job', () => {
  expect(steps('windows').some(step => (step.run ?? '').includes('scripts/cua-helper/'))).toBe(false)
})

describe('the windows job', () => {
  const job = 'windows'
  const at = (predicate: (step: Step) => boolean, label: string): Step => steps(job)[index(job, predicate, label)]!
  const isBuild = (step: Step): boolean => run(step).includes('scripts/vibedev/windows-cua-helper.ts write')
  const isCheck = (step: Step): boolean => run(step).includes('win-unpacked/resources/app.asar.unpacked')

  it('installs a pinned .NET 10 SDK, builds and stages the helper before packaging, then checks the package before uploading', () => {
    const settings = index(job, step => run(step).includes('apps/desktop/.env.windows -Encoding'), 'write .env.windows')
    const check = index(job, step => run(step).includes('package:win:x64 --check'), 'configuration check')
    const dotnet = index(job, step => step.uses?.startsWith('actions/setup-dotnet@') === true, 'setup-dotnet')
    const staged = index(job, isBuild, 'helper step')
    const packaged = index(job, step => /package:win:x64 --build-version/u.test(run(step)), 'packaging')
    const verified = index(job, isCheck, 'package check')
    const uploaded = index(job, step => run(step).includes('gh release upload'), 'upload')
    expect(settings).toBeLessThan(check)
    expect(check).toBeLessThan(dotnet)
    expect(dotnet).toBeLessThan(staged)
    expect(staged).toBeLessThan(packaged)
    expect(packaged).toBeLessThan(verified)
    expect(verified).toBeLessThan(uploaded)
    const setup = steps(job)[dotnet]!
    expect(setup.uses).toMatch(/^actions\/setup-dotnet@[0-9a-f]{40}$/u)
    expect(setup.with).toEqual({ 'dotnet-version': '10.0.x' })
  })

  it('restores, tests and publishes as upstream cua-helper-package-windows.yml plus CETCompat=false, then records and stages the output', () => {
    const script = run(at(isBuild, 'helper step'))
    const lines = script.split('\n').map(line => line.trim())
    const order = [
      'dotnet restore "$native/cua-windows.slnx" --locked-mode',
      'dotnet run --project "$native/tests/Protocol.Tests.csproj" --configuration Release --no-restore',
      // Upstream's arguments, and the apphost left unmarked for CET: an unpatched Windows 10 stopped the marked helper
      // at startup ("Your Windows doesn't fully support CET", desktop-v0.2.3-alpha.2.20261123.6).
      'dotnet publish "$native/entry/CuaWindows.csproj" --configuration Release --runtime win-x64 --self-contained true --no-restore --output $publish -p:CETCompat=false',
      'pnpm exec tsx scripts/vibedev/windows-cua-helper.ts write $publish --commit $commit --sdk $sdk',
      'Copy-Item -LiteralPath $publish -Destination $destination -Recurse',
      '$summary = pnpm exec tsx scripts/vibedev/windows-cua-helper.ts check $destination --commit $commit --probe',
    ].map(command => lines.indexOf(command))
    expect(order.every(position => position >= 0), JSON.stringify(order)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(script).toContain("$native = 'packages/computer-use/cua-windows/native'")
    expect(script).toContain('$destination = "$native/bin/win-x64"')
    // Every native command is followed by an exit check: pwsh does not stop on a native failure by itself.
    for (const [position, line] of lines.entries()) {
      if (/^(?:\$\w+ = )?(?:dotnet|pnpm|git) |\$\((?:dotnet|git) /u.test(line)) expect(lines[position + 1], line).toBe('if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }')
    }
  })

  it('selects the installed .NET 10 SDK through a temporary global.json, not the newest SDK on the image', () => {
    const lines = run(at(isBuild, 'helper step')).split('\n').map(line => line.trim())
    const position = (prefix: string): number => {
      const found = lines.findIndex(line => line.startsWith(prefix))
      expect(found, prefix).toBeGreaterThanOrEqual(0)
      return found
    }
    const written = position("Set-Content -LiteralPath global.json -Encoding utf8NoBOM -Value '{ \"sdk\": { \"version\": \"10.0.100\", \"rollForward\": \"latestFeature\", \"allowPrerelease\": false } }'")
    const selected = position('$sdk = "$(dotnet --version)".Trim()')
    const required = position("if (-not $sdk.StartsWith('10.0.')) {")
    const restore = position('dotnet restore ')
    const publish = position('dotnet publish ')
    const removed = position('Remove-Item -LiteralPath global.json')
    expect(position('if (Test-Path -LiteralPath global.json) {')).toBeLessThan(written)
    const order = [written, selected, required, restore, publish, removed]
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(removed).toBeLessThan(position('Copy-Item -LiteralPath $publish -Destination $destination -Recurse'))
  })

  it('checks the unpacked helper in win-unpacked, with the read-only starts, before uploading', () => {
    const script = run(at(isCheck, 'package check'))
    expect(script).toContain('$helper = "$artifacts/win-unpacked/resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64"')
    expect(script).toContain('pnpm exec tsx scripts/vibedev/windows-cua-helper.ts check $helper --commit $commit --probe --app-cast-from packages/computer-use/cua-windows/native/bin/win-x64')
    expect(script).toContain("$ErrorActionPreference = 'Stop'")
  })

  it.each(['helper step', 'package check'])('never skips the %s', (label) => {
    const step = at(label === 'helper step' ? isBuild : isCheck, label)
    expect(run(step)).not.toMatch(/exit 0|::warning::|continue|SilentlyContinue/u)
    expect(step.if).toBeUndefined()
    expect(step['continue-on-error']).toBeUndefined()
  })
})

describe.each(['windows', 'macos-helper', 'macos', 'macos-x64'])('the %s job', (job) => {
  it('removes its generated settings and credentials in the last step, whatever happened before', () => {
    const last = steps(job).at(-1)!
    expect(last.name).toMatch(/^删掉本次生成的设置文件/u)
    expect(last.if).toBe('always()')
  })

  it('never traces commands or prints the environment in the Computer Use steps', () => {
    const helperSteps = steps(job).filter(step => /Computer Use|setup-dotnet/u.test(`${step.name ?? ''} ${step.uses ?? ''}`))
    expect(helperSteps.length).toBe(job === 'macos-helper' ? 1 : 3)
    for (const step of helperSteps) {
      const script = step.run ?? ''
      expect(script, step.name).not.toMatch(LEAKS)
    }
  })
})

it('braces every shell variable that a non-ASCII character follows in the bash steps', () => {
  // macOS runners run steps with bash 3.2, which reads the bytes of a following multibyte character as part of the name:
  // `"darwin-$arch：$app"` failed with "arch\xef: unbound variable" under `set -u` (desktop-v0.2.3-alpha.2.20261123.5).
  // The Linux runners have a newer bash, but the Linux steps keep the same rule.
  for (const job of ['prepare', 'macos-helper', 'macos', 'macos-x64', 'linux']) {
    for (const step of steps(job)) {
      for (const line of (step.run ?? '').split('\n')) {
        expect(line, `${job}: ${step.name ?? step.uses ?? ''}`).not.toMatch(/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/u)
      }
    }
  }
  for (const step of verification.jobs.linux?.steps ?? []) {
    for (const line of (step.run ?? '').split('\n')) expect(line, `verify: ${step.name ?? step.uses ?? ''}`).not.toMatch(/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/u)
  }
})

it('runs Windows, Linux and the helper once the draft exists, and each macOS package once the helper exists', () => {
  // A failure in Windows must not stop macOS and the reverse: no matrix fail-fast and no job-level conditions. The macOS
  // packages need the helper, so they wait for that job alone besides `prepare`. Linux waits for nothing but the draft.
  for (const job of ['windows', 'macos-helper', 'macos', 'macos-x64', 'linux']) {
    expect(workflow.jobs[job]?.needs, job).toEqual(job === 'macos' || job === 'macos-x64' ? ['prepare', 'macos-helper'] : 'prepare')
    expect(workflow.jobs[job]?.if, job).toBeUndefined()
    expect(workflow.jobs[job]?.strategy, job).toBeUndefined()
  }
})

/** The dotenv lines a step writes through a bash heredoc ending in `marker`, or a PowerShell here-string. */
function settingsLines(script: string, marker?: string): string[] {
  const lines = script.split('\n').map(line => line.trim())
  const start = lines.findIndex(line => marker === undefined ? line === "@'" : line.endsWith(`<<'${marker}'`))
  // A here-string ends at a line starting with `'@` (the Windows job pipes it on into Set-Content).
  const end = lines.findIndex((line, position) => position > start && (marker === undefined ? line.startsWith("'@") : line === marker))
  expect(start, 'settings start').toBeGreaterThanOrEqual(0)
  expect(end, 'settings end').toBeGreaterThan(start)
  return lines.slice(start + 1, end)
}

const isLinuxCheck = (step: Step): boolean => run(step).includes('scripts/vibedev/linux-appimage.ts check')
const isLinuxLaunch = (step: Step): boolean => run(step).includes('scripts/vibedev/linux-appimage.ts launch')

describe('the linux job', () => {
  const job = 'linux'
  const at = (predicate: (step: Step) => boolean, label: string): Step => steps(job)[index(job, predicate, label)]!

  it('packages on ubuntu-24.04 and reads no secret', () => {
    expect(workflow.jobs[job]?.['runs-on']).toBe('ubuntu-24.04')
    expect(JSON.stringify(workflow.jobs[job])).not.toMatch(/secrets\./u)
  })

  it('writes the settings, checks the configuration, packages, checks the AppImage and starts it before uploading', () => {
    const system = index(job, step => run(step).includes('apt-get install'), 'system libraries')
    const install = index(job, step => run(step) === 'pnpm install --frozen-lockfile', 'pnpm install')
    const settings = index(job, step => run(step).includes("cat > apps/desktop/.env.linux <<'SETTINGS'"), 'write .env.linux')
    const check = index(job, step => run(step).includes('package:linux:x64 --check --build-version "$PACKAGE_VERSION"'), 'configuration check')
    const packaged = index(job, step => run(step) === 'pnpm --dir apps/desktop run package:linux:x64 --build-version "$PACKAGE_VERSION"', 'packaging')
    const verified = index(job, isLinuxCheck, 'AppImage check')
    const started = index(job, isLinuxLaunch, 'xvfb start')
    const uploaded = index(job, step => run(step).includes('gh release upload'), 'upload')
    const order = [system, install, settings, check, packaged, verified, started, uploaded]
    expect(order).toEqual([...order].sort((a, b) => a - b))
    for (const position of [check, packaged, verified]) {
      expect(steps(job)[position]?.env?.PACKAGE_VERSION).toBe('${{ needs.prepare.outputs.version }}')
    }
  })

  it('writes the production settings of the Windows job, without its signing switch', () => {
    const linux = settingsLines(run(at(step => run(step).includes('apps/desktop/.env.linux <<'), 'write .env.linux')), 'SETTINGS')
    expect(linux).toEqual([
      'DSH_DESKTOP_APP_ID=studio.vibedev.app',
      'DSH_DESKTOP_AUTO_UPDATE_ENV=production',
      'DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN=https://api.vibedev.studio',
      'DSH_DESKTOP_NPM_REGISTRY=https://registry.npmmirror.com',
      'DSH_DESKTOP_MESSAGES=production',
    ])
    const windows = settingsLines(run(steps('windows')[index('windows', step => run(step).includes('apps/desktop/.env.windows -Encoding'), 'write .env.windows')]!))
    expect(windows.filter(line => !line.startsWith('DSH_DESKTOP_WINDOWS_'))).toEqual(linux)
  })

  it('checks the AppImage with the shared script, then starts the extracted application under xvfb, never skipping', () => {
    const check = at(isLinuxCheck, 'AppImage check')
    const launch = at(isLinuxLaunch, 'xvfb start')
    const checkScript = run(check).replaceAll('\\\n', ' ')
    expect(checkScript).toMatch(/^set -euo pipefail$/mu)
    expect(checkScript).toContain('commit="$(git rev-parse HEAD)"')
    expect(checkScript).toMatch(new RegExp(`linux-appimage\\.ts check ${LINUX_ARTIFACTS.replaceAll('.', '\\.')}\\s+--version "\\$PACKAGE_VERSION" --commit "\\$commit" --extract "\\$RUNNER_TEMP/linux-appimage"`, 'u'))
    const launchScript = run(launch).replaceAll('\\\n', ' ')
    expect(launchScript).toMatch(/xvfb-run --auto-servernum/u)
    // The launch starts what the check extracted.
    expect(launchScript).toContain('linux-appimage.ts launch "$RUNNER_TEMP/linux-appimage/squashfs-root/AppRun"')
    for (const step of [check, launch]) {
      expect(run(step)).not.toMatch(/exit 0|::warning::|\|\| true/u)
      expect(step.if).toBeUndefined()
      expect(step['continue-on-error']).toBeUndefined()
    }
  })

  it('never traces commands or prints the environment', () => {
    for (const step of steps(job)) expect(run(step), step.name).not.toMatch(LEAKS)
  })

  it('keeps the packaging and launch logs, and removes .env.linux in its last step, whatever happened before', () => {
    const logs = at(step => step.with?.name === 'linux-package-logs-${{ github.run_id }}-${{ github.run_attempt }}', 'logs')
    expect(logs.if).toBe('always()')
    expect(String(logs.with?.path)).toContain('${{ runner.temp }}/linux-appimage-logs/')
    const last = steps(job).at(-1)!
    expect(last).toMatchObject({ name: '删掉本次生成的设置文件', if: 'always()', run: 'rm -f apps/desktop/.env.linux' })
  })
})

describe('the Linux verification workflow', () => {
  const verify = (): readonly Step[] => verification.jobs.linux?.steps ?? []

  it('only reads the repository: no tag, release, token or secret', () => {
    expect(verification.permissions).toEqual({ contents: 'read' })
    expect(verification.env).toEqual({ DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER: '${{ vars.DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER }}' })
    expect(Object.keys(verification.jobs)).toEqual(['linux'])
    expect(verification.on).toEqual({
      workflow_dispatch: null,
      pull_request: { paths: ['.github/workflows/vibedev-linux-verify.yml', 'scripts/vibedev/linux-appimage.ts'] },
    })
    const text = JSON.stringify(verification.jobs)
    expect(text).not.toMatch(/secrets\.|gh release|GH_TOKEN|github\.token|needs\.prepare/u)
  })

  it('runs the steps of the release linux job, apart from the checkout ref, the version and the hand-off', () => {
    const normalize = (step: Step): Step => JSON.parse(JSON.stringify(step)
      .replaceAll('${{ needs.prepare.outputs.version }}', '<version>')
      .replaceAll('${{ steps.meta.outputs.version }}', '<version>')) as Step
    const release = steps('linux').filter(step => !run(step).includes('gh release upload')).map(normalize).map((step) => {
      if (!step.uses?.startsWith('actions/checkout@')) return step
      const { ref, ...rest } = step.with ?? {}
      expect(ref).toBe('${{ needs.prepare.outputs.tag }}')
      return { ...step, with: rest }
    })
    const verified = verify().filter(step => step.id !== 'meta' && step.name !== '保存 AppImage（7 天）').map(normalize)
    expect(verified).toEqual(release)
  })

  it('keeps the AppImage, its feed and its completion record for a week, failing when they are missing', () => {
    const kept = verify().find(step => step.name === '保存 AppImage（7 天）')
    expect(kept?.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/u)
    expect(kept?.with).toEqual({
      name: 'vibedev-linux-x64-${{ steps.meta.outputs.version }}',
      path: [`${LINUX_ARTIFACTS}/*.AppImage`, `${LINUX_ARTIFACTS}/*-linux.yml`, `${LINUX_ARTIFACTS}/linux-x64-release.json`, ''].join('\n'),
      'if-no-files-found': 'error',
      'retention-days': 7,
    })
    const positions = ['meta', 'kept'].map(label => verify().findIndex(step => label === 'meta' ? step.id === 'meta' : step === kept))
    expect(positions[0]).toBeLessThan(verify().findIndex(step => run(step).includes('package:linux:x64 --check')))
    expect(positions[1]).toBeGreaterThan(verify().findIndex(isLinuxLaunch))
  })

  const BASH = process.platform === 'win32'
    ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')].find(path => existsSync(path))
    : ['/bin/bash', '/usr/bin/bash'].find(path => existsSync(path))
  it.runIf(BASH !== undefined).each(['0.3.0-alpha.1', '0.3.0'])('numbers a build of %s below every release of it', (product) => {
    const root = mkdtempSync(join(tmpdir(), 'vibedev-linux-verify-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    mkdirSync(join(root, 'apps', 'desktop'), { recursive: true })
    writeFileSync(join(root, 'apps', 'desktop', 'package.json'), JSON.stringify({ version: product }))
    const output = join(root, 'output').replaceAll('\\', '/')
    const summary = join(root, 'summary').replaceAll('\\', '/')
    const script = run(verify().find(step => step.id === 'meta') ?? {})
    const result = spawnSync(BASH as string, ['-c', script], {
      cwd: root, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, GITHUB_RUN_NUMBER: '17', GITHUB_RUN_ATTEMPT: '2', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    })
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
    const version = /^version=(.+)$/mu.exec(readFileSync(output, 'utf8'))?.[1]?.trim() ?? ''
    expect(version).toBe(product.includes('-') ? `${product}.0.ci.17.2` : `${product}-test.0.ci.17.2`)
    // Packaging accepts it, and it sorts below the first release a tag could name for that product.
    expect(validateDesktopBuildVersion(version, product)).toBe(version)
    expect(lt(version, product.includes('-') ? `${product}.20261212.1` : `${product}-test.20261212.1`)).toBe(true)
  })
})
