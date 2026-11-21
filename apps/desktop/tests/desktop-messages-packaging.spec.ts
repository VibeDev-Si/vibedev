/** VibeDev: packaging takes the Messages deployment only from the release file and writes it into the manifest. */
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadDesktopPackageEnvironment, validateDesktopPackageEnvironment } from '../scripts/desktop-package-environment.mjs'
import { resolveDesktopMessagesDeployment } from '../scripts/desktop-messages-environment.mjs'

const MAC_LOCAL = { DSH_DESKTOP_APP_ID: 'com.example.desktop', DSH_DESKTOP_UNSIGNED: '1', DSH_DESKTOP_TARGET_PLATFORM: 'darwin', DSH_DESKTOP_TARGET_ARCH: 'arm64' }

describe('Messages packaging setting', () => {
  it('is file-owned: the release file selects it and an ambient value is ignored', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'desktop-messages-env-'))
    try {
      await writeFile(join(directory, '.env.windows'), 'DSH_DESKTOP_APP_ID=com.example.desktop\nDSH_DESKTOP_MESSAGES=test\n')
      expect(loadDesktopPackageEnvironment('win32', { DSH_DESKTOP_MESSAGES: 'stale' }, directory).DSH_DESKTOP_MESSAGES).toBe('test')
      await writeFile(join(directory, '.env.windows'), 'DSH_DESKTOP_APP_ID=com.example.desktop\n')
      expect(loadDesktopPackageEnvironment('win32', { DSH_DESKTOP_MESSAGES: 'test' }, directory)).not.toHaveProperty('DSH_DESKTOP_MESSAGES')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('stops packaging configuration on a deployment that does not exist', () => {
    expect(() => { validateDesktopPackageEnvironment({ ...MAC_LOCAL, DSH_DESKTOP_MESSAGES: 'missing' }, { platform: 'darwin', arch: 'arm64' }, { unsigned: true }) })
      .toThrow(/names no file config\/messages\/missing.json/u)
    expect(() => { validateDesktopPackageEnvironment({ ...MAC_LOCAL, DSH_DESKTOP_MESSAGES: 'test' }, { platform: 'darwin', arch: 'arm64' }, { unsigned: true }) })
      .not.toThrow()
  })

  it('writes the selected deployment into the manifest and asks for the camera only with Messages', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const off = createElectronBuilderConfig(MAC_LOCAL, 'darwin', 'arm64')
    expect(off.extraMetadata).not.toHaveProperty('dshMessagesDeployment')
    expect(off.mac.extendInfo).not.toHaveProperty('NSCameraUsageDescription')
    const on = createElectronBuilderConfig({ ...MAC_LOCAL, DSH_DESKTOP_MESSAGES: 'test' }, 'darwin', 'arm64')
    expect(on.extraMetadata.dshMessagesDeployment).toEqual(resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: 'test' }))
    expect(on.mac.extendInfo.NSCameraUsageDescription).toContain('camera')
    expect(on.mac.extendInfo.NSMicrophoneUsageDescription).toContain('calls in Messages')
    // Release builds select production (vibedev-release.yml); it takes the same path as any deployment.
    const production = createElectronBuilderConfig({ ...MAC_LOCAL, DSH_DESKTOP_MESSAGES: 'production' }, 'darwin', 'arm64')
    expect(production.extraMetadata.dshMessagesDeployment).toEqual(resolveDesktopMessagesDeployment({ DSH_DESKTOP_MESSAGES: 'production' }))
    expect(production.mac.entitlements).toBe(on.mac.entitlements)
  })

  it('signs a macOS build with Messages with the camera entitlement and one without it as before', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const camera = '    <key>com.apple.security.device.camera</key>\n    <true/>\n'
    const off = createElectronBuilderConfig(MAC_LOCAL, 'darwin', 'arm64')
    const on = createElectronBuilderConfig({ ...MAC_LOCAL, DSH_DESKTOP_MESSAGES: 'test' }, 'darwin', 'arm64')
    expect(on.mac.entitlementsInherit).toBe(on.mac.entitlements)
    expect(off.mac.entitlementsInherit).toBe(off.mac.entitlements)
    const base = readFileSync(off.mac.entitlements, 'utf8')
    const withCamera = readFileSync(on.mac.entitlements, 'utf8')
    expect(base).not.toContain('com.apple.security.device.camera')
    expect(withCamera).toContain(camera)
    // The Messages file is the ordinary one plus the camera, so the two cannot drift apart.
    expect(withCamera.replace(camera, '')).toBe(base)
  })
})
