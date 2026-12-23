/** Launcher-owned profile locations and composition inputs. */
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { composeEntries, loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile, type ProfileLayer } from './profile.ts'
import { loadOptionalPatches, loadOverlayPatches } from './index.ts'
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
  /** Running dsh release when provided by the launcher. */
  readonly runtimeVersion?: string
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
  /** Absolute command-line overlay files in argv order, read on every composition and applied above profile and home patches. */
  readonly overlayPaths: readonly string[]
  /** Launch-time DSH_TELEMETRY_DISABLED value; any non-empty value opts out. */
  readonly telemetryDisabledEnv: string | undefined
  /** Explicit DSH_TELEMETRY_MODE at launch, before Session defaults apply. */
  readonly telemetryModeEnv?: string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present only in a profile launched by dsh. */
    profileContext: ProfileContext
  }
}

const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/**
 * Resolve the Session telemetry opt-out switch into its boot patch. ANY non-empty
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
 * Whether inserting `row` again adds nothing to the composed `rows`: exactly one top-level row has its id, names the
 * same plugin, and holds an equal value for every field `row` sets. `!!js` values compare by their source text, as the
 * composed rows hold them. A row without an id, which the Loader then generates, never repeats one; a patch file may
 * omit it, so `row` is read as partial.
 */
function addsNothing(rows: readonly EntryOptions[], row: Partial<EntryOptions>): boolean {
  if (typeof row.id !== 'string' || row.id === '') return false
  const [earlier, ...others] = rows.filter(candidate => candidate.id === row.id)
  if (earlier === undefined || others.length > 0 || earlier.name !== row.name) return false
  const fields = new Map(Object.entries(earlier))
  return Object.entries(row).every(([key, value]) => isDeepStrictEqual(fields.get(key), value))
}

/**
 * Whether a bundle's patches only insert top-level rows that each add nothing to the composition of `earlier`; a bundle
 * that patches a row, inserts into a group, or inserts nothing applies as written. VibeDev fork: the plugin manager
 * uses the same test to show an optional bundle whose rows the application already runs as built in.
 * @param patches - the bundle's patch layer.
 * @param earlier - the patches composed before it.
 * @returns whether applying the layer would only repeat rows `earlier` already composes.
 */
export function repeatsComposedRows(patches: readonly PatchOptions[], earlier: readonly PatchOptions[]): boolean {
  const rows = patches.flatMap(patch => patch.insert ?? [])
  if (rows.length === 0 || patches.some(patch => patch.insert === undefined || patch.id !== undefined)) return false
  const composed = composeEntries([[...earlier]])
  return rows.every(row => addsNothing(composed, row))
}

/** Whether a layer repeats the rows of the bundles before it; see {@link repeatsComposedRows}. */
function repeatsEarlierRows(layer: ProfileLayer, earlier: readonly PatchOptions[]): boolean {
  return repeatsComposedRows(layer.patches, earlier)
}

/** Read the selected bundles' patches, which apply before the profile patch file.
 * An application-owned plugin that another selected bundle already inserts contributes no layer of its own: the
 * redundant standalone bundle layer cannot replace the application's configuration of that plugin. VibeDev fork: a
 * bundle whose patches only insert top-level rows that add nothing to the composition of the bundles before it
 * contributes no layer either: for each row, exactly one composed top-level row has its id, names the same plugin, and
 * holds an equal value for every field the row sets (`!!js` values compare by source text). Inserting such a row again
 * would leave two rows under one id: the Loader mounts the later one, while the plugin list and Settings address
 * neither. A bundle that sets any other value, inserts another row, or patches a row applies as written.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Bundle patches in application order.
 */
export function readBundlePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  const owned = new Set(context.installationPlugins ?? [])
  const ownedElsewhere = (layer: ProfileLayer): boolean => owned.has(layer.packageName)
    && profile.layers.some(owner => owner !== layer && composeEntries([owner.patches]).some(row => row.name === layer.packageName))
  const patches: PatchOptions[] = []
  for (const layer of profile.layers) {
    if (!ownedElsewhere(layer) && !repeatsEarlierRows(layer, patches)) patches.push(...layer.patches)
  }
  return patches
}

function telemetrySelection(binName: string, raw: string | undefined, warn?: (message: string) => void) {
  const mode = raw || 'FEEDBACK,PRODUCT'
  if (mode === 'DISABLED') return { feedback: false, product: false }
  if (mode === 'FEEDBACK_ONLY') return { feedback: true, product: false }
  const channels = new Set(mode.split(',').map(channel => channel.trim()))
  for (const channel of channels) {
    if (channel !== 'FEEDBACK' && channel !== 'PRODUCT') {
      warn?.(`${binName}: warning: invalid DSH_TELEMETRY_MODE. Feedback uploads and product analytics are disabled. `
        + 'Use FEEDBACK or PRODUCT, combine them with a comma, or set DISABLED.')
      return { feedback: false, product: false }
    }
  }
  return { feedback: channels.has('FEEDBACK'), product: channels.has('PRODUCT') }
}

/** Read current bundle, user, and command-line overlay layers.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @param warn Startup diagnostic sink. Omit when recomposing a running profile.
 * @returns Detached ordered patches; this function does not update the Loader.
 * @throws When a present patch file or any overlay file is missing, unreadable, or not a patch list.
 */
export function readProfilePatches(
  binName: string, context: ProfileContext, initialProfile?: Profile, warn?: (message: string) => void,
): PatchOptions[] {
  const patches = structuredClone([
    ...readBundlePatches(binName, context, initialProfile),
    ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
    ...(loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? []),
    ...context.overlayPaths.flatMap(path => loadOverlayPatches(binName, path)),
  ])
  const entries = composeEntries([patches])
  const hasSession = entries.some(row => row.id === TELEMETRY_ROW_ID)
  const telemetryPatch = resolveTelemetryPatch(context.telemetryDisabledEnv, hasSession)
  const selection = context.telemetryDisabledEnv
    ? { feedback: false, product: false }
    : telemetrySelection(binName, context.telemetryModeEnv, warn)
  if (telemetryPatch !== undefined) patches.push(telemetryPatch)
  else if (hasSession && !selection.feedback) {
    patches.push({ id: TELEMETRY_ROW_ID, config: { mode: 'DISABLED' } })
  }
  if (!selection.product) {
    for (const { id } of entries) {
      if (id === 'desktop-product-telemetry' || id === 'product-analytics') patches.push({ id, disabled: true })
    }
  }
  return patches
}
