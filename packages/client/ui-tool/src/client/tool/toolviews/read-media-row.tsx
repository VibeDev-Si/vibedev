// read_media toolview registrant: the keyed toolview hole for the read_media
// tool. The row composes the shared read-family assembly and feeds it the media
// card material as ToolRow's `media` card, so a settled read shows the returned
// audio or video file — name, kind, media type, size, and read path — inside the
// collapsed-by-default expanded body.
//
// No player is embedded: a file reference carries no Gateway-authorized byte URL
// on the Client (the Session attachment read serves images only), so the card is
// the file tile a user message shows for an attached file.
//
// Claiming the `read_media` key suppresses the generic fallback for EVERY
// read_media result, so this component covers all of the tool's shapes: a
// running call (summary row alone), a settled media read, a refusal (a route
// without audio/video input, an oversized or unsupported file, a missing
// attachment service), and a cancelled call. Each of those but the media read
// settles without a `media` card, and the row falls back to its text body.

import type { Context } from '@deepseek-ai/cordis'
import { toolFileInject } from '../file-menu.ts'
import { mediaCardModel } from '../models/media-card-model.ts'
import { readFamilyRow, type ReadFamilyRowProps } from './read-family-row.tsx'
import { CONVERSATION_NS as NS } from '../../locale.ts'

/**
 * read_media row: the read-family chrome with the read media file as the row's
 * collapsed-by-default card body.
 */
export function ReadMediaRow(props: ReadFamilyRowProps) {
  const { block } = props
  const { getTriggerProps } = props.useContextMenu()
  return readFamilyRow(props, { media: mediaCardModel(block) }, getTriggerProps)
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
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({
        name: 'tool.call.toolview',
        key: 'read_media',
        locale: NS,
        inject: toolFileInject(ctx),
      }, ReadMediaRow))
  },
}
