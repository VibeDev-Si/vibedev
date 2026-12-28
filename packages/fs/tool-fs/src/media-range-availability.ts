/** Explain an unavailable range provider using the calling Host's optional plugin services. @module */

import type { Context } from '@deepseek-ai/cordis'
import { MediaInputError } from './media-error.ts'

interface Inventory {
  listBundles(): Promise<readonly {
    name: string
    installed: boolean
    enabled: boolean
    version?: string
    availability: 'installation' | 'profile' | 'missing'
    error?: { code: string }
  }[]>
}

interface Catalog {
  listIndexes(): readonly { url: string; error?: string }[]
  entry(url: string, name: string): Promise<{
    defaultVersion?: string
    versions: readonly { version: string; compatibility: { compatible: boolean } }[]
  } | undefined>
}

const FILM = 'dsh-film'

/** The stable Film 0.11 series introduces `mediaRangePreview` version 1. */
function offersPreview(version: string | undefined): boolean {
  const stable = version?.match(/^(\d+)\.(\d+)\.\d+(?:\+[\w.+-]+)?$/u)
  return Boolean(stable && (Number(stable[1]) > 0 || Number(stable[2]) >= 11))
}

function unavailable(message: string): MediaInputError {
  return new MediaInputError(message, 'MEDIA_RANGE_UNAVAILABLE')
}

/**
 * Offer installation only when the bundle inventory and an available, compatible Film release agree.
 * No media, workspace paths, or account information is passed to either service.
 * @param ctx - the caller's service scope.
 * @param signal - cancellation while consulting the existing read-only catalog.
 * @returns a tool error with the action appropriate to this installation.
 */
export async function unavailableMediaRangeError(ctx: Context, signal?: AbortSignal): Promise<MediaInputError> {
  signal?.throwIfAborted()
  const fallback = unavailable('Local video clipping is unavailable in this environment. You can provide a pre-cut clip.')
  const inventory = ctx.get('pluginManager') as Inventory | undefined
  if (inventory === undefined) return fallback
  try {
    const installed = (await inventory.listBundles()).find(bundle => bundle.name === FILM)
    signal?.throwIfAborted()
    if (installed?.error !== undefined) {
      return unavailable(`VibeDev Film could not be loaded (${installed.error.code}). Check its status in Plugins or provide a pre-cut clip.`)
    }
    if (installed?.installed === true && installed.availability === 'missing') {
      return unavailable('The VibeDev Film installation is missing files. Check its status in Plugins or provide a pre-cut clip.')
    }
    const present = installed !== undefined && installed.availability !== 'missing'
    if (present && !installed.enabled && offersPreview(installed.version)) {
      return unavailable('VibeDev Film is installed but disabled. Enable it in Plugins to prepare this range.')
    }
    if (present && offersPreview(installed.version)) {
      return unavailable('VibeDev Film is installed but its local range service is not ready. Check its status in Plugins and restart if the installation requested it.')
    }
    const catalog = ctx.get('pluginMarket') as Catalog | undefined
    if (catalog === undefined) return fallback
    for (const index of catalog.listIndexes()) {
      if (index.error !== undefined) continue
      signal?.throwIfAborted()
      const entry = await catalog.entry(index.url, FILM).catch(() => undefined)
      signal?.throwIfAborted()
      const version = entry?.versions.find(candidate => candidate.version === entry.defaultVersion && candidate.compatibility.compatible)
      if (!offersPreview(version?.version)) continue
      if (present) return unavailable('The installed VibeDev Film version does not provide local video ranges. Update and enable Film in Plugins, then retry the same range.')
      return new MediaInputError('Preparing a new video range requires VibeDev Film. Suggest Plugins → Discover → VibeDev Film, or ask for a pre-cut clip. Retry the requested range when the user is ready.', 'MEDIA_RANGE_FILM_NOT_INSTALLED')
    }
    return fallback
  } catch {
    signal?.throwIfAborted()
    // An unreadable inventory cannot establish that installing a plugin would help.
    return fallback
  }
}
