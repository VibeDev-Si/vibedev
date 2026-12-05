/** Only the decoder is scripted. It consumes the version-bound source and returns distinct MP4 signatures per interval. */
import { vi } from 'vitest'
import type { MediaRangePreviewRequest, MediaRangeResult } from '../src/media-range-preview.ts'

export function previewFixture() {
  const prepareRanges = vi.fn(async (request: MediaRangePreviewRequest): Promise<MediaRangeResult> => {
    let copied = 0
    for await (const chunk of request.source.read(request.signal)) copied += chunk.byteLength
    if (copied !== request.source.bytes) throw new Error('source length mismatch')
    return {
      sourceDurationMs: 180_000,
      clips: request.ranges.map(({ startMs, endMs }) => ({
        data: Buffer.concat([Buffer.from('\0\0\0\x18ftypisom\0\0\0\0', 'latin1'), Buffer.from(`${startMs}/${endMs}`)]),
        actualStartMs: startMs, actualEndMs: endMs,
        videoStream: 2, audioStream: 3, audioStartMs: startMs, audioEndMs: endMs,
        width: 96, height: 64, processing: 'Re-encoded H.264 and AAC, primary streams only.',
      })),
    }
  })
  return { version: 1 as const, profileId: 'test encoder v1', prepareRanges }
}
