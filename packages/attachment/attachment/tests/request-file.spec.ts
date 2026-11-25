import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import AttachmentStore, {
  type AttachmentId,
  type FileAttachmentRef,
  fileMediaTypeFromName,
  type ImageAttachmentRef,
  type SaveImageAttachment,
  sniffFileMediaType,
  type StoredImageAttachment,
} from '../src/index.ts'

const LIMITS = {
  maxImageBytes: 1,
  maxImagesPerMessage: 1,
  maxMessageImageBytes: 1,
  maxImagePixels: 1,
  maxImageDimension: 1,
  mediaTypes: ['image/png'] as const,
}

/** A provider that only streams verbatim files, as every file-backed store does; readFileRequest stays the base class's. */
class StreamingFileStore extends AttachmentStore {
  readonly imageLimits = LIMITS
  /** Number of chunks the stream has handed out. */
  pulled = 0
  /** Number of stream reads started. */
  opened = 0

  constructor(ctx: Context, private readonly chunks: readonly Uint8Array[]) {
    super(ctx)
  }

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.reject(new Error('not used'))
  }

  saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new Error('not used'))
  }

  readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return Promise.reject(new Error('not used'))
  }

  override async *readFileStream(_ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    this.opened++
    for (const chunk of this.chunks) {
      signal?.throwIfAborted()
      this.pulled++
      yield chunk
    }
  }
}

function fileRef(name: string, bytes: number): FileAttachmentRef {
  return { attachmentId: brandString<AttachmentId>(`sha256:${'ef'.repeat(32)}`), name, bytes }
}

function ascii(text: string): number[] {
  return Array.from({ length: text.length }, (_, index) => text.charCodeAt(index))
}

/** An MP4 header: box size, `ftyp`, major brand `isom`. */
const MP4 = Uint8Array.of(0, 0, 0, 0x18, ...ascii('ftypisom'), 0, 0, 2, 0)

describe('AttachmentStore.readFileRequest', () => {
  it('refuses a file whose recorded size exceeds the target without opening the stream', async () => {
    const store = new StreamingFileStore(new Context(), [MP4])
    await expect(store.readFileRequest(fileRef('clip.mp4', MP4.byteLength), { maxBytes: MP4.byteLength - 1 }))
      .rejects.toMatchObject({ name: 'AttachmentError', code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
    await expect(store.readFileRequest(fileRef('clip.mp4', 1), { maxBytes: -1 }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
    expect(store.opened).toBe(0)
    expect(store.pulled).toBe(0)
  })

  it('reads the chunks into one exact copy with the sniffed media type', async () => {
    const store = new StreamingFileStore(new Context(), [MP4.subarray(0, 5), MP4.subarray(5)])
    const ref = fileRef('clip.bin', MP4.byteLength)
    const request = await store.readFileRequest(ref, { maxBytes: MP4.byteLength })
    expect(request).toEqual({ attachment: ref, data: MP4, mediaType: 'video/mp4', bytes: MP4.byteLength })
    expect(request.data).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(request.data)).toBe(false)
  })

  it('refuses a sniffed media type outside the target\'s mediaTypes with the existing projection code', async () => {
    const ref = fileRef('clip.mkv', MP4.byteLength)
    const accepted = await new StreamingFileStore(new Context(), [MP4])
      .readFileRequest(ref, { maxBytes: MP4.byteLength, mediaTypes: ['video/mp4', 'audio/mpeg'] })
    // The sniffed bytes decide, not the name.
    expect(accepted.mediaType).toBe('video/mp4')
    await expect(new StreamingFileStore(new Context(), [MP4])
      .readFileRequest(fileRef('clip.mp4', MP4.byteLength), { maxBytes: MP4.byteLength, mediaTypes: ['video/quicktime'] }))
      .rejects.toMatchObject({ name: 'AttachmentError', code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
    await expect(new StreamingFileStore(new Context(), [MP4])
      .readFileRequest(fileRef('clip.mp4', MP4.byteLength), { maxBytes: MP4.byteLength, mediaTypes: [] }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
    // Omitted mediaTypes accepts any type, as before.
    const unknown = Uint8Array.of(1, 2, 3)
    await expect(new StreamingFileStore(new Context(), [unknown]).readFileRequest(fileRef('raw.bin', 3), { maxBytes: 3 }))
      .resolves.toMatchObject({ mediaType: 'application/octet-stream' })
  })

  it('stops reading once an understated reference exceeds the target, and rejects a length mismatch', async () => {
    const chunk = Uint8Array.of(1, 2, 3)
    const store = new StreamingFileStore(new Context(), [chunk, chunk, chunk])
    await expect(store.readFileRequest(fileRef('voice.mp3', 3), { maxBytes: 4 }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
    expect(store.pulled).toBe(2)
    await expect(new StreamingFileStore(new Context(), [chunk]).readFileRequest(fileRef('voice.mp3', 4), { maxBytes: 4 }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })
  })

  it('keeps the provider read failure and cancellation', async () => {
    class NoFiles extends StreamingFileStore {
      override readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
        return AttachmentStore.prototype.readFileStream.call(this, ref, signal)
      }
    }
    await expect(new NoFiles(new Context(), []).readFileRequest(fileRef('clip.mp4', 1), { maxBytes: 1 }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_FILES_UNSUPPORTED' })
    const controller = new AbortController()
    const reason = new Error('cancel request file')
    controller.abort(reason)
    await expect(new StreamingFileStore(new Context(), [MP4]).readFileRequest(fileRef('clip.mp4', MP4.byteLength), { maxBytes: 100 }, controller.signal))
      .rejects.toBe(reason)
  })
})

describe('sniffFileMediaType', () => {
  const riff = (format: string) => Uint8Array.of(...ascii('RIFF'), 0, 0, 0, 0, ...ascii(format))
  const ftyp = (brand: string) => Uint8Array.of(0, 0, 0, 0x18, ...ascii('ftyp'), ...ascii(brand))

  it.each([
    ['MP4', ftyp('isom'), 'x', 'video/mp4'],
    ['MP4 (mp42)', ftyp('mp42'), 'x', 'video/mp4'],
    ['QuickTime', ftyp('qt  '), 'x', 'video/quicktime'],
    ['M4A', ftyp('M4A '), 'x', 'audio/mp4'],
    ['3GP', ftyp('3gp5'), 'x', 'video/3gpp'],
    ['WebM', Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3), 'clip.webm', 'video/webm'],
    ['Matroska', Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3), 'clip.MKV', 'video/x-matroska'],
    ['AVI', riff('AVI '), 'x', 'video/x-msvideo'],
    ['WAV', riff('WAVE'), 'x', 'audio/wav'],
    ['WebP', riff('WEBP'), 'x', 'image/webp'],
    ['Ogg', Uint8Array.of(...ascii('OggS')), 'x', 'audio/ogg'],
    ['Opus in Ogg', Uint8Array.of(...ascii('OggS')), 'voice.opus', 'audio/opus'],
    ['FLAC', Uint8Array.of(...ascii('fLaC')), 'x', 'audio/flac'],
    ['AIFF', Uint8Array.of(...ascii('FORM'), 0, 0, 0, 0, ...ascii('AIFF')), 'x', 'audio/aiff'],
    ['MP3 with ID3', Uint8Array.of(...ascii('ID3'), 4, 0), 'x', 'audio/mpeg'],
    ['MP3 frame', Uint8Array.of(0xff, 0xfb, 0x90, 0x00), 'x', 'audio/mpeg'],
    ['ADTS AAC', Uint8Array.of(0xff, 0xf1, 0x50, 0x80), 'x', 'audio/aac'],
    ['PNG', Uint8Array.of(0x89, ...ascii('PNG'), 0x0d, 0x0a, 0x1a, 0x0a), 'x', 'image/png'],
    ['JPEG', Uint8Array.of(0xff, 0xd8, 0xff, 0xe0), 'x', 'image/jpeg'],
    ['GIF', Uint8Array.of(...ascii('GIF89a')), 'x', 'image/gif'],
  ])('identifies %s from its leading bytes', (_label, data, name, expected) => {
    expect(sniffFileMediaType(data, name)).toBe(expected)
  })

  it('falls back to the name extension, then to application/octet-stream', () => {
    expect(sniffFileMediaType(Uint8Array.of(0, 1, 2), 'raw.mp3')).toBe('audio/mpeg')
    expect(sniffFileMediaType(new Uint8Array(0), 'clip.MOV')).toBe('video/quicktime')
    expect(sniffFileMediaType(Uint8Array.of(0, 1, 2), 'notes.txt')).toBe('application/octet-stream')
    expect(sniffFileMediaType(Uint8Array.of(0, 1, 2), 'no-extension')).toBe('application/octet-stream')
    expect(fileMediaTypeFromName('a.m4a')).toBe('audio/mp4')
    expect(fileMediaTypeFromName('a.unknown')).toBeUndefined()
  })
})
