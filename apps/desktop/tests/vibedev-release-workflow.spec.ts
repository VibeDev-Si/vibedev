/**
 * VibeDev fork: `.github/workflows/vibedev-release.yml` builds, signs, notarizes and stages the macOS Computer Use helper
 * before each macOS job packages, and checks the shipped ZIP for it. Without that step the Mac installer has no helper and
 * Computer Use reports "helper application is missing" (desktop-v0.2.3-alpha.2.20261123.1 and earlier).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

interface Step { readonly name?: string; readonly run?: string; readonly if?: string; readonly 'continue-on-error'?: unknown }
interface Job { readonly 'runs-on'?: string; readonly steps?: readonly Step[] }

const workflow = parse(readFileSync(new URL('../../../.github/workflows/vibedev-release.yml', import.meta.url), 'utf8')) as {
  readonly jobs: Readonly<Record<string, Job>>
}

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

describe.each([['macos', 'arm64'], ['macos-x64', 'x64']] as const)('the %s job (%s)', (job, arch) => {
  const run = (step: Step): string => step.run ?? ''
  const helper = (): Step => steps(job)[index(job, step => run(step).includes('scripts/cua-helper/package.ts'), 'helper step')]!

  it('stages the notarized helper after writing .env.macos and before packaging, then checks the ZIP before uploading', () => {
    const settings = index(job, step => run(step).includes("writeFileSync('apps/desktop/.env.macos'"), 'write .env.macos')
    const check = index(job, step => run(step).includes(`package:mac:${arch} --check`), 'configuration check')
    const staged = index(job, step => run(step).includes('scripts/cua-helper/package.ts'), 'helper step')
    const packaged = index(job, step => new RegExp(`package:mac:${arch} --build-version`, 'u').test(run(step)), 'packaging')
    const verified = index(job, step => run(step).includes('zipinfo -1'), 'ZIP check')
    const uploaded = index(job, step => run(step).includes('gh release upload'), 'upload')
    expect(settings).toBeLessThan(staged)
    expect(check).toBeLessThan(staged)
    expect(staged).toBeLessThan(packaged)
    expect(packaged).toBeLessThan(verified)
    expect(verified).toBeLessThan(uploaded)
  })

  it('builds with package.ts and stages with stage.ts in one failing step, never skipping', () => {
    const step = helper()
    const script = run(step)
    expect(script).toMatch(/^set -euo pipefail$/mu)
    const lines = script.split('\n').map(line => line.trim())
    const packageLine = lines.indexOf('pnpm exec tsx scripts/cua-helper/package.ts --out dist/cua-helper')
    const extractLine = lines.indexOf('tar -xzf dist/cua-helper/cua-helper.tgz -C dist/cua-helper/extracted')
    const stageLine = lines.indexOf('pnpm exec tsx scripts/cua-helper/stage.ts --from dist/cua-helper/extracted')
    expect([packageLine, extractLine, stageLine].every(line => line >= 0)).toBe(true)
    expect(packageLine).toBeLessThan(extractLine)
    expect(extractLine).toBeLessThan(stageLine)
    // Upstream's macos-package.yml skips with exit 0 or a warning; a VibeDev release fails instead.
    expect(script).not.toMatch(/exit 0|::warning::|\|\| true/u)
    expect(step.if).toBeUndefined()
    expect(step['continue-on-error']).toBeUndefined()
  })

  it('verifies both staged architectures under the VibeDev identity', () => {
    const script = run(helper())
    expect(script).toContain('for arch in arm64 x64; do')
    expect(script).toContain('VibeDev Computer Use.app')
    expect(script).toContain('studio.vibedev.computer-use')
    for (const command of ['codesign --verify --deep --strict', 'xcrun stapler validate', 'spctl --assess --type execute']) {
      expect(script).toContain(command)
    }
  })

  it('requires the signed, stapled helper of both architectures in the shipped ZIP', () => {
    const script = run(steps(job)[index(job, step => run(step).includes('zipinfo -1'), 'ZIP check')]!)
    expect(script).toContain(`targets/mac-${arch}/artifacts/vibedev-"$PACKAGE_VERSION"-mac-${arch}*.zip`)
    expect(script).toContain('for helper in arm64 x64; do')
    expect(script).toContain('VibeDev Computer Use\\.app/Contents/(_CodeSignature/CodeResources|MacOS/dsh-cua-native|CodeResources)$')
    expect(script).toContain('-lt 3')
  })
})

it('builds no macOS helper in the Windows job', () => {
  expect(steps('windows').some(step => (step.run ?? '').includes('scripts/cua-helper/'))).toBe(false)
})
