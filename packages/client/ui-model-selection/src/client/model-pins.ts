import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

const PINS = 'dsh.model-picker.pins.v1'
const COLLAPSED = 'dsh.model-picker.collapsed.v1'
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>

/** State and actions for the two pickers’ shared browser-local preferences. */
export interface ModelPins {
  /** Undefined before the first customization. An empty array is a saved choice. */
  readonly snapshot: ObservableSnapshot<readonly string[] | undefined>
  readonly collapsed: ObservableSnapshot<readonly string[]>
  readonly toggle: (key: string, defaults: readonly string[]) => void
  readonly toggleGroup: (key: string) => void
}

function readKeys(storage: () => StorageAccess | undefined, key: string): readonly string[] | undefined {
  let raw: string | null | undefined
  try {
    raw = storage()?.getItem(key)
  } catch (_storageUnavailable) {
    // An unavailable preference store falls back to catalog defaults.
    return undefined
  }
  if (raw == null) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (_invalidPreference) {
    // An invalid preference falls back to catalog defaults.
    return undefined
  }
  return Array.isArray(value) && value.every(entry => typeof entry === 'string') ? [...new Set(value)] : undefined
}

function toggleKey(keys: readonly string[], key: string): readonly string[] {
  return keys.includes(key) ? keys.filter(entry => entry !== key) : [...keys, key]
}

/**
 * Own the browser-local favorites and group disclosure preferences.
 * @param storage - Optional accessor for the browser’s preference storage.
 * @returns Observable preferences and the operations that persist them.
 */
export function createModelPins(storage = (): StorageAccess | undefined => typeof window === 'undefined' ? undefined : window.localStorage): ModelPins {
  const store = createSnapshotStore(readKeys(storage, PINS))
  const collapsed = createSnapshotStore(readKeys(storage, COLLAPSED) ?? [])
  function save(key: string, keys: readonly string[]): void {
    try { storage()?.setItem(key, JSON.stringify(keys)) }
    catch (_error) { /* The current window can still use its in-memory choice. */ }
  }
  return {
    snapshot: store,
    collapsed,
    toggle: (key, defaults) => {
      const next = toggleKey(store.getSnapshot() ?? defaults, key)
      save(PINS, next)
      store.set(next)
    },
    toggleGroup: (key) => {
      const next = toggleKey(collapsed.getSnapshot(), key)
      save(COLLAPSED, next)
      collapsed.set(next)
    },
  }
}
