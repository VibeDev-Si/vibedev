/**
 * Model selection plugin, browser half — TWO entries over ONE per-session
 * directory owned by ModelDirectoryResolver (`ctx.modelDirectories`). The /model popupSelect
 * contribution and the composer's named `conversation.input.model` seat share
 * one Host-generation `models/catalog` catalog, combine it with the Session's
 * durable model-selection projection, and submit through their Session's owning Remote service.
 * A switch made in either entry is what the other shows next. Failures
 * ride each entry's own retry surface (popup shell error/retry; seat menu
 * inline error) without forking the state. Continuable subagents use the same entries with their own Session id.
 */
// Type-only: the carrier types, the forwarded Host-event face and the ctx.remote merge.
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { CommandUiContract, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
// Type-only: pulls the ui-conversation SlotMap merge (the input.model seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsHooks, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement, type ComponentProps } from 'react'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { modelSelectable, type ModelDirectoryState } from './directory.ts'
import { ModelDirectoryResolver } from './service.ts'
import type { ModelSelectInjected } from './slots.ts'
import { ModelSelect } from './ModelSelect.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type ModelKey } from './locales.ts'
import { configuredPins, pickerGroups, routeKey } from './picker-groups.ts'
import { createModelPins, type ModelPins } from './model-pins.ts'

export { ModelDirectory } from './directory.ts'
export type { ModelDirectoryState } from './directory.ts'
export { ModelDirectoryResolver } from './service.ts'
export type { ModelLabelOwner, ModelSelectInjected } from './slots.ts'
export type { ModelKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The model selection surfaces' copy (/model popup + composer seat). */
    model: ModelKey
  }
}

/** One selectable row's id: an opaque row key (resolved by lookup, never parsed). */
function rowId(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`
}

/** Flatten the shared headings and row actions into the command shell's options. */
function optionsOf(read: () => ModelDirectoryState, t: TranslateNS<'model'>, pins: ModelPins): SelectOption[] {
  const directory = read()
  // The catalog's saved selection is nullable; hold it once so the row's active test reads a narrowed value.
  const current = directory.current
  const saved = pins.snapshot.getSnapshot()
  const defaults = configuredPins(directory.groups)
  const collapsed = pins.collapsed.getSnapshot()
  const refresh = () => optionsOf(read, t, pins)
  const rows: SelectOption[] = []
  const display = pickerGroups(directory.groups, saved, {
    account: t('provider.account'), pinned: t('group.pinned'), other: t('group.other'),
  })
  for (const group of display) {
    const heading = { name: group.id, label: group.name, disclosure: {
      expanded: !collapsed.includes(group.id),
      toggle: () => {
        pins.toggleGroup(group.id)
        return refresh()
      },
    } }
    for (const { provider, model, source } of group.rows) {
      const key = routeKey(provider.id, model.id)
      const pinned = (saved ?? defaults).includes(key)
      rows.push({
        id: rowId(provider.id, model.id),
        label: model.name,
        searchKey: model.id,
        group: heading,
        ...source === undefined ? {} : { detail: source },
        pin: {
          pinned,
          label: t('action.favorite', { model: source === undefined ? model.name : `${model.name} · ${source}` }),
          title: t(pinned ? 'action.unpinModel' : 'action.pinModel'),
          toggle: () => {
            pins.toggle(key, defaults)
            return refresh()
          },
        },
        ...(current !== null && current.provider === provider.id && current.model === model.id ? { active: true } : {}),
      })
    }
  }
  for (const failure of directory.failures) {
    rows.push({
      id: `failure/${failure.id}`,
      label: failure.id === 'deepseek-account' ? t('provider.account') : failure.name,
      detail: t('option.loadError', { message: failure.message }),
    })
  }
  return rows
}

/**
 * Resolve a picked row back to its model selection by matching against the loaded
 * groups (the same data the rows were built from — ids stay opaque).
 * @param state - the session's directory snapshot.
 * @param id - the picked row id.
 * @returns the row's model selection, or undefined for failure rows / stale ids.
 */
function selectionOf(state: ModelDirectoryState, id: string): ModelSelection | undefined {
  for (const group of state.groups) {
    for (const model of group.models) {
      if (rowId(group.id, model.id) !== id) continue
      const sameRoute = state.current?.provider === group.id && state.current.model === model.id
      const reasoningEffort = sameRoute
        ? state.current?.reasoningEffort ?? model.reasoning?.defaultEffort
        : model.reasoning?.defaultEffort
      return {
        provider: group.id,
        model: model.id,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
      }
    }
  }
  return undefined
}

type PreferenceHooks = { modelPins: ModelPins['snapshot']; collapsedModelGroups: ModelPins['collapsed'] }

function ModelSeat({ useModelPins, useCollapsedModelGroups, ...props }: ComponentProps<typeof ModelSelect> & PropsHooks<PreferenceHooks>) {
  const pins = useModelPins(value => value)
  const collapsed = useCollapsedModelGroups(value => value)
  return createElement(ModelSelect, { ...props, pins, collapsed })
}

/** Dictionary namespace owned by this plugin. */
const NS = 'model'

/**
 * Required services: the contribution registry, the seat's slot registry, locale, the service's own faces, and the
 * `uiResponsive` owner of the seat's `useMobile` prop.
 */
export const inject = ['commandUi', 'locale', 'sessions', 'slots', 'remote', 'remote.session', 'remote.models', 'remote.subagents', 'uiResponsive']

/**
 * Client plugin body: mount ModelDirectoryResolver, register the `model` dictionaries,
 * then register the /model popup contribution and the composer model seat
 * over the service.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-model-selection: dictionaries')

  // Non-slot faces (the command description, the popup option builder) read
  // through the bound translate; the seat component reads the standard seat.
  const t = ctx.locale.bind(NS)
  const pins = createModelPins()

  ctx.plugin(ModelDirectoryResolver)

  // Entry 1: the /model popupSelect over the shared directory.
  ctx.inject(['commandUi', 'modelDirectories'], (scope: ClientContext) => {
    const command = scope.get('commandUi') as CommandUiContract
    const models = scope.modelDirectories
    const sessions = scope.sessions
    const available = (sessionId: SessionId): boolean => modelSelectable(sessions.subagentAddress(sessionId))
    scope.effect(() => command.register({
      name: 'model',
      label: () => t('command.label'),
      description: () => t('command.description'),
      icon: IconDataOutlineRegular,
      available: session => available(session.sessionId),
      ui: {
        kind: 'popupSelect',
        searchLabels: () => ({
          placeholder: t('search.placeholder'),
          empty: t('empty.models'),
          noResults: t('search.empty'),
        }),
        options: async (session) => {
          if (!available(session.sessionId)) {
            throw new Error('model selection is unavailable for addressed subagent sessions')
          }
          const directory = models.directoryFor(session.sessionId)
          await directory.load()
          return optionsOf(() => directory.store.getSnapshot(), t, pins)
        },
        onSelect: async (option, session) => {
          if (!available(session.sessionId)) {
            throw new Error('model selection is unavailable for addressed subagent sessions')
          }
          const directory = models.directoryFor(session.sessionId)
          const selection = selectionOf(directory.store.getSnapshot(), option.id)
          if (selection === undefined) {
            throw new Error('this provider\'s catalog failed to load — pick a model from a loaded group')
          }
          const result = await directory.select(selection)
          if (!result.ok) {
            if (result.error.code === 'session/writer-held') throw new Error(t('error.sessionInUse'))
            throw result.error
          }
        },
      },
    }), 'ui-model-selection: /model contribution')
  })

  // Entry 2: the composer's named model seat over the SAME directory.
  ctx.inject(['slots', 'modelDirectories'], (scope: ClientContext) => {
    const models = scope.modelDirectories
    const sessions = scope.sessions
    scope.slots.inject('conversation.input.model', () => scope.slots.register({
      name: 'conversation.input.model',
      locale: NS,
      children: {
        'conversation.input.model.label': { kind: 'single', scope: 'session', inline: true },
        'conversation.input.model.options': { kind: 'list', scope: 'session' },
        'conversation.input.model.pane': { kind: 'keyed', scope: 'session' },
      },
      inject: (sessionId): ModelSelectInjected & { hooks: PreferenceHooks } => {
        const directory = models.directoryFor(sessionId)
        const available = modelSelectable(sessions.subagentAddress(sessionId))
        return {
          available,
          directory: directory.store,
          hooks: { modelPins: pins.snapshot, collapsedModelGroups: pins.collapsed },
          toggleGroup: pins.toggleGroup,
          togglePin: (provider, model) => {
            const groups = directory.store.getSnapshot().groups
            if (available && groups.some(group => group.id === provider && group.models.some(entry => entry.id === model))) {
              pins.toggle(routeKey(provider, model), configuredPins(groups))
            }
          },
          load: () => {
            if (available) directory.load().catch(() => { /* surfaced on the store */ })
          },
          resolveText: text => ctx.locale.resolveText(text),
          select: (selection: ModelSelection) => available
            ? directory.select(selection)
            : Promise.resolve(undefined),
        }
      },
    }, ModelSeat))
  })
}
