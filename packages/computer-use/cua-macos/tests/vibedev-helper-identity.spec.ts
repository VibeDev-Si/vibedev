/**
 * VibeDev fork: the helper application carries VibeDev's name and bundle identifier, which macOS shows under Accessibility
 * and Screen Recording. Every place that names the bundle must agree, or the provider cannot find the staged helper.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { resolveNativeExecutable } from '../src/native-build.ts'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

function plistString(plist: string, key: string): string | undefined {
  return new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, 'u').exec(plist)?.[1]
}

const RELEASE_NAME = 'VibeDev Computer Use'
const BUNDLE_ID = 'studio.vibedev.computer-use'

it('declares the VibeDev name and bundle identifier in Info.plist', () => {
  const plist = read('../native/Info.plist')
  expect(plistString(plist, 'CFBundleIdentifier')).toBe(BUNDLE_ID)
  expect(plistString(plist, 'CFBundleName')).toBe(RELEASE_NAME)
  expect(plistString(plist, 'CFBundleDisplayName')).toBe(RELEASE_NAME)
  expect(plistString(plist, 'CFBundleExecutable')).toBe('dsh-cua-native')
})

it('names the release and development bundles after the declared name', () => {
  const builder = read('../native/build_app.py')
  expect(builder).toContain(`RELEASE_APPLICATION = "${RELEASE_NAME}.app"`)
  expect(builder).toContain(`DEV_DISPLAY_NAME = "${RELEASE_NAME} Dev"`)
  // The development bundle identifier is the release one plus this suffix: studio.vibedev.computer-use.dev.
  expect(builder).toContain('DEV_BUNDLE_SUFFIX = ".dev"')
  expect(read('../../../../scripts/cua-helper/payload.ts')).toContain(`export const CUA_APPLICATION = '${RELEASE_NAME}.app'`)
})

it.each([['release', `${RELEASE_NAME}.app`], ['dev', `${RELEASE_NAME} Dev.app`]] as const)(
  'resolves the %s helper inside the bundle build_app.py publishes',
  async (variant, application) => {
    const root = await mkdtemp(join(tmpdir(), 'cua-identity-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const bundle = 'a'.repeat(64)
    const packageRoot = join(root, 'packages/computer-use/cua-macos')
    const directory = join(packageRoot, 'native/.build/prepared/arm64')
    await writeFile(join(root, 'package.json'), '{"name":"@deepseek-ai/dsh-root"}')
    const executable = join(directory, bundle, application, 'Contents', 'MacOS', 'dsh-cua-native')
    await mkdir(join(executable, '..'), { recursive: true })
    await writeFile(executable, 'helper', { mode: 0o755 })
    await writeFile(join(directory, 'selection.json'), JSON.stringify({ variant, generation: bundle }))
    expect(await resolveNativeExecutable({ packageRoot, architecture: 'arm64', logger: { warn() {} } })).toBe(executable)
  },
)

it('copies a nested helper into a VibeDev directory of its own, not DeepSeek Harness\'s', () => {
  const swift = read('../native/Sources/CuaNative/StandaloneApplication.swift')
  expect(swift).toContain('static let storageDirectory = "VibeDev/Computer Use"')
  expect(swift).toContain('support.appendingPathComponent(storageDirectory)')
  expect(swift).not.toContain('DeepSeek Harness/Computer Use')
  expect(read('../native/tests/nested_application_e2e.py')).toContain("'Library/Application Support/VibeDev/Computer Use'")
})

it('leaves no upstream helper identity in the sources that build or find the helper', () => {
  for (const path of ['../native/Info.plist', '../native/build_app.py', '../src/native-build.ts', '../../../../scripts/cua-helper/payload.ts']) {
    const text = read(path)
    expect(text, path).not.toContain('com.deepseek.harness.computer-use')
    expect(text, path).not.toContain('DSH Computer Use')
  }
})
