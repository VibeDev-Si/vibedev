/**
 * Composer notices for files eligible for whole-video delivery or limited to a reference.
 * The host decides what to send after selecting the route.
 * @module
 */

/** What a sender needs to know before sharing the file. */
export type MediaAttachmentNotice = 'unsupported-format' | 'too-large' | 'whole-video'

/** Default route ceiling. The selected adapter may support larger uploads. */
export const MEDIA_ATTACHMENT_MAX_BYTES = 14 * 1024 * 1024

/** Largest file eligible for any bundled route. Smaller per-route limits still apply.
 * @param name - attachment display name.
 * @returns raw-byte ceiling for the display name's extension.
 */
export function mediaAttachmentLimit(name: string): number {
  if (/\.(?:mp4|m4v|mov|webm|mkv)$/iu.test(name)) return 32 * 1024 * 1024
  if (/\.(?:mp3|wav|m4a|ogg|oga|opus|aac|flac)$/iu.test(name)) return 25 * 1024 * 1024
  return MEDIA_ATTACHMENT_MAX_BYTES
}

/** Known extensions. A false entry always receives a conversion hint. */
const MEDIA_EXTENSIONS = new Map<string, 'video' | 'audio' | false>([
  // Video: mp4/m4v → video/mp4, mov → video/quicktime, mkv → video/x-matroska, webm, avi, mpeg/mpg, 3gp, flv, wmv.
  ['mp4', 'video'], ['m4v', 'video'], ['mov', 'video'], ['webm', 'video'], ['avi', 'video'], ['mpeg', 'video'], ['mpg', 'video'],
  ['3gp', 'video'], ['flv', 'video'], ['wmv', 'video'], ['mkv', 'video'],
  // Audio: mp3 → audio/mpeg, wav, aac, flac, ogg/oga, aiff/aif.
  ['mp3', 'audio'], ['wav', 'audio'], ['aac', 'audio'], ['flac', 'audio'], ['ogg', 'audio'], ['oga', 'audio'], ['aiff', 'audio'],
  ['aif', 'audio'], ['m4a', 'audio'], ['opus', 'audio'], ['amr', false], ['wma', false],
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
  if (bytes > mediaAttachmentLimit(name)) return 'too-large'
  return allowed === 'video' ? 'whole-video' : null
}
