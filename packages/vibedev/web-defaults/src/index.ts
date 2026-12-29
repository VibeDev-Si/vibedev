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
import type { Context } from '@deepseek-ai/cordis'
import { registerPluginGuidance } from './plugin-guidance.ts'
import { provideWebRuntime } from './web-runtime.ts'

/** Stable Cordis plugin name. */
export const name = 'vibedev-web-runtime'

/** The bind host comes from the web server, the extra trusted hosts from the startup values. */
export const inject = ['webServer', 'webStartup']

/**
 * Provide `webRuntime` for plugins written for dsh-v0.2.1-alpha.1 and earlier.
 * @param ctx - the plugin context.
 */
export function apply(ctx: Context): void {
  provideWebRuntime(ctx)
  registerPluginGuidance(ctx)
}
