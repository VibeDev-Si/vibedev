/**
 * VibeDev fork: the Desktop window as a recognized device of Device Hub (FORK-DELTA.md).
 *
 * The Desktop credential admits one owner Peer that no authentication provider registered with Device Hub, so the
 * window had no current device: its device list marked no row as "This device", offered no sign-out, and every sign-out
 * the window asked for was refused with `device-hub/device-required`. The Host binds that Peer as a `desktop` device
 * whose ID follows the profile, and claims the ID with a logout issuer that cannot sign the window out, so another
 * device asking to do so learns that remote sign-out is unsupported rather than that no sign-in is known.
 * @module
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PeerScope } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-device-hub'
import type { DeviceId, DeviceLoginIdentity } from '@deepseek-ai/dsh-device-hub/types'
import type {} from '@deepseek-ai/dsh-host-webserver'

declare module '@deepseek-ai/dsh-device-hub/types' {
  interface DeviceAttributeMap {
    /** This is the native window running the Host, not a remote Electron browser. */
    'vibedev/local-desktop': boolean
  }
}

/** Logout issuer that claims the Desktop window's device ID without revoking anything. */
export const DESKTOP_DEVICE_ISSUER = 'vibedev-desktop'

/**
 * Derive the Desktop window's device ID from its profile directory.
 *
 * Device Hub keeps its directory in memory and draws its own Host ID anew at every start, so the ID comes from the one
 * fact that identifies this window's profile across starts: the profile directory, resolved to its real path. Nothing is
 * stored. The ID is a UUIDv8 of a SHA-256 digest, as Device Hub derives recognized browsers, so it does not reveal the
 * path; it changes only when the profile moves.
 * @param profileDir - the Desktop profile directory.
 * @returns the device ID, the same for every start of this profile.
 */
export function desktopDeviceId(profileDir: string): DeviceId {
  let path: string
  try {
    path = realpathSync.native(profileDir)
  } catch (_unresolved) {
    // A profile directory that cannot be resolved here still names the same profile.
    path = resolve(profileDir)
  }
  const digest = createHash('sha256').update('vibedev-desktop/device\0').update(path).digest()
  digest[6] = (digest.readUInt8(6) & 0x0f) | 0x80
  digest[8] = (digest.readUInt8(8) & 0x3f) | 0x80
  const hex = digest.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as DeviceId
}

/**
 * Name the operating system the way the device list names browser platforms.
 * @param platform - Node's platform name.
 * @returns `windows`, `macos`, or Node's name for any other system.
 */
export function desktopPlatform(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  return platform
}

/**
 * Bind the Desktop window's Peer as this profile's `desktop` device while Device Hub runs, and register it again
 * whenever Device Hub reloads.
 * @param ctx - the started Host; the registration ends with it.
 * @param peer - the Peer the Desktop credential admits.
 * @param profileDir - the Desktop profile directory, which fixes the device ID.
 * @param loginAt - when the Host admitted the Desktop credential; reloads keep this sign-in time.
 * @returns the device ID.
 */
export function installDesktopDevice(ctx: Context, peer: PeerScope, profileDir: string, loginAt = Date.now()): DeviceId {
  const id = desktopDeviceId(profileDir)
  const device: DeviceLoginIdentity = {
    id, kind: 'desktop', platform: desktopPlatform(), loginAt,
    // Device Hub reports the TLS its listener observed; the Desktop Host serves plain HTTP on loopback.
    secure: ctx.get('webServer')?.protocol === 'https:',
  }
  ctx.inject(['deviceHub'], (scope) => {
    scope.deviceHub.registerLogoutProvider(DESKTOP_DEVICE_ISSUER, {
      mode: 'none',
      ownsDevice: deviceId => deviceId === id,
      revokeDevice: () => ({ state: 'failed' }),
      onLogoutFailed: (failure, cause) => { scope.logger.warn('Desktop device logout failed: %o', failure, cause) },
    })
    // A Peer that ended has nothing to show; one another provider bound keeps that binding.
    if (!peer.signal.aborted && scope.deviceHub.lookup(peer) === undefined) {
      scope.deviceHub.bind(peer, device)
      scope.deviceHub.registerAttribute('vibedev/local-desktop').set(id, true)
    }
  })
  return id
}
