/**
 * Composer notices for files eligible for whole-video delivery or limited to a reference.
 * The host decides what to send after selecting the route.
 * @module
 */

/** What a sender needs to know before sharing the file. */
export type MediaAttachmentNotice = 'unsupported-format' | 'too-large' | 'whole-video'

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
const MEDIA_EXTENSIONS = new Map<string, 'video' | 'audio' | false>([
  // Video: mp4/m4v → video/mp4, mov → video/quicktime, webm, avi, mpeg/mpg, 3gp, flv, wmv.
  ['mp4', 'video'], ['m4v', 'video'], ['mov', 'video'], ['webm', 'video'], ['avi', 'video'], ['mpeg', 'video'], ['mpg', 'video'],
  ['3gp', 'video'], ['flv', 'video'], ['wmv', 'video'], ['mkv', false],
  // Audio: mp3 → audio/mpeg, wav, aac, flac, ogg/oga, aiff/aif.
  ['mp3', 'audio'], ['wav', 'audio'], ['aac', 'audio'], ['flac', 'audio'], ['ogg', 'audio'], ['oga', 'audio'], ['aiff', 'audio'],
  ['aif', 'audio'], ['m4a', false], ['opus', false], ['amr', false], ['wma', false],
])

/**
 * Choose the attachment notice from its last extension and raw size.
 *
 * Only audio and video files are considered; any other file (a document, an
 * archive) gets none. A format off the allowlist takes precedence over size:
 * converting to MP4 or MP3 is the way out for both.
 * @param name - browser file name; only its last extension is read.
 * @param bytes - file size in bytes.
 * @returns the notice to show, or null for an ordinary file or eligible audio file.
 */
export function mediaAttachmentNotice(name: string, bytes: number): MediaAttachmentNotice | null {
  const extension = /\.([a-z0-9]+)$/iu.exec(name)?.[1]?.toLowerCase()
  if (extension === undefined) return null
  const allowed = MEDIA_EXTENSIONS.get(extension)
  if (allowed === undefined) return null
  if (!allowed) return 'unsupported-format'
  if (bytes > MEDIA_ATTACHMENT_MAX_BYTES) return 'too-large'
  return allowed === 'video' ? 'whole-video' : null
}
