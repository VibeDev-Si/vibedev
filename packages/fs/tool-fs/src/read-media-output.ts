/** Structured results and source-time labels shared by native and program media reads. @module */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { InferValue } from '@deepseek-ai/dsh-tools'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const nullableInteger = { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] } as const
const path = { ...text, description: 'Canonical absolute path in the filesystem execution world.' } as const
const file = {
  type: 'object', additionalProperties: false, required: true,
  properties: {
    attachmentId: text, name: text, bytes: integer, mediaType: text,
    kind: { ...text, enum: ['audio', 'video'] },
  },
} as const

/** The original path-only result, with exactly the same fields for program callers. */
export const WHOLE_MEDIA_SCHEMA = { type: 'object', additionalProperties: false, properties: { path, file } } as const

/** All time coordinates refer to the original playback axis. End times are exclusive. */
export const RANGE_MEDIA_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    mode: { ...text, const: 'ranges' }, path, source_version: text, source_duration_ms: integer,
    clips: {
      type: 'array', required: true,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          range_index: integer, requested_start_ms: integer, requested_end_ms: integer,
          actual_start_ms: integer, actual_end_ms: integer, video_start_ms: integer, video_end_ms: integer,
          audio_start_ms: nullableInteger, audio_end_ms: nullableInteger,
          video_stream: integer, audio_stream: nullableInteger, width: integer, height: integer,
          processing: text, file,
        },
      },
    },
  },
} as const

/** Structured result of a whole-file read. */
export type MediaReadValue = InferValue<typeof WHOLE_MEDIA_SCHEMA>
/** Structured result of a source-range read. */
export type RangeReadValue = InferValue<typeof RANGE_MEDIA_SCHEMA>

/**
 * Recover the durable reference from a structured whole-file or clip result.
 * @param file - the tool's validated file metadata.
 * @returns the reference accepted by file blocks and the attachment store.
 */
export function mediaRefFromValue(file: MediaReadValue['file']): FileAttachmentRef {
  return { attachmentId: brandString<AttachmentId>(file.attachmentId), name: file.name, bytes: file.bytes }
}

/**
 * Pair each requested occurrence, including repeated intervals, with its original time and its saved file.
 * @param value - prepared clips in the caller's order.
 * @returns alternating text and file blocks, also used in deferred program context.
 */
export function rangeReadContent(value: RangeReadValue): ContentBlock[] {
  return value.clips.flatMap((clip): ContentBlock[] => {
    const audio = clip.audio_stream === null ? 'no audio track' : `audio stream ${clip.audio_stream}, ${clip.audio_start_ms}–${clip.audio_end_ms} ms`
    return [
      { type: 'text', text: `Prepared clip ${clip.range_index} · source ${clip.requested_start_ms}–${clip.requested_end_ms} ms · ${clip.file.name}\n`
        + `From ${JSON.stringify(value.path)} (version ${JSON.stringify(value.source_version)}, duration ${value.source_duration_ms} ms). `
        + `Video stream ${clip.video_stream}, ${clip.actual_start_ms}–${clip.actual_end_ms} ms, ${clip.width}×${clip.height}, ${audio}. `
        + `${clip.processing} (${clip.file.mediaType}, ${clip.file.bytes} bytes).` },
      { type: 'file', attachment: mediaRefFromValue(clip.file) },
    ]
  })
}
