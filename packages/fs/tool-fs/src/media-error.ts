/** Typed `read_media` failures. @module @deepseek-ai/dsh-tool-fs/src/media-error */

import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * Every `read_media` failure the tool classifies itself, before the attachment store sees the bytes:
 *
 * - `MODEL_DOES_NOT_SUPPORT_MEDIA`: the calling route does not declare the audio or video input the file needs;
 *   switch to a model that does.
 * - `MEDIA_UNSUPPORTED_FORMAT`: the extension or the identified container is not audio/video the model can be shown;
 *   convert the file to MP4 or MP3.
 * - `MEDIA_TOO_LARGE`: the file exceeds the 14 MiB limit for audio/video shown to the model; use a shorter or more
 *   compressed clip.
 *
 * Failures the attachment store classifies keep their `AttachmentError` codes.
 */
export const MEDIA_INPUT_ERROR_CODES = [
  'MODEL_DOES_NOT_SUPPORT_MEDIA',
  'MEDIA_UNSUPPORTED_FORMAT',
  'MEDIA_TOO_LARGE',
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
