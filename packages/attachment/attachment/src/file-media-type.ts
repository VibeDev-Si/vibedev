/** Media-type identification for verbatim files. @module @deepseek-ai/dsh-attachment/file-media-type */

/** Fallback media type for bytes no signature or extension identifies. */
export const UNKNOWN_FILE_MEDIA_TYPE = 'application/octet-stream'

/**
 * Media types by lower-case filename extension (without the dot). Only the
 * audio and video containers a model route may accept natively, plus the
 * raster images the signature sniffer also recognizes.
 */
const EXTENSION_MEDIA_TYPES: Readonly<Record<string, string>> = {
  // Video containers.
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  '3gp': 'video/3gpp',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  // Audio containers.
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
  amr: 'audio/amr',
  wma: 'audio/x-ms-wma',
  // Raster images.
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

function ascii(data: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...data.subarray(start, start + length))
}

/**
 * Media type a display name's extension declares. Names carry no media type of
 * their own, so this is a claim, not a verification of the bytes.
 * @param name - sanitized display filename; only its last extension is read.
 * @returns the declared media type, or undefined for an unknown or absent extension.
 */
export function fileMediaTypeFromName(name: string): string | undefined {
  const extension = /\.([a-z0-9]+)$/iu.exec(name)?.[1]?.toLowerCase()
  return extension === undefined ? undefined : EXTENSION_MEDIA_TYPES[extension]
}

/**
 * Media type a file's leading bytes identify, falling back to its name's
 * extension. Recognizes the MP4/QuickTime/M4A family (`ftyp` box), Matroska
 * and WebM (EBML), RIFF WAVE and WebP, Ogg, MP3 (ID3 tag or MPEG frame sync),
 * ADTS AAC, FLAC, AIFF, PNG, JPEG, GIF, and BMP.
 * @param data - the file bytes; the first 16 suffice.
 * @param name - display filename, used for the extension fallback and to tell Matroska from WebM.
 * @returns the media type, or `application/octet-stream` when neither bytes nor name identify it.
 */
export function sniffFileMediaType(data: Uint8Array, name: string): string {
  if (data.length >= 12 && ascii(data, 4, 4) === 'ftyp') {
    const brand = ascii(data, 8, 4)
    if (brand === 'qt  ') return 'video/quicktime'
    if (brand === 'M4A ' || brand === 'M4B ' || brand === 'M4P ') return 'audio/mp4'
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return 'video/3gpp'
    return 'video/mp4'
  }
  if (data.length >= 12 && ascii(data, 0, 4) === 'RIFF') {
    const format = ascii(data, 8, 4)
    if (format === 'WAVE') return 'audio/wav'
    if (format === 'WEBP') return 'image/webp'
    if (format === 'AVI ') return 'video/x-msvideo'
  }
  if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return /\.mkv$/iu.test(name) ? 'video/x-matroska' : 'video/webm'
  }
  if (data.length >= 4 && ascii(data, 0, 4) === 'OggS') {
    return /\.opus$/iu.test(name) ? 'audio/opus' : 'audio/ogg'
  }
  if (data.length >= 4 && ascii(data, 0, 4) === 'fLaC') return 'audio/flac'
  if (data.length >= 12 && ascii(data, 0, 4) === 'FORM' && /^AIF[FC]$/u.test(ascii(data, 8, 4))) return 'audio/aiff'
  if (data.length >= 3 && ascii(data, 0, 3) === 'ID3') return 'audio/mpeg'
  if (data.length >= 2 && data[0] === 0xff) {
    const second = data[1] as number
    // ADTS AAC: 12-bit sync, layer bits 00.
    if ((second & 0xf6) === 0xf0) return 'audio/aac'
    // MPEG audio frame: 11-bit sync, a defined layer.
    if ((second & 0xe0) === 0xe0 && (second & 0x06) !== 0) return 'audio/mpeg'
  }
  if (data.length >= 8 && data[0] === 0x89 && ascii(data, 1, 3) === 'PNG') return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6 && ascii(data, 0, 4) === 'GIF8') return 'image/gif'
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp'
  return fileMediaTypeFromName(name) ?? UNKNOWN_FILE_MEDIA_TYPE
}
