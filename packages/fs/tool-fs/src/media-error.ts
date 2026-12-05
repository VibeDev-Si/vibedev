/** Typed `read_media` failures. @module @deepseek-ai/dsh-tool-fs/src/media-error */

import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * Failures `read_media` reports for whole-file or source-range operations:
 *
 * - `MODEL_DOES_NOT_SUPPORT_MEDIA`: the calling route does not declare the audio or video input the file needs;
 *   switch to a model that does.
 * - `MEDIA_UNSUPPORTED_FORMAT`: the extension or the identified container is not audio/video the model can be shown;
 *   convert the file to MP4 or MP3.
 * - `MEDIA_TOO_LARGE`: the file exceeds the 14 MiB limit for audio/video shown to the model; use a shorter or more
 *   compressed clip.
 * - `MEDIA_RANGE_UNAVAILABLE`: the host, route or configured processor cannot prepare or deliver a range.
 * - `MEDIA_RANGE_FILM_NOT_INSTALLED`: an available compatible Film installation can provide the missing processor.
 * - `MEDIA_SOURCE_CHANGED`: the source no longer matches the authorized version.
 * - `MEDIA_RANGE_UNSUPPORTED`: the processor cannot verify this input's timing, streams or encoding.
 * - `MEDIA_PREVIEW_LIMIT`: source, output, processing time or workspace staging exceeded its limit.
 *
 * Failures the attachment store classifies keep their `AttachmentError` codes.
 */
export const MEDIA_INPUT_ERROR_CODES = [
  'MODEL_DOES_NOT_SUPPORT_MEDIA',
  'MEDIA_UNSUPPORTED_FORMAT',
  'MEDIA_TOO_LARGE',
  'MEDIA_RANGE_UNAVAILABLE',
  'MEDIA_RANGE_FILM_NOT_INSTALLED',
  'MEDIA_SOURCE_CHANGED',
  'MEDIA_RANGE_UNSUPPORTED',
  'MEDIA_PREVIEW_LIMIT',
] as const

/** One `read_media` failure code. */
export type MediaInputErrorCode = typeof MEDIA_INPUT_ERROR_CODES[number]

/** Typed `read_media` failure; `code` is one of {@link MEDIA_INPUT_ERROR_CODES}. */
export class MediaInputError extends HarnessError {
  override readonly code: MediaInputErrorCode

  /**
   * @param message - model-facing refusal naming the path and the safe next step.
   * @param code - stable failure code.
   * @param options - standard `cause` chaining.
   */
  constructor(message: string, code: MediaInputErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'MediaInputError'
    this.code = code
  }
}
