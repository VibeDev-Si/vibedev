/** The sidebar's Plugins entry icon; the sidebar owns the button, label, and selected state around it. */

import type { ReactNode } from 'react'
import { IconPluginPinwheelOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './PluginsPanelIcon.module.css'

/** VibeDev fork: what the entry's registration injects: how many plugins have an update on offer. */
export interface PluginsPanelIconFace {
  hooks: {
    /** The number of listed plugins a finished version check offers an update for. */
    updates: HostObservable<number>
  }
}

/** The sidebar's icon share, the injected update count, and the plugin dictionary. */
export type PluginsPanelIconProps = PropsRuntime<'sidebar.panellist'> & InjectFace<PluginsPanelIconFace> & PropsLocale<'pluginManager'>

/**
 * Render the plugin glyph at the size the sidebar asks for. VibeDev fork: while updates are available the glyph
 * carries a dot. The sidebar hides the glyph from assistive technology and names the row by its label, so the count is
 * said in the dot's title; the Plugins page states it in words.
 * @param props - the sidebar's icon share, the update count hook, and the dictionary.
 * @returns the icon element.
 */
export function PluginsPanelIcon({ size, useUpdates, t }: PluginsPanelIconProps): ReactNode {
  const updates = useUpdates(count => count)
  const glyph = <IconPluginPinwheelOutlineRegular size={size} />
  if (updates === 0) return glyph
  return (
    <span className={css.marked} data-plugin-updates={updates} title={t('updatesAvailable', { count: String(updates) })}>
      {glyph}
      <span className={css.dot} />
    </span>
  )
}
