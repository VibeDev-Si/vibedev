/**
 * The `webRuntime` values dsh-v0.2.1-alpha.1 provided, computed from the bound web server and the startup values.
 * Internal to the package: the plugin entry (index.ts) exports only what the Loader loads, and the tests import
 * this module.
 */
import { networkInterfaces } from 'node:os'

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
  if (server === undefined) throw /* plain-error: The plugin injects webServer, so its absence breaks the Cordis contract and fails loading the plugin. */ new Error('vibedev-web-runtime: the injected webServer service is unavailable')
  sources.provide('webRuntime', resolveLanTrust(server.host, sources.get('webStartup')?.trustedHosts ?? []))
}
