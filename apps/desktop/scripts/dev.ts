/** Build and launch the unpackaged Electron shell against the current workspace. */

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../src/host-protocol.ts'
import { MESSAGES_DEPLOYMENT_ENV, parseMessagesDeployment, type MessagesDeployment } from '../src/messages-deployment.ts'
import type { DesktopRelease } from '../src/release.ts'
import { resolveDesktopMessagesDeployment } from './desktop-messages-environment.mjs'
import { developmentRuntimeDirectory, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { prepareDevelopmentProject } from './development-project.ts'
import { prepareDevelopmentApp } from './development-app.ts'
import { prepareDevelopmentElectron } from './development-electron.ts'
import { isFocusPatchSupported } from '../packaging/electron-focus-patch/patch.ts'
import { prepareDevelopmentState } from './development-state.ts'
import { nativeBuildEnvironment } from './native-package-builds.mjs'
import { preparePrimaryRuntime } from './prepare-primary-runtime.ts'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')
const BUILD_ROOT = join(APP_ROOT, '.desktop-build')
const DEVELOPMENT_ROOT = join(BUILD_ROOT, 'development')

interface PackageManifest {
  readonly version?: string
}

function packageVersion(path: string, subject: string): string {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as PackageManifest
  if (typeof manifest.version !== 'string') throw new Error(`desktop development: ${subject} has no version`)
  return manifest.version
}

function debugPort(name: string, fallback: number): number {
  const value = process.env[name]
  if (value === undefined || value === '') return fallback
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`desktop development: ${name} must be an integer from 1 through 65535`)
  }
  return port
}

async function run(command: string, args: readonly string[], cwd: string, environment = process.env): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env: environment, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`desktop development: ${args.join(' ')} exited with ${String(code ?? signal)}`))
    })
  })
}

async function runPackageScript(script: string, cwd: string): Promise<void> {
  const packageManager = process.env.npm_execpath
  if (packageManager === undefined || packageManager === '') {
    throw new Error('desktop development: invoke this launcher through pnpm run dev:desktop or start:desktop')
  }
  await run(process.execPath, [packageManager, 'run', script], cwd)
}

async function launchElectron(electron: string, arch: string, messages: MessagesDeployment | undefined): Promise<void> {
  const mainPort = debugPort('DSH_DESKTOP_MAIN_INSPECT_PORT', 9229)
  const rendererPort = debugPort('DSH_DESKTOP_RENDERER_DEBUG_PORT', 9222)
  const hostPort = debugPort('DSH_DESKTOP_HOST_INSPECT_PORT', 9230)
  // VibeDev fork: without DSH_HOME, development shares the VibeDev home the installed application defaults to
  // (src/main.ts), never DeepSeek Harness's ~/.dsh.
  const { home, userData } = prepareDevelopmentState(APP_ROOT, process.env, join(homedir(), '.vibedev-app'))
  // VibeDev fork: the main process reads the deployment main() validated, as packaging hands it over in the manifest.
  const { [MESSAGES_DEPLOYMENT_ENV]: _inherited, ...inherited } = process.env
  const environment: NodeJS.ProcessEnv = {
    ...inherited,
    ...messages === undefined ? {} : { [MESSAGES_DEPLOYMENT_ENV]: JSON.stringify(messages) },
    DSH_HOME: home,
    DSH_DESKTOP_PRIMARY_RUNTIME_DIR: process.env.DSH_DESKTOP_PRIMARY_RUNTIME_DIR ?? developmentRuntimeDirectory(),
    DSH_DESKTOP_HOST_INSPECT_PORT: String(hostPort),
    DSH_DESKTOP_OPEN_DEVTOOLS: process.env.DSH_DESKTOP_OPEN_DEVTOOLS ?? '1',
    ELECTRON_ENABLE_LOGGING: process.env.ELECTRON_ENABLE_LOGGING ?? '1',
  }
  console.log(`desktop development: DSH_HOME=${home}`)
  console.log(`desktop development: userData=${userData}`)
  console.log(`desktop development: Messages ${messages === undefined ? 'off' : `on (${String(process.env.DSH_DESKTOP_MESSAGES)})`}`)
  console.log(`desktop development: inspectors main=${String(mainPort)}, renderer=${String(rendererPort)}, host=${String(hostPort)}`)
  if (process.platform === 'darwin') {
    const executable = prepareDevelopmentApp({ electron, arch, appRoot: APP_ROOT, directory: DEVELOPMENT_ROOT, home, userData,
      mainPort, rendererPort, hostPort, openDevtools: environment.DSH_DESKTOP_OPEN_DEVTOOLS! })
    await run(executable, [], APP_ROOT, environment)
    return
  }
  const runtime = isFocusPatchSupported(process.platform, arch)
    ? prepareDevelopmentElectron({ electron, directory: DEVELOPMENT_ROOT, platform: process.platform, arch })
    : electron
  if (runtime === electron) {
    console.warn(`desktop development: no focus patch for ${process.platform}/${arch}; the development runtime keeps stock focus routing`)
  }
  await run(runtime, [
    `--inspect=127.0.0.1:${String(mainPort)}`,
    `--remote-debugging-port=${String(rendererPort)}`,
    `--user-data-dir=${userData}`,
    APP_ROOT,
  ], APP_ROOT, environment)
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'skip-build': { type: 'boolean', default: false } } })
  // VibeDev fork: DSH_DESKTOP_MESSAGES selects the Messages deployment as packaging does; a bad one stops before the build.
  const selected = resolveDesktopMessagesDeployment(process.env)
  const messages = selected === undefined ? undefined : parseMessagesDeployment(selected)
  if (!values['skip-build']) {
    await runPackageScript('build:artifacts', REPOSITORY_ROOT)
    await runPackageScript('build', APP_ROOT)
    // Without a C++ toolchain, development uses the consumers' unavailable-addon fallbacks.
    if (process.platform === 'darwin' || process.platform === 'win32') await runPackageScript('build:native', APP_ROOT).catch((error: unknown) => {
      console.warn(`desktop development: shared-texture addons not built: ${error instanceof Error ? error.message : String(error)}`)
    })
    // On Windows the capture helper is Desktop's own child, loaded from its package directory; it builds in packaging's
    // environment, the MSVC developer environment for this architecture. Without the helper, previews report it missing.
    if (process.platform === 'win32') {
      try {
        await run(process.execPath, [join(REPOSITORY_ROOT, 'packages/computer-use/app-cast/native/build.mjs'), '--arch', process.arch],
          REPOSITORY_ROOT, nativeBuildEnvironment(process.arch))
      } catch (error) {
        console.warn(`desktop development: application capture helper not built: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  for (const path of [
    join(APP_ROOT, 'lib', 'main.js'),
    join(REPOSITORY_ROOT, 'apps', 'desktop-host', 'lib', 'index.js'),
  ]) {
    if (!existsSync(path)) throw new Error(`desktop development: missing built artifact ${path}`)
  }
  const version = packageVersion(join(APP_ROOT, 'package.json'), 'desktop package')
  const pnpmVersion = packageVersion(join(APP_ROOT, 'node_modules', 'pnpm', 'package.json'), 'pnpm package')
  const electron: unknown = createRequire(import.meta.url)('electron')
  if (typeof electron !== 'string') throw new Error('desktop development: electron executable is unavailable')
  // Under Rosetta, x64 Node can launch an arm64 Electron.
  const [nodeVersion, arch, extra] = execFileSync(electron, ['-p', 'process.versions.node + " " + process.arch'],
    { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).trim().split(' ')
  if (!nodeVersion || !arch || extra !== undefined) {
    throw new Error(`desktop development: cannot determine the Node version and architecture of ${electron}`)
  }
  const release: DesktopRelease = {
    schemaVersion: 1,
    version,
    hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
    nodeVersion,
    pnpmVersion,
  }
  prepareDevelopmentProject({
    projectDir: join(DEVELOPMENT_ROOT, 'project'),
    cliDir: join(REPOSITORY_ROOT, 'apps', 'cli'),
    hostDir: join(REPOSITORY_ROOT, 'apps', 'desktop-host'),
    dependencyDir: join(REPOSITORY_ROOT, 'node_modules', '.pnpm', 'node_modules'),
    release,
    target: resolveDesktopBuildTarget(),
  })
  await preparePrimaryRuntime()
  await launchElectron(electron, arch, messages)
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
