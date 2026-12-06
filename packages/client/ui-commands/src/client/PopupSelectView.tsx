/**
 * Official popupSelect shell: renders one session's PopupSelectController
 * store into the conversation.input.overlay anchor. Unlike the slash menu
 * (combobox — textarea keeps focus), this shell focuses its search input on
 * desktop; phones and tablets require explicit search focus. Typing filters
 * the loaded options locally, Enter and Tab accept the filtered highlight,
 * ↑↓ walk it (wrapping,
 * scrolled into view), and Escape and Shift+Tab dismiss back to the composer.
 * ←→ keep the search input's native caret. Any pointer interaction outside the
 * box dismisses (the click's own target takes focus). Closed state renders
 * null; the overlay slot stays mounted. The card height clamps to the space
 * above the composer.
 */
import { MenuGroup, MenuPinButton, MenuSurface, observeStickyMenuGroups } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { Fragment, memo, useCallback, useEffect, useMemo, useRef } from 'react'
import { useSyncExternalStore } from 'react'
import clsx from 'clsx'
import { IconCheckOutlineRegular, isMobileDevice, RiskConfirmation, useAnchoredMaxHeight } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { filterOptions, visibleOptions } from './popup.ts'
import type { SelectOption } from './contract.ts'
import { groupOptions } from './option-groups.ts'
import type { PopupSelectController } from './popup.ts'
import css from './PopupSelectView.module.css'

/** Design cap on the card height (same MenuDropdown family as the slash menu). */
const MAX_HEIGHT = 320

/** Injected business face of the popupSelect overlay entry. */
export interface PopupSelectInjected {
  /** The session's shell controller (state store + verbs; the view never touches the open-context type). */
  popup: PopupSelectController
}

/** Full shell props: injected face + the locale seat. */
export type PopupSelectViewProps = PopupSelectInjected & PropsLocale<'command'>

/**
 * The favourite toggle of one row. It owns its memoized handler, so the row passes no function created during
 * render.
 * @param props - the offered pin action, the card's disabled flag, its option updater, and the search field.
 * @returns the pin button for this row.
 */
const PinButtonRow = memo(function PinButtonRow({ pin, disabled, update, searchRef }: {
  readonly pin: NonNullable<SelectOption['pin']>
  readonly disabled: boolean
  readonly update: (action: () => readonly SelectOption[]) => void
  readonly searchRef: React.RefObject<HTMLInputElement | null>
}) {
  const toggle = useCallback((button: HTMLButtonElement): void => {
    if (document.activeElement === button) searchRef.current?.focus({ preventScroll: true })
    update(pin.toggle)
  }, [pin, searchRef, update])
  return <MenuPinButton {...pin} disabled={disabled} toggle={toggle} />
})

/**
 * Render the popupSelect shell overlay entry.
 * @param props - injected face: the session's shell controller; `t` rides the standard locale seat.
 * @returns the select card while open; null while closed.
 */
export function PopupSelectView({ popup, t }: PopupSelectViewProps) {
  const state = useSyncExternalStore(
    fn => popup.state.subscribe(fn),
    () => popup.state.getSnapshot(),
  )
  const cardRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => visibleOptions(state), [state.options, state.search])
  const groups = useMemo(() => groupOptions(filterOptions(state.options, state.search)), [state.options, state.search])
  const interactive = state.options.some(option => option.pin !== undefined || option.group?.disclosure !== undefined)
  const searching = state.search.trim() !== ''
  const skipScroll = useRef(false)
  useEffect(() => {
    const viewport = viewportRef.current
    if (viewport === null) return
    return observeStickyMenuGroups(viewport)
  }, [state.open, state.status, state.confirming, groups])
  // The card is bottom-anchored above the composer; clamp the design cap to
  // the space above it, re-measured on every store update.
  const maxHeight = useAnchoredMaxHeight(cardRef, MAX_HEIGHT, state)
  const active = state.open ? state.active : null

  // The search input keeps focus while arrows move a virtual highlight, so
  // the browser never scrolls the active row into view — do it here.
  useEffect(() => {
    if (skipScroll.current) {
      skipScroll.current = false
      return
    }
    if (active === null) return
    cardRef.current?.querySelector('[aria-selected="true"], [data-popup-highlighted]')?.scrollIntoView({ block: 'nearest' })
  }, [active, rows, state.confirming])

  // Any outside pointer interaction dismisses —
  // capture phase so a click landing anywhere else (textarea included)
  // closes the shell before its own handlers run; that click's target then
  // takes focus naturally, so no focusComposer here.
  useEffect(() => {
    if (!state.open || state.confirming !== null) return
    const onPointerDown = (ev: PointerEvent): void => {
      if (cardRef.current !== null && cardRef.current.contains(ev.target as Node)) return
      popup.dismiss()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => { document.removeEventListener('pointerdown', onPointerDown, true) }
  }, [state.open, state.confirming, popup])

  // Focus the search input after it mounts (separate effect so the ref is populated).
  useEffect(() => {
    if (!state.open || state.confirming !== null) return
    if (isMobileDevice()) return
    searchRef.current?.focus()
  }, [state.open, state.confirming])

  const onKeyDown = useCallback((ev: React.KeyboardEvent<HTMLDivElement>): void => {
    if (ev.nativeEvent.isComposing) return
    const fromSearch = ev.target === searchRef.current
    const fromButton = ev.target instanceof HTMLButtonElement
    if (interactive && ((ev.key === 'Tab' && !(fromSearch && ev.shiftKey))
      || (fromButton && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')))) {
      const buttons = viewportRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? []
      const controls = [searchRef.current, ...Array.from(buttons).filter(button => button.closest('[hidden]') === null)]
      if (controls.length === 1 && ev.key === 'Tab') return
      ev.preventDefault()
      const at = controls.findIndex(control => control === document.activeElement)
      const direction = ev.shiftKey || ev.key === 'ArrowUp' ? -1 : 1
      controls[(at + controls.length + direction) % controls.length]?.focus()
      return
    }
    // Let a focused native button (including Retry) execute its own action.
    if (ev.key === 'Enter' && fromButton) return
    // ArrowLeft/ArrowRight fall through on purpose: the search input keeps
    // its native caret movement.
    switch (ev.key) {
      case 'ArrowDown':
        ev.preventDefault()
        popup.move(1)
        return
      case 'ArrowUp':
        ev.preventDefault()
        popup.move(-1)
        return
      case 'Enter':
        ev.preventDefault()
        void popup.select(state.active)
        return
      // Tab settles like Enter and Shift+Tab dismisses like Escape, so the
      // card's keys mean what they mean in the composer. Both must be consumed:
      // the shell HOLDS focus, and native traversal would leave an open card
      // whose search input lost focus.
      case 'Tab':
        // With nothing to settle — still loading, failed, or filtered empty —
        // the keystroke stays the browser's, which is how the error strip's
        // retry button remains reachable.
        if (!ev.shiftKey && (state.status !== 'ready' || rows.length === 0)) return
        ev.preventDefault()
        if (ev.shiftKey) popup.dismiss({ focusComposer: true })
        else void popup.select(state.active)
        return
      case 'Escape':
        ev.preventDefault()
        popup.dismiss({ focusComposer: true })
        return
      default:
    }
  }, [interactive, popup, rows.length, state.active, state.status])
  const acknowledgeRisk = useCallback((value: boolean) => { popup.acknowledge(value) }, [popup])
  const cancelRisk = useCallback(() => { popup.cancelConfirmation() }, [popup])
  const confirmRisk = useCallback(() => { void popup.confirm() }, [popup])

  if (!state.open) return null

  const confirmation = state.confirming?.confirmation
  const emptyLabel = state.searchLabels === null
    ? t('status.empty')
    : state.options.length === 0 ? state.searchLabels.empty : state.searchLabels.noResults

  const update = useCallback((action: () => readonly SelectOption[]): void => {
    skipScroll.current = true
    popup.updateOptions(action)
  }, [popup])
  const renderOption = (option: SelectOption, index: number) => {
    const label = (
      <>
        <span className={css.label}>
          <span className={css.labelText}>{option.label}</span>
          {option.badge !== undefined && <sup className={css.badge}>{option.badge}</sup>}
        </span>
        {option.detail !== undefined && <span className={css.detail}>{option.detail}</span>}
        {option.active === true && <span className={css.check}><IconCheckOutlineRegular /></span>}
      </>
    )
    const className = clsx(css.row, index === state.active && css.rowActive)
    if (!interactive) return (
      <div key={option.id} role="option" aria-selected={index === state.active}
        aria-label={option.badge === undefined ? undefined : `${option.label} ${option.badge}`} className={className}
        onClick={() => { void popup.select(index) }} onMouseEnter={() => { popup.highlight(index) }}>
        {label}
      </div>
    )
    const pin = option.pin
    return (
      <div key={option.id} role="presentation" className={css.actionableRow}>
        <button type="button" role="menuitemradio" aria-checked={option.active === true} disabled={state.submitting}
          className={className} data-popup-highlighted={index === state.active ? '' : undefined}
          onClick={() => { void popup.select(index) }} onMouseEnter={() => { popup.highlight(index) }}
          onFocus={() => { popup.highlight(index) }}>
          {label}
        </button>
        {pin !== undefined && <PinButtonRow pin={pin} disabled={state.submitting} update={update} searchRef={searchRef} />}
      </div>
    )
  }
  let optionIndex = 0
  return (
    <>
      {state.confirming === null && (
        <MenuSurface
          ref={cardRef}
          className={css.card}
          style={{ maxHeight }}
          aria-label={t('overlay.aria', { command: String(state.command) })}
          onKeyDown={onKeyDown}
        >
          <input
            ref={searchRef}
            className={css.search}
            type="text"
            placeholder={state.searchLabels?.placeholder ?? t('search.placeholder')}
            aria-label={t('search.aria')}
            value={state.search}
            readOnly={state.submitting}
            onChange={(ev) => { popup.setSearch(ev.currentTarget.value) }}
          />
          {state.error !== null && (
            <div className={css.error} role="alert">
              <span className={css.errorText}>{state.error}</span>
              {state.status === 'failed' && (
                <button type="button" className={css.retry} onClick={() => { popup.retry() }}>{t('retry')}</button>
              )}
            </div>
          )}
          {state.status === 'pending' && <div className={css.status}>{t('status.loading')}</div>}
          {state.submitting && <div className={css.status}>{t('status.applying')}</div>}
          {state.status === 'ready' && groups.length === 0 && <div className={css.status}>{emptyLabel}</div>}
          {state.status === 'ready' && (
            <div ref={viewportRef} role={interactive ? 'menu' : 'listbox'}
              aria-label={t('listbox.aria', { command: String(state.command) })} className={css.viewport}>
              {groups.map(({ group, rows: groupRows }) => {
                if (group === undefined) return <Fragment key="ungrouped">{groupRows.map(option => renderOption(option, optionIndex++))}</Fragment>
                const disclosure = searching ? undefined : group.disclosure
                return (
                  <MenuGroup key={`group:${group.name}`} label={group.label}
                    disclosure={disclosure === undefined ? undefined : {
                      expanded: disclosure.expanded, disabled: state.submitting, toggle: () => { update(disclosure.toggle) },
                    }}>
                    {disclosure?.expanded !== false && groupRows.map(option => renderOption(option, optionIndex++))}
                  </MenuGroup>
                )
              })}
            </div>
          )}
        </MenuSurface>
      )}
      {confirmation !== undefined && (
        <RiskConfirmation
          open
          title={confirmation.title}
          description={confirmation.description}
          acknowledgeLabel={confirmation.acknowledgeLabel}
          cancelLabel={confirmation.cancelLabel}
          closeLabel={t('close')}
          confirmLabel={confirmation.confirmLabel}
          acknowledged={state.acknowledged}
          onAcknowledgedChange={acknowledgeRisk}
          onCancel={cancelRisk}
          onConfirm={confirmRisk}
        />
      )}
    </>
  )
}
