/** Workspace video range validation, version-bound preparation and attachment publication. @module */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { AttachmentError, sniffFileMediaType } from '@deepseek-ai/dsh-attachment'
import type { AttachmentId, AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { FsError } from '@deepseek-ai/dsh-fs'
import { NATIVE_FILE_MAX_BYTES } from '@deepseek-ai/dsh-llm/native-files'
import { ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { MediaClipCache, CachedClip } from './media-clip-cache.ts'
import { MediaInputError } from './media-error.ts'
import { unavailableMediaRangeError } from './media-range-availability.ts'
import type { MediaRangeOptions, MediaRangePreview, MediaRangePreviewRequest, MediaRangeResult, MediaTimeRange, PreparedMediaClip } from './media-range-preview.ts'
import { mediaRefFromValue, type RangeReadValue } from './read-media-output.ts'
import { resolveRegularReadTarget } from './read-target.ts'
import type { CallFiles } from './exec-host.ts'

/**
 * Parameters offered on routes that can carry labelled source intervals.
 * @param options - the call's interval count and duration limits.
 * @returns tool parameter definitions for selecting and re-reading intervals.
 */
export function rangeParameters(options: MediaRangeOptions): {
  readonly ranges: {
    readonly type: 'array'
    readonly description: string
    readonly items: {
      readonly type: 'object'
      readonly additionalProperties: false
      readonly properties: Readonly<Record<'start_seconds' | 'end_seconds', {
        readonly type: 'number'
        readonly required: true
        readonly description: string
      }>>
    }
  }
  readonly expected_source_version: { readonly type: 'string'; readonly description: string }
} {
  return {
    ranges: {
      type: 'array', description: `1–${options.maxRanges} half-open intervals on one workspace video's original timeline, totaling at most ${options.maxTotalMs / 1000} seconds. Omit for a whole-file read.`,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          start_seconds: { type: 'number', required: true, description: 'Inclusive start in seconds, rounded to milliseconds.' },
          end_seconds: { type: 'number', required: true, description: 'Exclusive end in seconds, rounded to milliseconds.' },
        },
      },
    },
    expected_source_version: { type: 'string', description: 'With ranges only. Use a previous source_version to require the same original video.' },
  } as const
}

interface SecondsRange { start_seconds: number; end_seconds: number }

/**
 * Apply the time and work limits before route, filesystem, cache, or decoder access.
 * @param ranges - source intervals after JSON field validation.
 * @param options - inclusive count and total duration ceilings.
 * @returns ordered millisecond intervals. Repetitions count toward both limits.
 */
export function normalizeRanges(ranges: readonly SecondsRange[], options: MediaRangeOptions): MediaTimeRange[] {
  if (ranges.length < 1 || ranges.length > options.maxRanges) throw new ToolArgsError([`ranges must contain 1–${options.maxRanges} intervals`])
  let totalMs = 0
  return ranges.map(({ start_seconds: start, end_seconds: end }, i) => {
    const startMs = Math.round(start * 1000)
    const endMs = Math.round(end * 1000)
    if (start < 0 || end < 0 || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs <= startMs) {
      throw new ToolArgsError([`ranges[${i}] must have finite nonnegative endpoints and a positive length after rounding to milliseconds`])
    }
    totalMs += endMs - startMs
    if (totalMs > options.maxTotalMs) throw new ToolArgsError([`ranges[${i}] exceeds the ${options.maxTotalMs / 1000}-second total for this call`])
    return { startMs, endMs }
  })
}

const probe: FileAttachmentRef = { attachmentId: brandString<AttachmentId>(`sha256:${'0'.repeat(64)}`), name: 'clip.mp4', bytes: 0 }

/**
 * Inclusive output limit of an exact route that accepts labelled native MP4 clips.
 * @param ctx - context resolving the optional LLM runtime.
 * @param provider - provider of the routed request.
 * @param model - model of the routed request.
 * @param file - actual derived file, or a zero-byte MP4 capability probe before preparation.
 * @returns the effective single-file ceiling, or undefined when the route cannot carry this clip.
 */
export function rangeRouteLimit(ctx: Context, provider: string, model: string, file = probe): number | undefined {
  const target = ctx.get('llm')?.fileRequestTarget(provider, model, file)
  if (target?.supportsRangeLabels !== true || !Number.isSafeInteger(target.maxBytes) || target.maxBytes < 1) return undefined
  if (target.mediaTypes !== undefined && !target.mediaTypes.includes('video/mp4')) return undefined
  return Math.min(target.maxBytes, NATIVE_FILE_MAX_BYTES)
}

function sourceChanged(cause?: unknown): MediaInputError {
  return new MediaInputError('The source video changed. Use an already prepared clip or confirm the new source before choosing ranges again.', 'MEDIA_SOURCE_CHANGED', { cause })
}

function reportSourceError(error: unknown, signal: AbortSignal): never {
  signal.throwIfAborted()
  if (error instanceof FsError) {
    if (error.code === 'FS_STALE_VERSION' || error.code === 'FS_NOT_FOUND' || error.code === 'FS_NOT_REGULAR_FILE') throw sourceChanged(error)
    if (error.code === 'FS_TOO_LARGE') throw new MediaInputError('The original exceeds the configured source byte limit. Provide a smaller source.', 'MEDIA_PREVIEW_LIMIT', { cause: error })
  }
  throw error
}

interface RangeEntry extends MediaTimeRange { key: string; name: string }

/** A shared job may cover another caller's ordering. Keep source times until the caller assigns its own index. */
class IntervalError extends HarnessError {
  constructor(readonly range: MediaTimeRange, override readonly code: 'INVALID_ARGS' | 'MEDIA_PREVIEW_LIMIT' | 'MEDIA_RANGE_UNSUPPORTED', message: string, options?: ErrorOptions) {
    super(message, code, options)
  }
}

function checkDuration(range: MediaTimeRange, durationMs: number): void {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new IntervalError(range, 'MEDIA_RANGE_UNSUPPORTED', 'The source has no reliable playback duration.')
  if (range.endMs > durationMs) throw new IntervalError(range, 'INVALID_ARGS', `The source ends at ${durationMs} ms. Choose an interval within its duration.`)
}

/** Validate the produced file and source sample measurements before publishing any item in the batch. */
function checkClip(entry: RangeEntry, clip: PreparedMediaClip, durationMs: number, maxBytes: number): void {
  if (clip.data.byteLength > maxBytes) throw new IntervalError(entry, 'MEDIA_PREVIEW_LIMIT', `The prepared clip exceeds ${maxBytes} bytes. Choose a shorter interval.`)
  if (sniffFileMediaType(clip.data, '') !== 'video/mp4') throw new IntervalError(entry, 'MEDIA_RANGE_UNSUPPORTED', 'The prepared clip has no MP4 video signature.')
  const interval = (start: number, end: number) =>
    Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && start < end && end <= durationMs
  if (!interval(clip.actualStartMs, clip.actualEndMs) || clip.actualEndMs <= entry.startMs || clip.actualStartMs >= entry.endMs
    || !Number.isSafeInteger(clip.width) || clip.width <= 0 || !Number.isSafeInteger(clip.height) || clip.height <= 0
    || !Number.isSafeInteger(clip.videoStream) || clip.videoStream < 0 || !clip.processing.trim()) {
    throw new IntervalError(entry, 'MEDIA_RANGE_UNSUPPORTED', 'The prepared clip has no reliable source video coverage or processing details.')
  }
  const invalidAudio = clip.audioStream === null
    ? clip.audioStartMs !== null || clip.audioEndMs !== null
    : !Number.isSafeInteger(clip.audioStream)
      || clip.audioStream < 0
      || clip.audioStream === clip.videoStream
      || clip.audioStartMs === null
      || clip.audioEndMs === null
      || !interval(clip.audioStartMs, clip.audioEndMs)
  if (invalidAudio) {
    throw new IntervalError(entry, 'MEDIA_RANGE_UNSUPPORTED', 'The prepared clip has no reliable source audio coverage.')
  }
}

function filmError(error: unknown, missing: RangeEntry[], signal: AbortSignal): never {
  signal.throwIfAborted()
  if (error instanceof FsError || error instanceof MediaInputError) throw error
  if (error instanceof Error && 'code' in error) {
    const { code } = error
    if (code === 'MEDIA_SOURCE_CHANGED') throw sourceChanged(error)
    if (code === 'MEDIA_RANGE_UNAVAILABLE') throw new MediaInputError(error.message, code, { cause: error })
    if (code === 'INVALID_ARGS' || code === 'MEDIA_PREVIEW_LIMIT' || code === 'MEDIA_RANGE_UNSUPPORTED') {
      const index = 'rangeIndex' in error && typeof error.rangeIndex === 'number' ? error.rangeIndex : 1
      const selected = missing[index - 1] ?? missing[0]
      if (selected === undefined) throw new MediaInputError(error.message, 'MEDIA_RANGE_UNAVAILABLE', { cause: error })
      throw new IntervalError(selected, code, error.message, { cause: error })
    }
  }
  throw new MediaInputError('The local video processor could not prepare the requested intervals. Check Film or provide a prepared clip.', 'MEDIA_RANGE_UNAVAILABLE', { cause: error })
}

async function verifyAttachment(store: AttachmentStore, file: FileAttachmentRef, maxBytes: number, signal: AbortSignal): Promise<void> {
  const item = await store.readFileRequest(file, { maxBytes, mediaTypes: ['video/mp4'] }, signal)
  if (sniffFileMediaType(item.data, '') !== 'video/mp4') throw new AttachmentError('The saved clip has no MP4 video signature.', 'ATTACHMENT_CORRUPT')
}

async function prepareClips(
  ctx: Context, store: AttachmentStore, preview: MediaRangePreview | undefined, profileId: string | undefined,
  source: MediaRangePreviewRequest['source'], entries: RangeEntry[], cached: ReadonlyMap<string, CachedClip>, maxBytes: number, signal: AbortSignal,
): Promise<Map<string, CachedClip>> {
  const values = new Map<string, CachedClip>()
  const missing: RangeEntry[] = []
  for (const entry of entries) {
    const ready = cached.get(entry.key)
    if (ready) {
      try {
        await verifyAttachment(store, mediaRefFromValue(ready.clip.file), maxBytes, signal)
        values.set(entry.key, ready)
        continue
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof AttachmentError && ['ATTACHMENT_CORRUPT', 'ATTACHMENT_NOT_FOUND', 'ATTACHMENT_PROJECTION_UNSUPPORTED'].includes(error.code))) throw error
      }
    }
    missing.push(entry)
  }
  if (missing.length === 0) return values
  const existing = values.values().next().value
  if (existing !== undefined) for (const entry of missing) checkDuration(entry, existing.sourceDurationMs)
  if (!preview || profileId === undefined) throw await unavailableMediaRangeError(ctx, signal)
  const lease = new AbortController()
  const leaseSignal = AbortSignal.any([signal, lease.signal])
  const leasedSource: MediaRangePreviewRequest['source'] = {
    bytes: source.bytes,
    async *read(readerSignal) {
      const combined = AbortSignal.any([leaseSignal, readerSignal])
      combined.throwIfAborted()
      yield* source.read(combined)
    },
  }
  let result: MediaRangeResult
  try {
    result = await preview.prepareRanges({
      source: leasedSource, ranges: missing.map(({ startMs, endMs }) => ({ startMs, endMs })), maxBytes, signal,
    })
  } catch (error) {
    filmError(error, missing, signal)
  } finally {
    lease.abort()
  }
  signal.throwIfAborted()
  if (result.clips.length !== missing.length || preview.profileId !== profileId) {
    throw new MediaInputError('The video processor configuration or clip count changed during preparation. Retry using the same source version.', 'MEDIA_RANGE_UNAVAILABLE')
  }
  const { sourceDurationMs } = result
  for (const entry of missing) checkDuration(entry, sourceDurationMs)
  for (const [i, entry] of missing.entries()) {
    const clip = result.clips[i]
    if (clip === undefined) throw new MediaInputError('The video processor returned fewer clips than requested.', 'MEDIA_RANGE_UNAVAILABLE')
    checkClip(entry, clip, sourceDurationMs, maxBytes)
  }
  for (const [i, entry] of missing.entries()) {
    signal.throwIfAborted()
    const clip = result.clips[i]
    if (clip === undefined) throw new MediaInputError('The video processor returned fewer clips than requested.', 'MEDIA_RANGE_UNAVAILABLE')
    const ref = await store.saveFile({ name: entry.name, data: clip.data })
    await verifyAttachment(store, ref, maxBytes, signal)
    values.set(entry.key, { profileId, sourceDurationMs, clip: {
      requested_start_ms: entry.startMs, requested_end_ms: entry.endMs,
      actual_start_ms: clip.actualStartMs, actual_end_ms: clip.actualEndMs,
      video_start_ms: clip.actualStartMs, video_end_ms: clip.actualEndMs,
      audio_start_ms: clip.audioStartMs, audio_end_ms: clip.audioEndMs,
      video_stream: clip.videoStream, audio_stream: clip.audioStream, width: clip.width, height: clip.height, processing: clip.processing,
      file: { attachmentId: ref.attachmentId, bytes: ref.bytes, name: ref.name, kind: 'video', mediaType: 'video/mp4' },
    } })
  }
  return values
}

/**
 * Prepare only the requested clips from a single authorized workspace source.
 * @param ctx - tool scope providing storage, execution-world filesystem, and the optional Film processor.
 * @param exec - caller and cancellation.
 * @param options - preparation bounds.
 * @param cache - bounded Session index owned by the registering tool.
 * @param files - filesystem operations selected for this call.
 * @param path - source path in the current workspace.
 * @param ranges - validated source intervals in caller order.
 * @param expectedVersion - optional prior source version to match.
 * @param route - calling video route, already checked for video input.
 * @returns source metadata and one prepared reference for each requested range.
 */
export async function readMediaRanges(
  ctx: Context, exec: ToolExecution, options: MediaRangeOptions, cache: MediaClipCache,
  files: CallFiles, path: string, ranges: readonly MediaTimeRange[], expectedVersion: string | undefined,
  route: { provider: string; model: string },
): Promise<RangeReadValue> {
  const maxBytes = rangeRouteLimit(ctx, route.provider, route.model)
  if (maxBytes === undefined) throw new MediaInputError('The current model route cannot receive video clips with source-time labels. Switch to a supported native video route.', 'MEDIA_RANGE_UNAVAILABLE')
  const agent = exec.agent
  const store = ctx.get('attachments')
  if (!agent || !store) throw new ToolContextUnavailableError('Video ranges require a current Session and a mounted attachment store.')
  const fs = files.fs
  const cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
  const root = await fs.resolve(cwd, { signal: exec.signal })
  const { target, info } = await resolveRegularReadTarget(ctx, files, exec, path, { cwd, root }).catch((error: unknown) => {
    if (expectedVersion !== undefined) reportSourceError(error, exec.signal)
    throw error
  })
  if (expectedVersion !== undefined && expectedVersion !== info.version) throw sourceChanged()
  // The version-pinned reader is a local-only capability of the mounted filesystem, not part of the
  // call-level file operations an environment may serve.
  const reader = ctx.fs.readLocalFileVersion?.bind(ctx.fs)
  if (!reader || info.size === undefined || !Number.isSafeInteger(info.size) || info.size < 0) {
    throw new MediaInputError('This filesystem cannot open a bounded version of the source for local video processing. Use a supported workspace or provide a prepared clip.', 'MEDIA_RANGE_UNAVAILABLE')
  }
  if (info.size > options.maxSourceBytes) throw new MediaInputError(`The source exceeds the ${options.maxSourceBytes}-byte limit. Provide a smaller source.`, 'MEDIA_PREVIEW_LIMIT')
  const source: MediaRangePreviewRequest['source'] = { bytes: info.size, async *read(signal) {
    try { yield* reader(target, info.version, options.maxSourceBytes, signal) } catch (error) { reportSourceError(error, signal) }
  } }
  const authorize = async () => {
    for await (const _chunk of source.read(exec.signal)) break // The open and early close both check the version and permission.
    exec.signal.throwIfAborted()
  }
  await authorize()
  const preview = ctx.get('mediaRangePreview')
  const supported = preview?.version === 1 ? preview : undefined
  const scope = [root.targetKey, target.targetKey, info.version]
  const sourceId = createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 12)
  const entries = ranges.map(({ startMs, endMs }) => ({ startMs, endMs,
    key: JSON.stringify([...scope, maxBytes, startMs, endMs]), name: `clip-${sourceId}-${startMs}-${endMs}ms.mp4`,
  }))
  const byKey = new Map(entries.map(entry => [entry.key, entry]))
  const profileId = supported?.profileId
  let values: Map<string, CachedClip>
  try {
    values = await cache.resolve(agent.session, [...byKey.keys()], profileId, (keys, cached, signal) => prepareClips(
      ctx, store, supported, profileId, source, keys.map((key) => {
        const entry = byKey.get(key)
        if (entry === undefined) throw new MediaInputError('The interval cache key was not found.', 'MEDIA_RANGE_UNAVAILABLE')
        return entry
      }), cached, maxBytes, signal,
    ), exec.signal)
  } catch (error) {
    exec.signal.throwIfAborted()
    if (error instanceof MediaInputError && (error.code === 'MEDIA_RANGE_FILM_NOT_INSTALLED' || error.code === 'MEDIA_RANGE_UNAVAILABLE')) {
      throw new MediaInputError(`${error.message} To retry these intervals on this version, pass expected_source_version ${JSON.stringify(info.version)}.`, error.code, { cause: error })
    }
    if (!(error instanceof IntervalError)) throw error
    const index = ranges.findIndex(range => range.startMs === error.range.startMs && range.endMs === error.range.endMs)
    const label = `${index >= 0 ? `ranges[${index}] ` : ''}(${error.range.startMs}–${error.range.endMs} ms)`
    if (error.code === 'INVALID_ARGS') throw new ToolArgsError([`${label}: ${error.message}`])
    throw new MediaInputError(`${label}: ${error.message}`, error.code, { cause: error })
  }
  if (ctx.workingDirectory.get(agent.session) !== cwd || (await fs.resolve(cwd, { signal: exec.signal })).targetKey !== root.targetKey
    || (await fs.resolve(path, { cwd, signal: exec.signal })).targetKey !== target.targetKey) throw sourceChanged()
  await authorize()
  const currentPreview = ctx.get('mediaRangePreview')
  if (currentPreview?.version === 1 && currentPreview.profileId !== profileId) {
    throw new MediaInputError('The local video processing profile changed. Retry with the same source version.', 'MEDIA_RANGE_UNAVAILABLE')
  }
  const firstEntry = entries[0]
  if (firstEntry === undefined) throw new ToolArgsError(['ranges must contain at least one interval'])
  const firstReady = values.get(firstEntry.key)
  if (firstReady === undefined) throw new MediaInputError('The video processor did not return the requested clip.', 'MEDIA_RANGE_UNAVAILABLE')
  const sourceDurationMs = firstReady.sourceDurationMs
  const clips = entries.map((entry, index) => {
    const ready = values.get(entry.key)
    if (ready === undefined) throw new MediaInputError('The video processor did not return the requested clip.', 'MEDIA_RANGE_UNAVAILABLE')
    if (ready.sourceDurationMs !== sourceDurationMs) throw sourceChanged()
    const ref = mediaRefFromValue(ready.clip.file)
    const currentLimit = rangeRouteLimit(ctx, route.provider, route.model, ref)
    if (currentLimit === undefined || ref.bytes > currentLimit) {
      throw new MediaInputError(`ranges[${index}] no longer fits the current labelled video route. Choose a shorter interval or switch routes.`, 'MEDIA_RANGE_UNAVAILABLE')
    }
    return { range_index: index + 1, ...ready.clip }
  })
  ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
  return { mode: 'ranges', path: fs.processPath(target), source_version: info.version, source_duration_ms: sourceDurationMs, clips }
}
