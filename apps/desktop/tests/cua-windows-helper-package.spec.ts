/**
 * VibeDev fork: the release workflow publishes the self-contained Windows Computer Use helper into
 * `packages/computer-use/cua-windows/native/bin/win-x64`, where the installed provider looks for it, and Desktop packing
 * must carry that whole directory although `native/.gitignore` ignores every `bin/`.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execa } from 'execa'
import { expect, it, onTestFinished } from 'vitest'
import { nativeExecutablePath } from '../../../packages/computer-use/cua-windows/src/native-build.ts'
import { pnpmCommand } from '../../../scripts/release/process.ts'

const repository = resolve(import.meta.dirname, '../../..')
const provider = join(repository, 'packages/computer-use/cua-windows')
const helper = ['dsh-cua-windows.exe', 'dsh-cua-windows.dll', 'dsh-cua-windows.deps.json', 'dsh-cua-windows.runtimeconfig.json',
  'cua-helper.json', 'zh-Hans/PresentationFramework.resources.dll']

it('resolves the installed helper inside the unpacked copy of native/bin/win-x64', () => {
  const packageRoot = join('C:', 'VibeDev', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-windows')
  expect(nativeExecutablePath(packageRoot, 'x64')).toBe(join('C:', 'VibeDev', 'resources', 'app.asar.unpacked', 'dsh',
    'node_modules', '@deepseek-ai', 'dsh-cua-windows', 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe'))
})

it('packs the complete staged helper directory with the provider', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cua-windows-pack-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const manifest = JSON.parse(await readFile(join(provider, 'package.json'), 'utf8')) as { name: string; os: string[]; files: string[] }
  expect(manifest.files).toContain('native/bin')
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: manifest.name, version: '1.0.0', os: manifest.os, files: manifest.files }))
  await mkdir(join(root, 'native/bin/win-x64/zh-Hans'), { recursive: true })
  for (const file of ['.gitignore', '.npmignore']) await writeFile(join(root, 'native', file), await readFile(join(provider, 'native', file)))
  for (const file of helper) await writeFile(join(root, 'native/bin/win-x64', file), 'helper fixture')
  const userconfig = join(root, 'npmrc')
  await writeFile(userconfig, '')
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/KEY|SECRET|TOKEN|PASSWORD/iu.test(key) && !/^(npm|pnpm|corepack)_/iu.test(key) && key !== 'NODE_OPTIONS'))
  const [pnpm, ...prefix] = pnpmCommand()
  const packed = await execa(pnpm, [...prefix, `--config.userconfig=${userconfig}`, 'pack', '--out', 'package.tgz'],
    { cwd: root, env: environment, extendEnv: false, reject: false, timeout: 60_000 })
  expect(packed.exitCode, `${packed.stdout}\n${packed.stderr}`).toBe(0)
  const listing = (await execa('tar', ['-tzf', join(root, 'package.tgz')])).stdout.split(/\r?\n/u)
  for (const file of helper) expect(listing).toContain(`package/native/bin/win-x64/${file}`)
})
