/** Display names and selectable model metadata shared by chat and settings. */
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'

/**
 * VibeDev: the VibeDev account plugin's route (`vibedev-gateway`) leads, then the DeepSeek account and official
 * routes; every other provider keeps its catalog order after them.
 */
const LEADING_PROVIDERS: readonly string[] = ['vibedev-gateway', 'deepseek-account', 'deepseek-official']

/**
 * Rank the VibeDev, DeepSeek account and official routes ahead of other providers.
 * @param id - provider route id.
 * @returns the provider's place among the leading ones, or one past them.
 */
export function providerRank(id: string): number {
  const rank = LEADING_PROVIDERS.indexOf(id)
  return rank < 0 ? LEADING_PROVIDERS.length : rank
}

/**
 * Put the VibeDev, account and official providers first, preserving every other relative order.
 * @param groups - Provider groups in catalog order.
 * @returns a sorted copy; model order within each group is unchanged.
 */
export function orderModelProviders<T extends { readonly id: string }>(groups: readonly T[]): T[] {
  return groups.toSorted((left, right) => providerRank(left.id) - providerRank(right.id))
}

/**
 * Group models for a picker without dropping provider-advertised effort choices.
 * @param groups - Host catalog with each model's advertised reasoning levels.
 * @param accountName - Localized account label in the current UI language.
 * @returns the leading VibeDev, account and API-key models first, retaining other providers' order and each
 * model's effort order; the DeepSeek account group carries its localized name.
 */
export function pickerGroups(groups: readonly ModelProviderGroup[], accountName: string): ModelProviderGroup[] {
  return orderModelProviders(groups)
    .map(group => group.id === 'deepseek-account' ? { ...group, name: accountName } : group)
}
