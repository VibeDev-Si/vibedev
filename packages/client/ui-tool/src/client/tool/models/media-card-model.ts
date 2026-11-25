/** Pure media-card derivation for a settled `read_media` result. @module */
import type { AttachmentId, FileAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type { ToolCallBlock } from './tool-call-model.ts'
import { parsedToolCall } from './raw-tool-call.ts'

/** Media kind a `read_media` result carries. */
export type MediaCardKind = 'audio' | 'video'

/** One audio or video file a settled `read_media` call returned. */
export interface MediaCardFile {
  /** The durable verbatim file reference from the result's own `file` block. */
  readonly attachment: FileAttachmentRef
  readonly kind: MediaCardKind
  /**
   * The sniffed media type the tool's envelope reports (for example
   * `video/mp4`); null when no envelope names this file, in which case `kind`
   * comes from the name's extension.
   */
  readonly mediaType: string | null
}

/**
 * The media-card material one settled call contributes.
 *
 * The bytes are not here. A file reference records no media type and the
 * Client has no Gateway-authorized read for verbatim files (the Session
 * attachment endpoint serves images only), so the card presents the file's
 * facts — name, kind, media type, size, and the read path — rather than a
 * player. A later loader can add playback over the same model without
 * changing it.
 */
export interface MediaCardModel {
  /** The resolved path as recorded, unshortened; the row summary already shows the short form. */
  readonly path: string
  /** The media files this result returned, in result order. */
  readonly files: readonly MediaCardFile[]
  /**
   * Text blocks other than the model-facing envelope (for example, text a
   * post-execute hook appended), joined in order; null when there are none.
   */
  readonly extraText: string | null
}

/**
 * The envelope `read_media` writes before its file block
 * (`formatMediaReadOutput` in `@deepseek-ai/dsh-tool-fs/src/read-media.ts`):
 * `Read <kind> "<name>" (<mediaType>, <size>) from <path>; it is shown below
 * for the rest of this turn.` Matched by shape; only the kind and media type
 * are read from it — the name and size come from the reference, and the path
 * from the persisted metadata. A client plugin cannot import that Host
 * function, so `media-card.client.spec.tsx` runs this pattern over its real
 * output for every inline media type; change both together.
 */
const MEDIA_TYPE = '[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*'
const MEDIA_ENVELOPE = new RegExp(
  `^Read (audio|video) "[^\\n]*" \\((${MEDIA_TYPE}), [^\\n]*\\) from [^\\n]*; it is shown below for the rest of this turn\\.$`,
  'u',
)

/**
 * Extensions the model route classifies as video or audio. Hand-written mirror
 * of `fileMediaKind` in `@deepseek-ai/dsh-llm`: client feature plugins must
 * not import Host values, and this is only the fallback for a file no
 * envelope describes.
 */
const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'flv', 'wmv',
])
const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'aiff', 'aif', 'amr', 'wma',
])

/**
 * Media kind a display name's extension declares.
 * @param name - display filename.
 * @returns `'audio'`, `'video'`, or undefined for any other or missing extension.
 */
export function mediaKindFromName(name: string): MediaCardKind | undefined {
  const extension = /\.([a-z0-9]+)$/iu.exec(name)?.[1]?.toLowerCase()
  if (extension === undefined) return undefined
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio'
  return undefined
}

/** Narrowed persisted presentation metadata: the resolved display path only. */
function mediaMetaPath(meta: unknown): string | null {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return null
  const { path } = meta as Record<string, unknown>
  return typeof path === 'string' && path !== '' ? path : null
}

/**
 * Narrow one wire `file` block's reference. The id is checked for existence
 * only: it is opaque and provider-owned.
 * @param attachment - unvalidated reference.
 * @returns the rebuilt reference, or null when any field is malformed.
 */
function fileReference(attachment: unknown): FileAttachmentRef | null {
  if (typeof attachment !== 'object' || attachment === null || Array.isArray(attachment)) return null
  const { attachmentId, name, bytes } = attachment as Record<string, unknown>
  if (typeof attachmentId !== 'string' || attachmentId === '') return null
  if (typeof name !== 'string' || name === '') return null
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0) return null
  return { attachmentId: attachmentId as AttachmentId, name, bytes }
}

/**
 * Derive a settled media card for a `read_media` result.
 *
 * Result-side only, like the image card: a running call has no content. The
 * card renders only text and `file` blocks; any other block (a hook-appended
 * image, reasoning, an extension type) declines the whole card to the generic
 * form so nothing is silently hidden. A root call needs its persisted path;
 * a nested call (dispatched from `run_code`) persists none and falls back to
 * its own `file_path` argument.
 * @param block - running or settled Tool block.
 * @returns the media-card props, or null for the generic path.
 */
export function mediaCardModel(block: ToolCallBlock): MediaCardModel | null {
  if (!('kind' in block) || block.isError) return null
  const call = parsedToolCall(block)
  if (call?.name !== 'read_media') return null
  const { file_path: filePath } = call.args
  if (typeof filePath !== 'string' || filePath.trim() === '') return null
  const path = mediaMetaPath(block.meta) ?? (block.parentCallId !== undefined ? filePath : null)
  if (path === null) return null
  const envelopes: { kind: MediaCardKind; mediaType: string }[] = []
  const extra: string[] = []
  const refs: FileAttachmentRef[] = []
  for (const part of block.content as readonly unknown[]) {
    if (typeof part !== 'object' || part === null) return null
    const { type, text, attachment } = part as { type?: unknown; text?: unknown; attachment?: unknown }
    if (type === 'text') {
      if (typeof text !== 'string') return null
      const match = MEDIA_ENVELOPE.exec(text)
      if (match === null) extra.push(text)
      else envelopes.push({ kind: match[1] as MediaCardKind, mediaType: match[2] as string })
    } else if (type === 'file') {
      const ref = fileReference(attachment)
      if (ref === null) return null
      refs.push(ref)
    } else {
      return null
    }
  }
  // A result without the envelope or without a file is not a well-formed media read.
  if (envelopes.length === 0 || refs.length === 0) return null
  const files: MediaCardFile[] = []
  for (const [index, attachment] of refs.entries()) {
    const envelope = envelopes[index]
    const kind = envelope?.kind ?? mediaKindFromName(attachment.name)
    // A file block that is not audio or video is not this card's material.
    if (kind === undefined) return null
    files.push({ attachment, kind, mediaType: envelope?.mediaType ?? null })
  }
  return { path, files, extraText: extra.length > 0 ? extra.join('\n') : null }
}
