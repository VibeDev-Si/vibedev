/** Optional local video preview provider used by `read_media`. @module */

declare module '@deepseek-ai/cordis' {
  interface Context {
    mediaRangePreview: MediaRangePreview
  }
}

/** Half-open interval on the source playback timeline, in milliseconds. */
export interface MediaTimeRange {
  readonly startMs: number
  readonly endMs: number
}

/** The source is bound to the caller's filesystem, permission and captured version. */
export interface MediaRangePreviewRequest {
  readonly source: {
    readonly bytes: number
    /** @param signal - cancellation for the bounded read of the original file. */
    read(signal: AbortSignal): AsyncIterable<Uint8Array>
  }
  readonly ranges: readonly MediaTimeRange[]
  /** Inclusive byte ceiling for each independently decodable MP4. */
  readonly maxBytes: number
  readonly signal: AbortSignal
}

/** One prepared H.264 MP4 and its measured source timing and chosen streams. */
export interface PreparedMediaClip {
  readonly data: Uint8Array
  readonly actualStartMs: number
  readonly actualEndMs: number
  readonly width: number
  readonly height: number
  readonly videoStream: number
  readonly audioStream: number | null
  readonly audioStartMs: number | null
  readonly audioEndMs: number | null
  readonly processing: string
}

/** Results follow the input range order and all refer to the same source revision. */
export interface MediaRangeResult {
  readonly sourceDurationMs: number
  readonly clips: readonly PreparedMediaClip[]
}

/** Film owns the decoder, its configuration, and its running processes. */
export interface MediaRangePreview {
  readonly version: 1
  /** Changes when the processing policy changes. Used to distinguish cached previews. */
  readonly profileId: string
  /**
   * Prepare all requested intervals locally. Settles after owned process and temporary-file cleanup.
   * @param request - authorized source stream, ordered intervals, output ceiling and cancellation.
   * @returns validated clips and the duration in the source playback timeline.
   */
  prepareRanges(request: MediaRangePreviewRequest): Promise<MediaRangeResult>
}

/** Local preparation limits before the route's own file-delivery policy applies. */
export interface MediaRangeOptions {
  readonly enabled: boolean
  readonly maxSourceBytes: number
  readonly cacheEntries: number
  readonly maxRanges: number
  readonly maxTotalMs: number
}

/** Defaults for one local source, one tool call, and one session's cache of prepared references. */
export const DEFAULT_MEDIA_RANGE_OPTIONS: MediaRangeOptions = Object.freeze({
  enabled: true,
  maxSourceBytes: 2 * 1024 ** 3,
  cacheEntries: 32,
  maxRanges: 4,
  maxTotalMs: 120_000,
})
