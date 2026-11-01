/**
 * VibeDev defaults over dsh-web-app. The patched rows live in
 * cordis.patch.yml; this module is also the one plugin the bundle inserts
 * itself (row `vibedev-web-runtime`).
 *
 * dsh-v0.2.1-alpha.2 replaced the `webRuntime` service with `webStartup`.
 * Plugins written for earlier releases inject `webRuntime` for the trusted
 * hosts and never load without it (the media viewer, Better Sidebar, the
 * VibeDev Ecosystem before 0.1.10). VibeDev keeps them working: this
 * plugin provides `webRuntime` exactly as dsh-v0.2.1-alpha.1 did, from the
 * bind host and the `--trusted-host` values the new service carries.
 *
 * @module @vibedev/dsh-web-defaults
 */
import { networkInterfaces } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'

/** Stable Cordis plugin name. */
export const name = 'vibedev-web-runtime'

/** The bind host comes from the web server, the extra trusted hosts from the startup values. */
export const inject = ['webServer', 'webStartup']

/** What dsh-v0.2.1-alpha.1 provided as `webRuntime`. */
export interface WebRuntimeValues {
  /** Non-internal IPv4 addresses, when the server listens on every interface. */
  lanAddresses: string[]
  /** The LAN addresses, then each `--trusted-host` authority. */
  trustedHosts: string[]
}

const ALL_INTERFACES_HOST = '0.0.0.0'

/** One machine interface as `os.networkInterfaces()` reports it; only these fields decide LAN trust. */
export interface LanInterface {
  readonly address: string
  readonly family: string
  readonly internal: boolean
}

/**
 * The trust values for a bind host, as dsh-v0.2.1-alpha.1 computed them.
 * @param bindHost - the address the web server listens on.
 * @param extra - explicit `--trusted-host` authorities.
 * @param interfaces - the machine's interfaces (injectable for tests).
 * @returns The `webRuntime` values.
 */
export function resolveLanTrust(
  bindHost: string, extra: readonly string[],
  interfaces: Readonly<Record<string, readonly LanInterface[] | undefined>> = networkInterfaces(),
): WebRuntimeValues {
  const lanAddresses = bindHost === ALL_INTERFACES_HOST
    ? Object.values(interfaces).flatMap(list => list ?? [])
      .filter(iface => iface.family === 'IPv4' && !iface.internal)
      .map(iface => iface.address)
    : []
  return { lanAddresses, trustedHosts: [...lanAddresses, ...extra] }
}

/** The plugin context as `webRuntime` reads it: the bound web server and the `dsh --profile web` startup values. */
export interface WebRuntimeSources {
  get(name: 'webServer'): { readonly host: string } | undefined
  get(name: 'webStartup'): { readonly trustedHosts?: readonly string[] } | undefined
  provide(name: 'webRuntime', value: WebRuntimeValues): void
}

/**
 * Provide `webRuntime` from the bound web server and the `--trusted-host` values.
 * @param sources - the plugin context, read through the services `inject` names.
 */
export function provideWebRuntime(sources: WebRuntimeSources): void {
  const server = sources.get('webServer')
  if (server === undefined) throw new Error('vibedev-web-runtime: the injected webServer service is unavailable')
  sources.provide('webRuntime', resolveLanTrust(server.host, sources.get('webStartup')?.trustedHosts ?? []))
}

/**
 * Provide `webRuntime` for plugins written for dsh-v0.2.1-alpha.1 and earlier.
 * @param ctx - the plugin context.
 */
export function apply(ctx: Context): void {
  provideWebRuntime(ctx)
}
