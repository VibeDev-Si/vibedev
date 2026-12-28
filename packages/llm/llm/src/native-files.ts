/**
 * Native audio/video file delivery in request assembly: which file occurrences
 * a route receives as bytes after their handle text, and the size ceilings that
 * bound them. An internal module of the LLM runtime, which applies
 * {@link projectFilesForRoute} to every request; adapters and nested-result
 * consumers reach {@link fileMediaKind} and the ceilings through the
 * `@deepseek-ai/dsh-llm/native-files` subpath.
 * @module @deepseek-ai/dsh-llm/native-files
 */

import type { FileAttachmentRef, FileRequestTarget } from '@deepseek-ai/dsh-attachment'
import type { Message } from './message.ts'
import type { ContentBlock, FileBlock, MessageId, ModelModality, RequestMessage, TextBlock, ToolCallId } from './types.ts'
import { contentHasFile, fileHandleText } from './content.ts'
import type { FileHandleNote } from './content.ts'
import { base64Length } from './request-images.ts'
/** Media kind a file may be delivered natively as. */
export type FileMediaKind = 'audio' | 'video'

/** Default raw-byte ceiling for one natively delivered file (14 MiB). */
export const NATIVE_FILE_MAX_BYTES = 14 * 1024 * 1024

/** Raw bytes per request for routes that upload video separately and send only file references. */
export const NATIVE_VIDEO_UPLOAD_BYTES = 32 * 1024 * 1024

/** Default ceiling on the base64 total of every natively delivered file in one request (20 MiB). */
export const NATIVE_FILE_MAX_REQUEST_BASE64_BYTES = 20 * 1024 * 1024

/** Package-root capability for adapters that also run on hosts with occurrence-based selection. */
export const NATIVE_FILE_POLICY_VERSION = 'unique-v1'

/** Per-appearance budgeting, or one representative per distinct attachment before budgeting. */
export type NativeFilePolicy = 'legacy' | typeof NATIVE_FILE_POLICY_VERSION

/** Decision at one original file position, before byte verification by the adapter. */
export type NativeFileStatus = 'selected' | 'duplicate' | FileHandleNote

/** Original position plus the generated block identities in this attempt's adapter input. */
export interface NativeFileOccurrence {
  readonly messageIndex: number
  readonly blockIndex: number
  readonly attachmentId: FileAttachmentRef['attachmentId']
  /** Request-local, unambiguous shorthand for the full attachment id. */
  readonly mediaId: string
  readonly status: NativeFileStatus
  /** File name or source interval with its request-local media id. */
  readonly label: string
  /** Source interval verified against a prepared clip's generated summary and file in this history. */
  readonly rangeLabel?: string
  /** Exact projected block. Only this generated text may be updated on delivery failure. */
  readonly handle: TextBlock
  /** Exact projected block at the selected position. */
  readonly file?: FileBlock
  /** Handle without a preselection statement, for a final adapter-specific delivery report. */
  readonly referenceText: string
}

const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'flv', 'wmv',
])

const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'aiff', 'aif', 'amr', 'wma',
])

/**
 * Classify one durable file as audio or video by its display name's extension.
 * Synchronous and I/O-free so request projection stays deterministic: a
 * {@link FileAttachmentRef} records no media type, and the bytes are not read
 * here. The adapter's byte read sniffs the actual container afterwards
 * (`readFileRequest`), so a misnamed file costs at most the wire media type,
 * never the route decision.
 * @param ref - durable verbatim file reference.
 * @returns `'audio'` or `'video'`, or undefined for any other or missing extension.
 */
export function fileMediaKind(ref: FileAttachmentRef): FileMediaKind | undefined {
  const extension = /\.([a-z0-9]+)$/iu.exec(ref.name)?.[1]?.toLowerCase()
  if (extension === undefined) return undefined
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio'
  return undefined
}

/** One route's rules for delivering files natively; see {@link projectFilesForRoute}. */
export interface FileRouteProjectionPolicy {
  /** Defaults to the current host policy. Use `legacy` to charge every eligible occurrence. */
  readonly nativeFilePolicy?: NativeFilePolicy
  /** The exact model's declared input modalities; only `'audio'` and `'video'` admit files. */
  readonly modalities: readonly ModelModality[]
  /**
   * The adapter's raw-byte target for one file, or undefined when the route
   * cannot deliver that file natively. Must answer synchronously without I/O.
   */
  readonly target: (ref: FileAttachmentRef) => FileRequestTarget | undefined
  /** Raw-byte ceiling for one file regardless of the target; defaults to {@link NATIVE_FILE_MAX_BYTES}. */
  readonly maxFileBytes?: number
  /** Ceiling on the request's native base64 total; defaults to {@link NATIVE_FILE_MAX_REQUEST_BASE64_BYTES}. */
  readonly maxRequestBase64Bytes?: number
  /**
   * Identity of the current turn's first message, from the request's
   * `GenerateOptions.turnStartMessageId`. When absent, or absent from the
   * request messages, the current turn starts at the fallback anchor described
   * in {@link projectFilesForRoute}.
   */
  readonly turnStartMessageId?: MessageId
}

/**
 * Index of the first message of the current turn. The marker message, when it
 * is present in the request, starts the turn. Otherwise the turn starts at the
 * latest user-role message that a user sent (`source.kind === 'user'`), that
 * is request-only input, or that carries a file; without one, at index 0.
 */
function currentTurnStart(messages: readonly RequestMessage[], turnStartMessageId: MessageId | undefined): number {
  if (turnStartMessageId !== undefined) {
    const marked = messages.findIndex(message => message.id === turnStartMessageId)
    if (marked >= 0) return marked
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as RequestMessage
    if (message.role !== 'user') continue
    if (message.source === undefined || message.source.kind === 'user' || contentHasFile(message.content)) return index
  }
  return 0
}

interface FileCandidate {
  readonly upload: boolean
  readonly key: string
  readonly ref: FileAttachmentRef
  readonly kind: FileMediaKind
}

/** Position of one block within the request: message index, then block index. */
function occurrenceKey(messageIndex: number, blockIndex: number): string {
  return `${messageIndex}:${blockIndex}`
}

/** The route's target for one file, or undefined when it has none or cannot answer. */
function routeTarget(policy: FileRouteProjectionPolicy, ref: FileAttachmentRef): FileRequestTarget | undefined {
  try {
    return policy.target(ref)
  } catch {
    // A route that cannot answer for this file sends its handle text.
    return undefined
  }
}

/**
 * Select the last eligible occurrence of each complete attachment id (or every
 * occurrence under `legacy`), then remove the earliest representatives until
 * the remaining suffix fits. Ineligible occurrences cannot displace a candidate.
 * @param messages - original request messages within one attachment store.
 * @param policy - current turn, model modalities, target, limits and selection policy.
 * @returns one decision per media occurrence, keyed by original `messageIndex:blockIndex`.
 */
export function fileOccurrenceProjections(
  messages: readonly RequestMessage[],
  policy: FileRouteProjectionPolicy,
): ReadonlyMap<string, NativeFileStatus> {
  const maxFileBytes = policy.maxFileBytes ?? NATIVE_FILE_MAX_BYTES
  const maxTotal = policy.maxRequestBase64Bytes ?? NATIVE_FILE_MAX_REQUEST_BASE64_BYTES
  const start = currentTurnStart(messages, policy.turnStartMessageId)
  const decided = new Map<string, NativeFileStatus>()
  const candidates: FileCandidate[] = []
  for (const [messageIndex, message] of messages.entries()) {
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type !== 'file') continue
      const kind = fileMediaKind(block.attachment)
      if (kind === undefined) continue
      const key = occurrenceKey(messageIndex, blockIndex)
      decided.set(key, 'unsupported')
      if (!policy.modalities.includes(kind)) continue
      const current = messageIndex >= start
      if (current && message.role !== 'user' && message.role !== 'tool') continue
      const target = routeTarget(policy, block.attachment)
      if (current && target === undefined) continue
      const bytes = block.attachment.bytes
      const sized = Number.isSafeInteger(bytes) && bytes >= 0
      const upload = kind === 'video' && target?.transport === 'upload'
      const limit = upload ? NATIVE_VIDEO_UPLOAD_BYTES : maxFileBytes
      if (sized && (bytes > limit || (target !== undefined && bytes > target.maxBytes))) {
        decided.set(key, 'too-large')
        continue
      }
      if (!current) {
        decided.set(key, 'earlier-turn')
        continue
      }
      if (!sized) {
        decided.set(key, 'invalid-ref')
        continue
      }
      candidates.push({ key, ref: block.attachment, kind, upload })
    }
  }
  const unique = policy.nativeFilePolicy !== 'legacy'
  const last = new Map<FileAttachmentRef['attachmentId'], FileCandidate>()
  const conflicts = new Set<FileAttachmentRef['attachmentId']>()
  if (unique) {
    for (const candidate of candidates) {
      const id = candidate.ref.attachmentId
      const previous = last.get(id)
      if (previous && (previous.ref.bytes !== candidate.ref.bytes || previous.kind !== candidate.kind)) conflicts.add(id)
      last.set(id, candidate)
    }
  }
  // Walk from the latest position so duplicates inherit the representative's final decision.
  let remaining = maxTotal
  let uploadRemaining = NATIVE_VIDEO_UPLOAD_BYTES
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = candidates[index]
    if (candidate === undefined) continue
    const id = candidate.ref.attachmentId
    const rep = last.get(id)
    if (conflicts.has(id)) {
      decided.set(candidate.key, 'invalid-ref')
    } else if (rep && candidate !== rep) {
      decided.set(candidate.key, decided.get(rep.key) === 'selected' ? 'duplicate' : 'over-budget')
    } else {
      if (candidate.upload) {
        uploadRemaining -= candidate.ref.bytes
        decided.set(candidate.key, uploadRemaining < 0 ? 'over-budget' : 'selected')
        continue
      }
      remaining -= base64Length(candidate.ref.bytes)
      decided.set(candidate.key, remaining < 0 ? 'over-budget' : 'selected')
    }
  }
  return decided
}

const OLD_READ_MEDIA_SUFFIX = '; it is shown below for the rest of this turn.'
const OLD_READ_MEDIA_SUMMARY = new RegExp(
  '^Read (audio|video) "[\\s\\S]+" \\(\\1\\/[a-z0-9.+-]+, '
  + '(?:\\d+ bytes|\\d+\\.\\d (?:KiB|MiB))\\) from '
  + '[\\s\\S]+; it is shown below for the rest of this turn\\.$',
  'u',
)

function readMediaResults(messages: readonly RequestMessage[]): Set<number> {
  const pending = new Map<ToolCallId, boolean>()
  const results = new Set<number>()
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      pending.clear()
      for (const block of message.content) {
        if (block.type === 'tool-call') pending.set(block.id, !pending.has(block.id) && block.name === 'read_media')
      }
    } else if (message.role === 'tool') {
      if (pending.get(message.toolCallId) && !message.isError) results.add(index)
      pending.delete(message.toolCallId)
    }
  }
  return results
}

function projectReadMediaSummaries(messages: readonly RequestMessage[], results: ReadonlySet<number>): readonly RequestMessage[] {
  let next: RequestMessage[] | undefined
  for (const index of results) {
    const message = messages[index]
    if (message === undefined) continue
    const content = message.content.map(block => block.type === 'text' && block.text.endsWith(OLD_READ_MEDIA_SUFFIX)
      && OLD_READ_MEDIA_SUMMARY.test(block.text)
      ? { type: 'text' as const, text: `${block.text.slice(0, -OLD_READ_MEDIA_SUFFIX.length)}.` }
      : block)
    if (content.some((block, i) => block !== message.content[i])) {
      next ??= [...messages]
      next[index] = { ...message, content }
    }
  }
  return next ?? messages
}

const CLIP_SUMMARY = /^Prepared clip ([1-9]\d*) · source (0|[1-9]\d*)–([1-9]\d*) ms · (clip-[a-f0-9]{12}-\2-\3ms\.mp4)(?:\n|$)/u

/** Trusted read_media or PTC output must pair the summary with the exact adjacent file. */
function preparedRangeLabel(ref: FileAttachmentRef, mediaId: string, previous: ContentBlock | undefined): string | undefined {
  if (previous?.type !== 'text') return undefined
  const match = CLIP_SUMMARY.exec(previous.text)
  if (!match || match[4] !== ref.name || !Number.isSafeInteger(Number(match[3])) || Number(match[2]) >= Number(match[3])) return undefined
  return `Clip ${match[1]} · source ${match[2]}–${match[3]} ms · attachment ${mediaId}`
}

/** Messages and per-appearance block identities derived solely for the current attempt. */
export interface NativeFileProjection {
  readonly messages: readonly RequestMessage[]
  readonly occurrences: readonly NativeFileOccurrence[]
}

/**
 * Produce the native file blocks and their handles together. The adapter uses
 * their object identities even when subsequent message projections remove or
 * move other blocks. Original position indexes are for diagnostics only.
 * @param messages - complete request inputs from one attachment store.
 * @param resolvePath - the execution-world read path for a reference, if available.
 * @param policy - route capabilities, limits, turn marker and selection policy.
 * @returns the projection and links to its actual blocks for this attempt.
 */
export function projectNativeFiles(
  messages: readonly RequestMessage[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
  policy: FileRouteProjectionPolicy,
): NativeFileProjection {
  const results = readMediaResults(messages)
  const history = projectReadMediaSummaries(messages, results)
  const occurrences: NativeFileOccurrence[] = []
  if (!history.some(message => contentHasFile(message.content))) return { messages: history, occurrences }
  const decisions = fileOccurrenceProjections(history, policy)
  const ids = new Map<FileAttachmentRef['attachmentId'], string>()
  const prepared = new Map<FileAttachmentRef['attachmentId'], Map<string, string>>()
  const projected = history.map((message, messageIndex) => {
    if (!contentHasFile(message.content)) return message
    const sourceKind: string | undefined = message.source?.kind
    const fromMediaTool = results.has(messageIndex) || (message.role === 'user' && sourceKind === 'ptc-mode')
    const content: ContentBlock[] = []
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type !== 'file') {
        content.push(block)
        continue
      }
      const ref = block.attachment
      const path = resolvePath(ref)
      const status = decisions.get(occurrenceKey(messageIndex, blockIndex))
      if (status === undefined) {
        content.push({ type: 'text', text: fileHandleText(ref, path) })
        continue
      }
      const id = ref.attachmentId
      const mediaId = ids.get(id) ?? `m${ids.size + 1}`
      ids.set(id, mediaId)
      const previous = message.content[blockIndex - 1]
      let rangeLabel: string | undefined
      if (fromMediaTool) {
        rangeLabel = preparedRangeLabel(ref, mediaId, previous)
        if (rangeLabel) {
          const names = prepared.get(id) ?? new Map<string, string>()
          names.set(ref.name, rangeLabel)
          prepared.set(id, names)
        } else if (previous?.type === 'text' && previous.text.startsWith(`Read video "${ref.name}" (video/`)) {
          rangeLabel = prepared.get(id)?.get(ref.name)
        }
      }
      const label = rangeLabel ?? `${JSON.stringify(ref.name)} · attachment ${mediaId}`
      const referenceText = `${fileHandleText(ref, path)} ${label}.`
      const text = status === 'selected'
        ? `${referenceText} Preselected for this request.`
        : status === 'duplicate'
          ? `${referenceText} Same content as the copy preselected at its last eligible position in this request.`
          : `${fileHandleText(ref, path, status)} ${label}.`
      const handle: TextBlock = { type: 'text', text }
      const file = status === 'selected' ? { ...block } : undefined
      content.push(handle)
      if (file) content.push(file)
      occurrences.push({
        messageIndex, blockIndex, attachmentId: id, mediaId, status, label, referenceText, handle,
        ...rangeLabel === undefined ? {} : { rangeLabel },
        ...file === undefined ? {} : { file },
      })
    }
    return { ...message, content }
  })
  return { messages: projected, occurrences }
}

/**
 * Return just the messages from {@link projectNativeFiles}. Only selected
 * representatives carry a native block following their text. All other media
 * occurrences retain their handles and their reason for this request.
 * @param messages - complete request history.
 * @param resolvePath - resolve one reference's current execution-world read path.
 * @param policy - the route's declared modalities, per-file target, size ceilings, and turn marker.
 * @returns the original list without files, otherwise shallow message copies.
 */
export function projectFilesForRoute(
  messages: readonly Message[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
  policy: FileRouteProjectionPolicy,
): readonly Message[]
/**
 * Project file content in mixed durable and request-only inputs for one route.
 * @param messages - complete request inputs.
 * @param resolvePath - resolve a reference's execution-world read path.
 * @param policy - the route's declared modalities, per-file target, and size ceilings.
 * @returns original inputs without files, otherwise shallow copies.
 */
export function projectFilesForRoute(
  messages: readonly RequestMessage[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
  policy: FileRouteProjectionPolicy,
): readonly RequestMessage[]
export function projectFilesForRoute(
  messages: readonly RequestMessage[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
  policy: FileRouteProjectionPolicy,
): readonly RequestMessage[] {
  return projectNativeFiles(messages, resolvePath, policy).messages
}
