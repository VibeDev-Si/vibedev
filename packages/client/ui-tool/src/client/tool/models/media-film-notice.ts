/** Turn-local ownership of a single Film discovery hint for native and PTC media reads. */
import type { ConversationMatch, ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/client'
import type { ToolCallBlock } from './tool-call-model.ts'

/** Conversation Location key of the first confirmed missing-Film result in a Turn. */
export const FILM_NOTICE = 'read-media-film-notice'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap {
    /** The call id whose media row shows the discovery action. */
    'read-media-film-notice': string
  }
}

function missingFilm(error: { name: string; code: string } | undefined): boolean {
  return error?.name === 'MediaInputError' && error.code === 'MEDIA_RANGE_FILM_NOT_INSTALLED'
}

/**
 * Check the paired tool and its recorded error, independently of all result and argument text.
 * @param block - Rendered native or PTC call.
 * @returns Whether the Host identified Film installation as the resolution for this read.
 */
export function needsFilm(block: ToolCallBlock): boolean {
  return 'kind' in block && block.isError && block.call?.name === 'read_media' && missingFilm(block.error)
}

interface ReadCall { readonly id: string; readonly prior?: ReadCall | undefined }

interface NoticeState {
  readonly turn?: number
  readonly reads?: ReadCall | undefined
  readonly first?: string
  readonly publish?: boolean
}

function noticeMatch(event: ConversationMatch['event']) {
  const relevant = (event.type === 'tool/call' && event.data.name === 'read_media')
    || (event.type === 'tool/result' && event.surfaceOp === 'append' && event.data.message.isError && missingFilm(event.data.error))
    || (event.type === 'tool/ptc-dispatch' && event.data.name === 'read_media' && event.data.isError && missingFilm(event.data.error))
  return relevant ? { id: String(event.seq), role: 'start' as const } : null
}

/** Only the earliest eligible settlement publishes the action for its Turn; each result keeps its own error. */
export const filmNoticeDefinition: ConversationNodeDefinitionInput<NoticeState> = {
  kind: FILM_NOTICE,
  match: { 'tool/call': noticeMatch, 'tool/result': noticeMatch, 'tool/ptc-dispatch': noticeMatch },
  start: (_context, { location, event }, reader) => {
    if (location.kind !== 'step' && location.kind !== 'turn') return {}
    const turn = location.turn.turn
    const previous = reader.previous<NoticeState>(FILM_NOTICE)?.state
    const prior = previous?.turn === turn ? previous : undefined
    if (prior?.first !== undefined) return { turn, first: prior.first }
    if (event.type === 'tool/call') return { turn, reads: { id: event.data.callId, prior: prior?.reads } }
    if (event.type === 'tool/ptc-dispatch') return { turn, first: event.data.subCallId, publish: true }
    if (event.type === 'tool/result') {
      const id = event.data.message.source.callId
      for (let read = prior?.reads; read !== undefined; read = read.prior) {
        if (read.id === id) return { turn, first: id, publish: true }
      }
    }
    return { turn, reads: prior?.reads }
  },
  update: context => context.state,
  buildLocationData: ({ state }, scope, previous) => {
    if (scope !== 'turn' || state?.turn === undefined || state.first === undefined || !state.publish) return null
    if (previous?.key === FILM_NOTICE && previous.turn === state.turn && previous.value === state.first) return previous
    return { kind: 'turn', turn: state.turn, key: FILM_NOTICE, value: state.first }
  },
}
