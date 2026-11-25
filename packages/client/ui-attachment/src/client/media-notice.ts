/**
 * Composer-side notice for an attached audio or video file the model will see
 * only as its name and path. Decided from the file name and size alone, with no
 * model information, so it never blocks sending: the Host still attaches the
 * file and the model route decides what it receives.
 * @module
 */

/** Why a draft media file will reach the model as a reference only. */
export type MediaAttachmentNotice = 'unsupported-format' | 'too-large'

/**
 * Raw-byte ceiling for one audio or video file shown to the model (14 MiB).
 * Hand-written mirror of `NATIVE_FILE_MAX_BYTES` in `@deepseek-ai/dsh-llm`:
 * client feature plugins must not import Host values.
 */
export const MEDIA_ATTACHMENT_MAX_BYTES = 14 * 1024 * 1024

/**
 * Extensions the model route classifies as audio or video, mapped to whether
 * the format is on the inline media allowlist (plan `native-media-p1` §5,
 * `GEMINI_INLINE_MEDIA_TYPES`). Hand-written mirror of `fileMediaKind` in
 * `@deepseek-ai/dsh-llm` and of the extension media types in
 * `@deepseek-ai/dsh-attachment/file-media-type`; a change there must be made
 * here too. `false` marks a recognized container the model is never sent
 * (mkv, m4a, opus, amr, wma).
 */
const MEDIA_EXTENSIONS: ReadonlyMap<string, boolean> = new Map([
  // Video: mp4/m4v → video/mp4, mov → video/quicktime, webm, avi, mpeg/mpg, 3gp, flv, wmv.
  ['mp4', true], ['m4v', true], ['mov', true], ['webm', true], ['avi', true], ['mpeg', true], ['mpg', true],
  ['3gp', true], ['flv', true], ['wmv', true], ['mkv', false],
  // Audio: mp3 → audio/mpeg, wav, aac, flac, ogg/oga, aiff/aif.
  ['mp3', true], ['wav', true], ['aac', true], ['flac', true], ['ogg', true], ['oga', true], ['aiff', true],
  ['aif', true], ['m4a', false], ['opus', false], ['amr', false], ['wma', false],
])

/**
 * Decide whether an attached file needs the reference-only notice.
 *
 * Only audio and video files are considered; any other file (a document, an
 * archive) gets none. A format off the allowlist takes precedence over size:
 * converting to MP4 or MP3 is the way out for both.
 * @param name - browser file name; only its last extension is read.
 * @param bytes - file size in bytes.
 * @returns the notice to show, or null when the model can see the file.
 */
export function mediaAttachmentNotice(name: string, bytes: number): MediaAttachmentNotice | null {
  const extension = /\.([a-z0-9]+)$/iu.exec(name)?.[1]?.toLowerCase()
  if (extension === undefined) return null
  const allowed = MEDIA_EXTENSIONS.get(extension)
  if (allowed === undefined) return null
  if (!allowed) return 'unsupported-format'
  return bytes > MEDIA_ATTACHMENT_MAX_BYTES ? 'too-large' : null
}
