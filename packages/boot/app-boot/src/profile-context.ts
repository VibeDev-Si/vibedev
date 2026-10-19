/** Launcher-owned profile locations and composition inputs. */
import { join } from 'node:path'
import { composeEntries, loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile, type ProfileLayer } from './profile.ts'
import { loadOptionalPatches } from './index.ts'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'

/** Application-owned package manager executable; environment applies only to package operations. */
export interface ProfilePnpmInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** Current profile facts; scheduling and mutation belong to their callers. */
export interface ProfileContext {
  readonly name: string
  /** Packaged applications supply their bundled runtime instead of a PATH executable. */
  readonly packageManager?: ProfilePnpmInvocation
  readonly dir: string
  readonly patchPath: string
  readonly installAnchor: string
  readonly cwd: string
  readonly home: string
  /** Bundle packages used to start this process, before any persisted edits. */
  readonly startedBundles: readonly string[]
  /** Launcher-owned plugins already configured by an application bundle; their standalone patches are redundant. */
  readonly installationPlugins?: readonly string[]
  /** Parsed command-line overlays, applied above profile and home patches. */
  readonly overlays: readonly PatchOptions[]
  /** Launch-time DSH_TELEMETRY_DISABLED value; any non-empty value opts out. */
  readonly telemetryDisabledEnv: string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present only in a profile launched by dsh. */
    profileContext: ProfileContext
  }
}

const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/**
 * Resolve the telemetry opt-out switch into its boot patch. ANY non-empty
 * value (including `'0'`/`'false'`) disables: a privacy switch prefers
 * off-by-mistake over on-by-mistake. A composition without the telemetry row
 * exports nothing, so the switch is then trivially satisfied and no patch is
 * generated — custom profiles need not mount telemetry to run with the
 * switch set.
 * @param disabledEnv - the raw `DSH_TELEMETRY_DISABLED` value (`undefined` when unset).
 * @param hasRow - whether the composition carries the telemetry row.
 * @returns the disable patch, or `undefined` when no hard-disable patch is required.
 */
export function resolveTelemetryPatch(disabledEnv: string | undefined, hasRow: boolean): PatchOptions | undefined {
  if ((disabledEnv ?? '') === '' || !hasRow) return undefined
  return { id: TELEMETRY_ROW_ID, disabled: true }
}

/**
 * Identity of an inserted row: its id and the plugin it names. A patch file may omit the id, which the Loader then
 * generates, so such a row has no identity to repeat.
 */
function insertedRowKey({ id, name }: Partial<EntryOptions>): string | undefined {
  return typeof id === 'string' && id !== '' ? JSON.stringify([id, name]) : undefined
}

/** The rows a layer inserts at the top level, and whether inserting them is all the layer does. */
function topLevelInsertions(layer: ProfileLayer): { readonly rows: readonly EntryOptions[]; readonly only: boolean } {
  const rows: EntryOptions[] = []
  let only = true
  for (const patch of layer.patches) {
    if (patch.insert === undefined || patch.id !== undefined) only = false
    else rows.push(...patch.insert)
  }
  return { rows, only }
}

/** Read the selected bundles' patches, which apply before the profile patch file.
 * An application-owned plugin that another selected bundle already inserts contributes no layer of its own: the
 * redundant standalone bundle layer cannot replace the application's configuration of that plugin. VibeDev fork: a
 * bundle whose patches only insert top-level rows, each with an id and plugin that an earlier contributing bundle
 * already inserts, contributes no layer either. Inserting the same row twice would leave two rows under one id: the
 * Loader mounts the later one, while the plugin list and Settings address none of them.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Bundle patches in application order.
 */
export function readBundlePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  const owned = new Set(context.installationPlugins ?? [])
  const inserted = new Set<string>()
  const ownedElsewhere = (layer: ProfileLayer): boolean => owned.has(layer.packageName)
    && profile.layers.some(owner => owner !== layer && composeEntries([owner.patches]).some(row => row.name === layer.packageName))
  return profile.layers.filter((layer) => {
    if (ownedElsewhere(layer)) return false
    const { rows, only } = topLevelInsertions(layer)
    const keys = rows.map(insertedRowKey)
    if (only && keys.length > 0 && keys.every(key => key !== undefined && inserted.has(key))) return false
    for (const key of keys) if (key !== undefined) inserted.add(key)
    return true
  }).flatMap(layer => layer.patches)
}

/** Read current bundle and user layers with the launch-time overlays.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Detached ordered patches; this function does not update the Loader.
 */
export function readProfilePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const patches = structuredClone([
    ...readBundlePatches(binName, context, initialProfile),
    ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
    ...(loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? []),
    ...context.overlays,
  ])
  const telemetryPatch = resolveTelemetryPatch(context.telemetryDisabledEnv,
    composeEntries([patches]).some(row => row.id === TELEMETRY_ROW_ID))
  if (telemetryPatch !== undefined) patches.push(telemetryPatch)
  return patches
}
