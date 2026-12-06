import type { ModelCatalogModel, ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { orderModelProviders } from './provider-order.ts'

/** One catalog model shown with its exact provider identity. */
export interface PickerRow {
  readonly provider: Pick<ModelProviderGroup, 'id' | 'name'>
  readonly model: ModelCatalogModel
  /** Channel label for a favorite displayed outside its original group. */
  readonly source?: string
}

interface PickerGroup {
  readonly id: string
  readonly name: string
  readonly pinned?: true
  readonly rows: readonly PickerRow[]
}

const FAVORITES = '@model-picker/pinned'

/**
 * Encode a route without ambiguity when its provider or model contains separators.
 * @param provider - Exact LLM provider ID.
 * @param model - Exact model ID on that provider.
 * @returns A unique key for the provider and model pair.
 */
export function routeKey(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

/**
 * Read the advertised initial favorites before the user saves a preference.
 * @param groups - Available providers and their model catalogs.
 * @returns Model route keys in their advertised pin order.
 */
export function configuredPins(groups: readonly ModelProviderGroup[]): readonly string[] {
  return groups.flatMap(group => group.models.flatMap((model) => {
    const order = model.picker?.pinOrder
    return order === undefined ? [] : [{ key: routeKey(group.id, model.id), order }]
  })).sort((a, b) => a.order - b.order).map(({ key }) => key)
}

function familyGroups(provider: PickerRow['provider'], rows: readonly PickerRow[], other: string): PickerGroup[] {
  const families = new Map<string | null, { id: string; name: string; rows: PickerRow[] }>()
  for (const row of rows) {
    const family = row.model.picker?.family
    const key = family?.id ?? null
    let group = families.get(key)
    if (group === undefined) {
      const label = family?.label ?? other
      const name = provider.id === 'vibedev-gateway' ? label : `${label} · ${provider.name}`
      group = { id: JSON.stringify([provider.id, key]), name, rows: [] }
      families.set(key, group)
    }
    group.rows.push(row)
  }
  const unclassified = families.get(null)
  families.delete(null)
  return [...families.values(), ...unclassified === undefined ? [] : [unclassified]]
}

/**
 * Build one section per family or flat provider with each available route displayed once.
 * @param groups - Provider groups from the catalog.
 * @param pins - Saved favorites, or undefined to use catalog defaults.
 * @param labels - Localized account, favorites, and unclassified labels.
 * @returns Renderable sections in picker order.
 */
export function pickerGroups(
  groups: readonly ModelProviderGroup[], pins: readonly string[] | undefined,
  labels: { account: string; pinned: string; other: string },
): readonly PickerGroup[] {
  const channels = orderModelProviders(groups).map((group) => {
    const provider = { id: group.id, name: group.id === 'deepseek-account' ? labels.account : group.name }
    return { provider, rows: group.models.map(model => ({ provider, model })) }
  })
  const rows = channels.flatMap(channel => channel.rows)
  const byRoute = new Map(rows.map(row => [routeKey(row.provider.id, row.model.id), row] as const))
  const pinned: PickerRow[] = []
  for (const key of pins ?? configuredPins(groups)) {
    const row = byRoute.get(key)
    if (row === undefined) continue
    const ambiguous = rows.some(other => other.provider.id !== row.provider.id && (
      other.model.name === row.model.name || other.model.id === row.model.id
    ))
    pinned.push(row.provider.id === 'vibedev-gateway' && !ambiguous ? row : { ...row, source: row.provider.name })
    byRoute.delete(key)
  }
  const display: PickerGroup[] = pinned.length === 0 ? [] : [{ id: FAVORITES, name: labels.pinned, pinned: true, rows: pinned }]
  for (const { provider, rows } of channels) {
    const visible = rows.filter(row => byRoute.has(routeKey(provider.id, row.model.id)))
    if (visible.length === 0) continue
    if (rows.some(row => row.model.picker?.family !== undefined)) display.push(...familyGroups(provider, visible, labels.other))
    else display.push({ ...provider, rows: visible })
  }
  return display
}

/**
 * Search all rows in each group, including rows hidden by a collapsed heading.
 * @param groups - Full picker groups before applying disclosure state.
 * @param query - Current user search text.
 * @returns Matching groups with their rows ranked by search relevance.
 */
export function searchPickerGroups(groups: readonly PickerGroup[], query: string): readonly PickerGroup[] {
  if (query.trim() === '') return groups
  return groups.flatMap((group) => {
    // The keys upstream's composer menu searches (name and id fuzzily, description as a substring), plus the channel.
    const hits = new TextSearchIndex(group.rows, row => ({
      fuzzy: [row.model.name, row.model.id], substring: [row.model.description, row.source],
    })).search(query)
    return hits.length === 0 ? [] : [{ ...group, rows: hits }]
  })
}
