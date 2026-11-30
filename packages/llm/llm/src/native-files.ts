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
import type { ContentBlock, MessageId, ModelModality, RequestMessage } from './types.ts'
import { contentHasFile, fileHandleText, projectFilesToText } from './content.ts'
import type { FileHandleNote } from './content.ts'
import { base64Length } from './request-images.ts'
/** Media kind a file may be delivered natively as. */
export type FileMediaKind = 'audio' | 'video'

/** Default raw-byte ceiling for one natively delivered file (14 MiB). */
export const NATIVE_FILE_MAX_BYTES = 14 * 1024 * 1024

/** Default ceiling on the base64 total of every natively delivered file in one request (20 MiB). */
export const NATIVE_FILE_MAX_REQUEST_BASE64_BYTES = 20 * 1024 * 1024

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

/** One file occurrence's projection: its handle note, and whether its block follows the handle. */
interface FileOccurrenceProjection {
  readonly note?: FileHandleNote
  readonly native: boolean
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
 * Decide every audio/video file occurrence the route accepts by kind, in the
 * precedence too large, then over budget, then earlier turn. An occurrence
 * whose recorded size exceeds the per-file ceiling or a defined target's
 * `maxBytes` is `'too-large'` in any turn, because no reading tool could show
 * it either. Any other occurrence before the current turn is `'earlier-turn'`.
 * In the current turn, an occurrence in a user or tool message whose target
 * is defined is a candidate; candidates, in request order, are dropped
 * earliest first with `'over-budget'` until their base64 total fits the
 * request ceiling, and repeated references count once per occurrence.
 * Occurrences this map omits (unsupported kind; in the current turn, no
 * target, a throwing target, or assistant content) receive plain handle text.
 */
function fileOccurrenceProjections(
  messages: readonly RequestMessage[],
  policy: FileRouteProjectionPolicy,
): ReadonlyMap<string, FileOccurrenceProjection> {
  const maxFileBytes = policy.maxFileBytes ?? NATIVE_FILE_MAX_BYTES
  const maxTotal = policy.maxRequestBase64Bytes ?? NATIVE_FILE_MAX_REQUEST_BASE64_BYTES
  const start = currentTurnStart(messages, policy.turnStartMessageId)
  const decided = new Map<string, FileOccurrenceProjection>()
  const candidates: { key: string; encoded: number }[] = []
  for (const [messageIndex, message] of messages.entries()) {
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type !== 'file') continue
      const kind = fileMediaKind(block.attachment)
      if (kind === undefined || !policy.modalities.includes(kind)) continue
      const key = occurrenceKey(messageIndex, blockIndex)
      const current = messageIndex >= start
      if (current && message.role !== 'user' && message.role !== 'tool') continue
      const target = routeTarget(policy, block.attachment)
      // The current turn gives a file the route cannot target no note: it was never deliverable.
      if (current && target === undefined) continue
      const bytes = block.attachment.bytes
      const sized = Number.isSafeInteger(bytes) && bytes >= 0
      if (sized && (bytes > maxFileBytes || (target !== undefined && bytes > target.maxBytes))) {
        decided.set(key, { note: 'too-large', native: false })
        continue
      }
      if (!current) {
        decided.set(key, { note: 'earlier-turn', native: false })
        continue
      }
      if (!sized) continue
      candidates.push({ key, encoded: base64Length(bytes) })
    }
  }
  let total = candidates.reduce((sum, candidate) => sum + candidate.encoded, 0)
  for (const candidate of candidates) {
    if (total > maxTotal) {
      total -= candidate.encoded
      decided.set(candidate.key, { note: 'over-budget', native: false })
    } else {
      decided.set(candidate.key, { native: true })
    }
  }
  return decided
}

/**
 * Project request file content for one exact route. Every occurrence becomes
 * its deterministic handle text, as {@link projectFilesToText} renders it. An
 * occurrence the route delivers natively additionally keeps its original
 * {@link FileBlock} right after that text, for the adapter to replace with the
 * file's bytes; an adapter that cannot read them drops the block and the
 * handle text still stands.
 *
 * Only audio/video occurrences whose kind the model declares are affected, and
 * only those in the current turn are delivered natively: from the message
 * whose id is `policy.turnStartMessageId` to the end of the request, or, when
 * that id is absent or not in the request, from the latest user-role message
 * that a user sent, that is request-only input, or that carries a file (from
 * the first message when there is none). Within the turn, user and tool
 * messages qualify alike, including input that arrived mid-turn. An accepted
 * kind that is not delivered gets a {@link FileHandleNote} in its handle text,
 * in this precedence: `'too-large'` over the per-file ceiling or the target's
 * `maxBytes`, in any turn; `'over-budget'` when the request's base64 total
 * would exceed its ceiling, dropping the earliest current-turn candidates
 * first; and `'earlier-turn'` for any other occurrence before the current
 * turn. See {@link FileRouteProjectionPolicy} for the remaining rules. Pure
 * and deterministic: the same history and policy always give the same projection.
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
  if (!messages.some(message => contentHasFile(message.content))) return messages
  const decided = fileOccurrenceProjections(messages, policy)
  if (decided.size === 0) return projectFilesToText(messages, resolvePath)
  return messages.map((message, messageIndex) => {
    if (!contentHasFile(message.content)) return message
    const content: ContentBlock[] = []
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type !== 'file') {
        content.push(block)
        continue
      }
      const projection = decided.get(occurrenceKey(messageIndex, blockIndex))
      content.push({ type: 'text', text: fileHandleText(block.attachment, resolvePath(block.attachment), projection?.note) })
      if (projection?.native === true) content.push(block)
    }
    return { ...message, content }
  })
}
