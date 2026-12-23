/** Validate the assembled application, including native Office conversion outside ASAR. */
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { desktopArtifactOutput, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths, unpackedDesktopPaths } from './desktop-build-paths.mjs'
import { readDesktopRuntime, verifyDesktopRuntime } from '../src/runtime-tree.ts'
import { verifyWindowsCode } from './windows-runtime-signature.mjs'
import { smokePreparedRuntime } from './smoke-prepared-runtime.ts'
import { resolveDesktopPackageTarget } from './package-target.ts'
import { verifyAsarDependencies } from './verify-asar-dependencies.ts'

const paths = resolveDesktopTargetBuildPaths()
// --skip-signature (VibeDev fork): a release packaged with DSH_DESKTOP_WINDOWS_SIGNING=off has no Authenticode signature to check.
const { values } = parseArgs({ options: {
  unsigned: { type: 'boolean', default: false },
  'skip-signature': { type: 'boolean', default: false },
  'skip-notarization': { type: 'boolean', default: false },
}, allowPositionals: false })
const target = resolveDesktopBuildTarget()
const windows = target.startsWith('win-')
const artifacts = desktopArtifactOutput(paths, { unsigned: values.unsigned, skipNotarization: values['skip-notarization'] }).directory
const { executable, resources } = unpackedDesktopPaths(artifacts, target)
const descriptor = await verifyDesktopRuntime(paths.dsh, readDesktopRuntime(paths.dsh).release.version,
  resolveDesktopPackageTarget(target))
if (windows && !values.unsigned && !values['skip-signature']) await verifyWindowsCode(dirname(executable))
await verifyAsarDependencies(join(resources, 'app.asar'))
await smokePreparedRuntime(join(resources, 'app.asar', 'dsh'), executable, join(resources, 'runtime'), descriptor)
