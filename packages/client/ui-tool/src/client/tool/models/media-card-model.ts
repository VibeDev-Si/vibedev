/** Pure media-card derivation for a settled `read_media` result. @module */
import type { AttachmentId, FileAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type { ToolCallBlock } from './tool-call-model.ts'
import { parsedToolCall } from './raw-tool-call.ts'
import { detailRecord, nonempty } from './detail-model-shared.ts'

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
  /** Original playback times and processing facts for a prepared clip. */
  readonly clip?: MediaCardClip
}

/** Coverage on the original playback timeline, in milliseconds with an exclusive end. */
export interface SourceSpan { readonly start: number; readonly end: number }

/** Recorded source coordinates, selected streams and output properties of one clip. */
export interface MediaCardClip {
  readonly index: number
  readonly requested: SourceSpan
  readonly actual: SourceSpan
  readonly video: SourceSpan & { readonly stream: number }
  readonly audio: (SourceSpan & { readonly stream: number }) | null
  readonly width: number
  readonly height: number
  readonly processing: string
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
  /** Duration of the source of a range read, in milliseconds. */
  readonly sourceDurationMs?: number
  /**
   * Text blocks other than the model-facing envelope (for example, text a
   * post-execute hook appended), joined in order; null when there are none.
   */
  readonly extraText: string | null
}

/**
 * The envelope `read_media` writes before its file block
 * (`formatMediaReadOutput` in `@deepseek-ai/dsh-tool-fs/src/read-media.ts`):
 * `Read <kind> "<name>" (<mediaType>, <size>) from <path>.` Older results
 * append a promise about the rest of the turn. Only the kind and media type
 * are read from it — the name and size come from the reference, and the path
 * from the persisted metadata. A client plugin cannot import that Host
 * function, so `media-card.client.spec.tsx` runs this pattern over its real
 * output for every inline media type; change both together.
 */
const MEDIA_TYPE = '[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*'
const MEDIA_ENVELOPE = new RegExp(
  `^Read (audio|video) "[^\\n]*" \\((${MEDIA_TYPE}), [^\\n]*\\) from [^\\n]+\\.$`,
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
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0) return null
  return { attachmentId: attachmentId as AttachmentId, name, bytes }
}

function natural(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function sourceSpan(start: unknown, end: unknown, duration: number): SourceSpan | null {
  return natural(start) && natural(end) && start < end && end <= duration ? { start, end } : null
}

/** Match metadata to the returned occurrence, including labels that share the same stored bytes. */
function rangeFile(
  value: unknown, attachment: FileAttachmentRef, index: number, duration: number,
): (MediaCardFile & { clip: MediaCardClip }) | null {
  if (!detailRecord(value) || !detailRecord(value.file)) return null
  const file = value.file
  if (file.attachmentId !== attachment.attachmentId || file.name !== attachment.name || file.bytes !== attachment.bytes
    || file.kind !== 'video' || !nonempty(file.mediaType) || !file.mediaType.startsWith('video/')) return null
  const requested = sourceSpan(value.requested_start_ms, value.requested_end_ms, duration)
  const actual = sourceSpan(value.actual_start_ms, value.actual_end_ms, duration)
  const video = sourceSpan(value.video_start_ms, value.video_end_ms, duration)
  if (value.range_index !== index || requested === null || actual === null || video === null
    || !natural(value.video_stream) || !natural(value.width) || value.width === 0
    || !natural(value.height) || value.height === 0 || !nonempty(value.processing)) return null
  let audio: MediaCardClip['audio'] = null
  if (value.audio_stream !== null || value.audio_start_ms !== null || value.audio_end_ms !== null) {
    const span = sourceSpan(value.audio_start_ms, value.audio_end_ms, duration)
    if (span === null || !natural(value.audio_stream)) return null
    audio = { ...span, stream: value.audio_stream }
  }
  return { attachment, kind: 'video', mediaType: file.mediaType, clip: {
    index, requested, actual, video: { ...video, stream: value.video_stream }, audio,
    width: value.width, height: value.height, processing: value.processing,
  } }
}

/**
 * Derive a settled media card for a `read_media` result.
 *
 * Result-side only, like the image card: a running call has no content. The
 * card renders only text and `file` blocks; any other block (a hook-appended
 * image, reasoning, an extension type) declines the whole card to the generic
 * form so nothing is silently hidden. A root call needs its persisted path;
 * an older nested whole-file read without metadata uses its `file_path`.
 * @param block - running or settled Tool block.
 * @returns the media-card props, or null for the generic path.
 */
export function mediaCardModel(block: ToolCallBlock): MediaCardModel | null {
  if (!('kind' in block) || block.isError) return null
  const call = parsedToolCall(block)
  if (call?.name !== 'read_media') return null
  const { file_path: filePath } = call.args
  if (typeof filePath !== 'string' || filePath.trim() === '') return null
  const rangeMeta = detailRecord(block.meta) && block.meta.mode === 'ranges' ? block.meta : null
  const path = mediaMetaPath(block.meta) ?? (block.parentCallId !== undefined && rangeMeta === null ? filePath : null)
  if (path === null) return null
  const envelopes: { kind: MediaCardKind; mediaType: string }[] = []
  const text: string[] = []
  const refs: FileAttachmentRef[] = []
  for (const part of block.content as readonly unknown[]) {
    if (typeof part !== 'object' || part === null) return null
    const { type, text: body, attachment } = part as { type?: unknown; text?: unknown; attachment?: unknown }
    if (type === 'text') {
      if (typeof body !== 'string') return null
      const match = rangeMeta === null ? MEDIA_ENVELOPE.exec(body) : null
      if (match === null) text.push(body)
      else envelopes.push({ kind: match[1] as MediaCardKind, mediaType: match[2] as string })
    } else if (type === 'file') {
      const ref = fileReference(attachment)
      if (ref === null) return null
      refs.push(ref)
    } else {
      return null
    }
  }
  if (rangeMeta !== null) {
    const { clips, source_duration_ms: duration, source_version: version } = rangeMeta
    if (!Array.isArray(clips) || refs.length === 0 || clips.length !== refs.length
      || !natural(duration) || duration === 0 || !nonempty(version)) return null
    const files: MediaCardFile[] = []
    const labels = new Set<string>()
    for (const [index, attachment] of refs.entries()) {
      const file = rangeFile(clips[index], attachment, index + 1, duration)
      if (!file) return null
      const { requested } = file.clip
      labels.add(`Prepared clip ${index + 1} · source ${requested.start}–${requested.end} ms · ${attachment.name}`)
      files.push(file)
    }
    const sourcePrefix = `From ${JSON.stringify(path)} (version ${JSON.stringify(version)}, duration ${duration} ms). `
    const extra = text.flatMap((body) => {
      const [label, facts, ...trailing] = body.split('\n')
      if (label === undefined || !facts?.startsWith(sourcePrefix) || !labels.delete(label)) return [body]
      return trailing.length === 0 ? [] : [trailing.join('\n')]
    })
    return { path, files, sourceDurationMs: duration, extraText: extra.length > 0 ? extra.join('\n') : null }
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
  return { path, files, extraText: text.length > 0 ? text.join('\n') : null }
}
