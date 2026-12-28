/** The read-family row for original files, prepared clips and recorded Film availability errors. */
import { useCallback, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { HostObservable, InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconPluginPinwheelOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { toolFileInject } from '../file-menu.ts'
import { mediaCardModel } from '../models/media-card-model.ts'
import { filmNoticeDefinition, needsFilm } from '../models/media-film-notice.ts'
import { readFamilyRow, type ReadFamilyRowProps } from './read-family-row.tsx'
import { CONVERSATION_NS as NS } from '../../locale.ts'
import css from '../components/ToolRow.module.css'

interface DiscoveryInjected {
  hooks: { filmDiscovery: HostObservable<boolean> }
  openDiscover: () => boolean
}

type ReadMediaProps = ReadFamilyRowProps & InjectFace<DiscoveryInjected>

function FilmDiscovery({ t, useFilmDiscovery, openDiscover }: Pick<ReadMediaProps, 't' | 'useFilmDiscovery' | 'openDiscover'>) {
  const navigable = useFilmDiscovery(available => available)
  const [showPath, setShowPath] = useState(false)
  const browse = useCallback(() => { setShowPath(!openDiscover()) }, [openDiscover])
  return <div className={css.filmDiscovery}>
    {navigable && <Button variant="outline" size="sm" icon={<IconPluginPinwheelOutlineRegular size={16} />}
      onClick={browse}>{t('row.mediaBrowseFilm')}</Button>}
    {(!navigable || showPath) && <div role="status">{t('row.mediaFindFilm')}</div>}
  </div>
}

/**
 * Show a media result and, for a verified missing Film plugin, the path to discovery.
 * @param props - Recorded call, file actions, and optional plugin navigation.
 * @returns A collapsible read row with its applicable discovery hint.
 */
export function ReadMediaRow(props: ReadMediaProps) {
  const { block } = props
  const { getTriggerProps } = props.useContextMenu()
  const missing = props.toolName === 'read_media' && needsFilm(block)
  return <>
    {readFamilyRow(props, { media: mediaCardModel(block), ...(missing ? { errorSummary: props.t('row.mediaFilmMissing') } : {}) }, getTriggerProps)}
    {missing && !props.suppressFilmDiscovery && <FilmDiscovery {...props} />}
  </>
}

/**
 * The read_media row as a plain registrant plugin following the atomic Tool-view
 * declaration across independent activation and reload lifetimes.
 */
export const readMediaToolview = {
  name: 'read-media-toolview',
  inject: ['slots', 'sessions'],
  /**
   * Register the read_media row into the Tool-owned keyed view slot.
   * @param ctx - registrant context (disposal rides ctx.effect inside slots.register).
   */
  apply(ctx: Context): void {
    ctx.inject(['uiConversation'], (scope) => { scope.uiConversation.events.register(filmNoticeDefinition) })
    const fileInject = toolFileInject(ctx)
    const navigation = () => {
      const service = ctx.get('pluginNavigation')
      return typeof service?.openTab === 'function' && ctx.slots.entries('plugins.tab').some(entry => entry.options.id === 'discover')
        ? service : undefined
    }
    const filmDiscovery: HostObservable<boolean> = {
      getSnapshot: () => navigation() !== undefined,
      subscribe: (notify) => {
        const offService = ctx.on('internal/service', (name) => { if (name === 'pluginNavigation') notify() })
        const offTabs = ctx.slots.subscribe('plugins.tab', notify)
        return () => { offService(); offTabs() }
      },
    }
    const openDiscover = () => {
      const service = navigation()
      if (service === undefined) return false
      try { service.openTab('discover') }
      catch (error) { ctx.logger.warn(error); return false }
      return true
    }
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({
        name: 'tool.call.toolview',
        key: 'read_media',
        locale: NS,
        inject: sessionId => ({ ...fileInject(sessionId), hooks: { filmDiscovery }, openDiscover }),
      }, ReadMediaRow))
  },
}
