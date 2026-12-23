/** Reasoning-level declarations for a model on a pi-ai route. */

import { useState } from 'react'
import type { ReactNode } from 'react'
import { IconTrashOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DeepSeekModelDraft } from './DeepSeekModelsEditor.tsx'
import { modelDrafts } from './DeepSeekModelsEditor.tsx'
import type { ModelsKey } from './locales.ts'
import { reasoningWireValues } from './protocol-rules.ts'
import type { ReasoningPreset } from './reasoning-preset.ts'
import styles from './ModelsSection.module.css'

/** Declared levels in stored order, each with the value stored for it, whatever a hand edit left there. */
type Entries = readonly (readonly [string, unknown])[]

/** Off leaves dispatch to the protocol. A level with no matching protocol value needs an explicit mapping. */
function defaultValue(level: string, values?: readonly string[]): string | null {
  if (level === 'off') return null
  return values !== undefined && !values.includes(level) ? '' : level
}

/**
 * Whether pi-ai accepts a stored value: a non-empty string, or nothing for Off.
 * @param level - the declared level.
 * @param wire - the value stored for it.
 * @returns whether the adapter would resolve the entry.
 */
function acceptedValue(level: string, wire: unknown): boolean {
  return typeof wire === 'string' ? wire.length > 0 : wire === null && level === 'off'
}

/**
 * Read the declared levels from a row in their stored order, including a key
 * the offered levels do not name, so an edit never drops it.
 * @param model - model row as drafted.
 * @returns the entries; empty for a valueless field, which pi-ai refuses, and
 * `undefined` when the field is absent or `false`.
 */
function readEfforts(model: DeepSeekModelDraft): Entries | undefined {
  const value = model['reasoningEfforts']
  if (value === null) return []
  if (typeof value !== 'object' || Array.isArray(value)) return undefined
  return Object.entries(value)
}

/**
 * Replace a row's declared levels, preserving every other field.
 * @param model - model row as drafted.
 * @param entries - the levels in row order, `false` to offer none, or `undefined` to inherit the catalog.
 * @returns the replacement row.
 */
function withEfforts(model: DeepSeekModelDraft, entries: Entries | false | undefined): DeepSeekModelDraft {
  const next = { ...model }
  const fallback = model['defaultReasoningEffort']
  const current = readEfforts(model)
  const nextLevels = Array.isArray(entries) ? entries : undefined
  if (entries === false || entries === undefined || (current?.some(([level]) => level === fallback) === true
    && !nextLevels?.some(([level]) => level === fallback))) Reflect.deleteProperty(next, 'defaultReasoningEffort')
  if (entries === undefined) {
    // Absent keeps the installed catalog's levels; a model the catalog does not describe then does not reason.
    Reflect.deleteProperty(next, 'reasoningEfforts')
    return next
  }
  next['reasoningEfforts'] = entries === false ? false : Object.fromEntries(entries)
  return next
}

/** A reasoning-level failure the Models cards name by row. */
export interface ReasoningEffortsFailure {
  /** Zero-based model position. */
  index: number
  /** Message key owned by the Models settings section. */
  key: 'modelReasoningValueRequired' | 'modelReasoningNeedsLevel' | 'modelReasoningLevelsOnly' | 'modelReasoningInvalidDefault'
}

/**
 * Whether a value falls outside the SDK's named Gemini levels; Off takes no mapped value.
 * @param values - the accepted mappings.
 * @param level - the declared level.
 * @param wire - the value stored for it.
 * @returns whether the entry is outside the accepted levels.
 */
function outsideValues(values: readonly string[], level: string, wire: unknown): boolean {
  return level === 'off' ? wire !== null : typeof wire !== 'string' || !values.includes(wire.toLowerCase())
}

/** Whether the model's stored default contradicts its explicit capability declaration. */
function invalidDefault(model: DeepSeekModelDraft, entries: Entries | undefined): boolean {
  const value = model['defaultReasoningEffort']
  return value !== undefined && (model['reasoningEfforts'] === false || (entries !== undefined && !entries.some(([level]) => level === value)))
}

/**
 * Mirror the pi-ai refusals of a model's `reasoningEfforts`, so a card
 * names the row instead of failing at the write.
 * @param value - drafted `models` value, or `undefined` while inherited.
 * @param protocol - the protocol selected on the route, when known.
 * @returns the first refused row, or `undefined` when the adapter will accept every row.
 */
export function validateReasoningEfforts(value: unknown, protocol?: string): ReasoningEffortsFailure | undefined {
  const values = reasoningWireValues(protocol)
  for (const [index, model] of modelDrafts(value).entries()) {
    const entries = readEfforts(model)
    if (invalidDefault(model, entries)) return { index, key: 'modelReasoningInvalidDefault' }
    if (entries === undefined) continue
    if (values !== undefined && entries.some(([level, wire]) => outsideValues(values, level, wire))) {
      return { index, key: 'modelReasoningLevelsOnly' }
    }
    if (entries.some(([level, wire]) => !acceptedValue(level, wire))) return { index, key: 'modelReasoningValueRequired' }
    if (!entries.some(([level]) => level !== 'off')) return { index, key: 'modelReasoningNeedsLevel' }
  }
  return undefined
}

/** Props of {@link ModelReasoningEfforts}. */
interface ModelReasoningEffortsProps {
  /** Effective model row, including fields outside the curated editor. */
  model: DeepSeekModelDraft
  /** Levels the adapter's schema accepts as `reasoningEfforts` keys, in escalation order. */
  levels: readonly string[]
  /** Explicit protocol and the installed catalog's exact declaration, if known. */
  protocol?: string | undefined
  preset?: ReasoningPreset | undefined
  /** One-based row position for accessible names. */
  position: number
  /** Prevent changes while read-only or saving. */
  disabled: boolean
  /** Section copy. */
  t: (key: ModelsKey) => string
  /** Replace this row, preserving unrelated configuration. */
  onChange: (model: DeepSeekModelDraft) => void
}

/**
 * Edit the `reasoningEfforts` a pi-ai model offers: an inheritance/disable/custom
 * mode, then one row per level pairing the level with the value sent for it. Every
 * row is read from the model, so a reused instance shows its new model.
 * @param props - model declaration and row replacement action.
 * @returns the reasoning-level group.
 */
export function ModelReasoningEfforts(props: ModelReasoningEffortsProps): ReactNode {
  const { model, levels, protocol, position, disabled, t, onChange } = props
  const entries = readEfforts(model)
  const mode = entries !== undefined ? 'custom' : model['reasoningEfforts'] === false ? 'off' : 'default'
  const catalog = props.preset?.source === 'catalog' ? props.preset : undefined
  const catalogEntries = catalog?.efforts ? Object.entries(catalog.efforts) : []
  const wires = reasoningWireValues(protocol)
  // Only the focused field keeps its own text, so a field cleared while typing
  // stays empty although its level's name is stored. Leaving the field drops
  // it, and deleting a model, resetting the list, or folding these options all
  // move focus first, so no text outlives the field it was typed into.
  const [typing, setTyping] = useState<{ level: string; text: string } | undefined>(undefined)
  const label = `${t('modelReasoning')} ${String(position)}`
  const used = entries?.map(([level]) => level) ?? []
  const offered = mode === 'default' ? catalogEntries.map(([level]) => level) : used
  const fallback = model['defaultReasoningEffort']
  const storedDefault = typeof fallback === 'string' ? fallback : ''
  const changeMode = (to: string): void => {
    const next = withEfforts(model, to === 'custom' ? catalogEntries : to === 'off' ? false : undefined)
    if (to === 'custom') {
      if (!catalogEntries.some(([level]) => level === storedDefault)) {
        if (catalog?.defaultEffort === undefined) Reflect.deleteProperty(next, 'defaultReasoningEffort')
        else next['defaultReasoningEffort'] = catalog.defaultEffort
      }
    }
    onChange(next)
  }

  const write = (next: Entries | false | undefined): void => { onChange(withEfforts(model, next)) }
  const replaceAt = (current: Entries, index: number, entry: readonly [string, unknown]): Entries =>
    current.map((existing, at) => at === index ? entry : existing)

  const changeLevel = (current: Entries, index: number, from: string, wire: unknown, to: string): void => {
    // Only a custom spelling between two thinking levels carries over; a value
    // still spelled as its old level, or one crossing to or from Off, resets.
    const carried = typeof wire === 'string' && wire.length > 0 && wire !== from && from !== 'off' && to !== 'off'
      && (wires === undefined || !outsideValues(wires, to, wire))
    write(replaceAt(current, index, [to, carried ? wire : defaultValue(to, wires)]))
  }

  const editValue = (current: Entries, index: number, level: string, text: string): void => {
    setTyping({ level, text })
    const trimmed = text.trim()
    write(replaceAt(current, index, [level, trimmed.length === 0 ? defaultValue(level, wires) : trimmed]))
  }

  const leaveValue = (current: Entries, index: number, level: string, wire: unknown): void => {
    setTyping(undefined)
    // Leaving a field whose stored value the adapter refuses repairs it with the level's default value.
    if (!acceptedValue(level, wire)) write(replaceAt(current, index, [level, defaultValue(level, wires)]))
  }

  // A stored key the offered levels do not name stays selectable in its own row.
  const choicesFor = (level: string): readonly string[] => [
    ...levels.includes(level) ? [] : [level],
    ...levels.filter(choice => choice === level || !used.includes(choice)),
  ]
  const refused = entries?.some(([level, wire]) => !acceptedValue(level, wire)) === true
  const missingLevel = entries !== undefined && !used.some(level => level !== 'off')
  const outside = wires !== undefined && entries?.some(([level, wire]) => outsideValues(wires, level, wire)) === true

  return (
    <div className={styles['modelReasoning']} role="group" aria-label={label}>
      <div className={styles['modelReasoningHead']}>
        <span className={`${styles['modelFieldLabel']} ${styles['modelReasoningLabel']}`}>
          {t('modelReasoning')}
          <Tooltip label={t('modelReasoningHelpText')} side="right" delayMs={0} focusDelayMs={0} portal openOnClick>
            <button type="button" className={styles['helpButton']} aria-label={t('modelReasoningHelp')}>?</button>
          </Tooltip>
        </span>
        <select
          className={`${styles['input']} ${styles['selectInput']}`}
          value={mode}
          aria-label={label}
          disabled={disabled}
          onChange={(event) => { changeMode(event.target.value) }}
        >
          <option value="default">{t('modelReasoningModeDefault')}</option>
          <option value="off">{t('modelReasoningModeOff')}</option>
          <option value="custom">{t('modelReasoningModeCustom')}</option>
        </select>
      </div>
      {mode === 'default' && catalog !== undefined ? (
        <p className={styles['advancedHint']}>
          {catalog.efforts === false ? t('modelReasoningCatalogNone')
            : t('modelReasoningCatalogLevels').replace('{levels}', () => offered.join(', '))}
        </p>
      ) : null}
      {entries === undefined
        ? null
        : (
          <>
            {entries.length > 0
              ? (
                <div className={styles['modelReasoningRow']} aria-hidden="true">
                  <span className={styles['modelFieldLabel']}>{t('modelReasoningLevel')}</span>
                  <span className={styles['modelFieldLabel']}>{t('modelReasoningValue')}</span>
                </div>
              )
              : null}
            {entries.map(([level, wire], index) => (
              // A row is the entry at this position of the stored dict: changing its
              // level edits that entry in place and rows keep no state of their own,
              // so the position is the row's identity. Keying by level would remount
              // the select on every change and drop keyboard focus.
              <div key={index} className={styles['modelReasoningRow']}>
                <select
                  className={`${styles['input']} ${styles['selectInput']}`}
                  value={level}
                  aria-label={`${t('modelReasoningLevel')} ${String(index + 1)}`}
                  disabled={disabled}
                  onChange={(event) => { changeLevel(entries, index, level, wire, event.target.value) }}
                >
                  {choicesFor(level).map(choice => (
                    <option key={choice} value={choice}>{choice}</option>
                  ))}
                </select>
                {wires !== undefined ? <select
                  className={`${styles['input']} ${styles['selectInput']}`}
                  value={typeof wire === 'string' ? wire : ''}
                  aria-label={`${level} ${t('modelReasoningValue')}`}
                  aria-invalid={outsideValues(wires, level, wire)}
                  disabled={disabled || (level === 'off' && wire === null)}
                  onChange={(event) => { write(replaceAt(entries, index, [level, event.target.value || null])) }}
                >
                  <option value="" disabled={level !== 'off'}>{t(level === 'off' ? 'modelReasoningOffValuePlaceholder' : 'modelReasoningValue')}</option>
                  {typeof wire === 'string' && wire.length > 0 && (level === 'off' || !wires.includes(wire))
                    ? <option value={wire} disabled={outsideValues(wires, level, wire)}>{wire}</option> : null}
                  {level !== 'off' && wires.map(choice => <option key={choice} value={choice}>{choice}</option>)}
                </select> : <input
                  className={`${styles['input']} ${styles['modelReasoningValueInput']}`}
                  type="text"
                  value={typing?.level === level ? typing.text : typeof wire === 'string' ? wire : ''}
                  placeholder={level === 'off' ? t('modelReasoningOffValuePlaceholder') : level}
                  aria-label={`${level} ${t('modelReasoningValue')}`}
                  aria-invalid={!acceptedValue(level, wire)}
                  disabled={disabled || (level === 'off' && protocol === 'anthropic-messages')}
                  onChange={(event) => { editValue(entries, index, level, event.target.value) }}
                  onBlur={() => { leaveValue(entries, index, level, wire) }}
                />}
                <button
                  type="button"
                  className={`${styles['iconButton']} ${styles['iconButtonDanger']}`}
                  aria-label={`${t('modelReasoningRemove')} ${level}`}
                  title={t('modelReasoningRemove')}
                  disabled={disabled}
                  onClick={() => { write(entries.filter((_entry, at) => at !== index)) }}
                >
                  <IconTrashOutlineRegular size={14} />
                </button>
              </div>
            ))}
            {outside
              ? <p className={styles['error']}>{t('modelReasoningLevelsOnly')}</p>
              : refused
                ? <p className={styles['error']}>{t('modelReasoningValueRequired')}</p>
                : missingLevel ? <p className={styles['error']}>{t('modelReasoningNeedsLevel')}</p> : null}
            <select
              className={`${styles['input']} ${styles['selectInput']}`}
              aria-label={t('modelReasoningAdd')}
              value=""
              disabled={disabled || levels.every(level => used.includes(level))}
              onChange={(event) => { write([...entries, [event.target.value, defaultValue(event.target.value, wires)]]) }}
            >
              <option value="" disabled>{t('modelReasoningAdd')}</option>
              {levels.filter(level => !used.includes(level)).map(level => <option key={level} value={level}>{level}</option>)}
            </select>
            {wires !== undefined || protocol === 'anthropic-messages' ? <p className={styles['advancedHint']}>
              {t(wires === undefined ? 'modelReasoningAnthropic' : 'modelReasoningGemini')}
            </p> : null}
          </>
        )}
      {offered.length > 0 || storedDefault.length > 0 ? <label className={styles['modelField']}>
        <span className={styles['modelFieldLabel']}>{t('modelReasoningDefault')}</span>
        <select className={`${styles['input']} ${styles['selectInput']}`}
          aria-label={`${t('modelReasoningDefault')} ${String(position)}`} disabled={disabled}
          value={storedDefault} aria-invalid={invalidDefault(model, entries) || undefined}
          onChange={(event) => {
            const next = { ...model }
            if (event.target.value === '') Reflect.deleteProperty(next, 'defaultReasoningEffort')
            else next['defaultReasoningEffort'] = event.target.value
            onChange(next)
          }}
        >
          <option value="">{t('modelReasoningDefaultInherit')}</option>
          {storedDefault.length > 0 && !offered.includes(storedDefault) ? <option value={storedDefault}>{storedDefault}</option> : null}
          {offered.map(level => <option key={level} value={level}>{level}</option>)}
        </select>
        {invalidDefault(model, entries) ? <span className={styles['error']}>{t('modelReasoningInvalidDefault')}</span> : null}
      </label> : null}
    </div>
  )
}
