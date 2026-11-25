/** Content-block structure helpers. @module @deepseek-ai/dsh-llm/content */

import type { ContentBlock, ModelModality, ToolSchema, ToolUpdate, ToolHistory } from './types.ts'
import type { RequestMessage } from './types.ts'
import type { Message } from './message.ts'
import type { MessageId } from './types.ts'
import type {
  AttachmentStore, FileAttachmentRef, FileRequestTarget, ImageAttachmentRef, ImageMediaType, RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { base64Length } from './request-images.ts'

export { requiredImageOffload } from './request-images.ts'

/** Execution-world path that model tools can use to read one normalized attachment. */
export interface ImageAttachmentAccess {
  /** Absolute path to immutable normalized bytes; callers must treat it as read-only. */
  readonlyPath: string
}

/**
 * Resolve current execution-world access for one durable image reference.
 * @param ref - durable normalized attachment reference.
 * @returns a read-only execution-world path, or undefined when unavailable.
 */
export type ImageAttachmentAccessResolver = (ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined

/**
 * Bridge one attachment provider's host object location into the mounted
 * tool execution world. The consumer supplies the current filesystem
 * provider's mapping without making attachment or LLM definitions depend on it.
 * @param attachments - provider that owns the normalized attachment object.
 * @param mapHostPath - map one absolute host path into the current tool execution world.
 * @param ref - durable normalized attachment reference.
 * @returns a read-only execution-world path, or undefined when either provider exposes no mapping.
 * @throws an attachment error when the durable reference is invalid.
 */
export function resolveImageAttachmentAccess(
  attachments: AttachmentStore,
  mapHostPath: (hostPath: string) => string | undefined,
  ref: ImageAttachmentRef,
): ImageAttachmentAccess | undefined {
  const hostPath = attachments.imageHostPath(ref)
  if (hostPath === undefined) return undefined
  const readonlyPath = mapHostPath(hostPath)
  return readonlyPath === undefined ? undefined : { readonlyPath }
}

function quoted(value: string): string {
  return JSON.stringify(value)
}

function imageIdentity(ref: ImageAttachmentRef): string {
  return ref.name === undefined
    ? String(ref.attachmentId)
    : `${quoted(ref.name)} (${ref.attachmentId})`
}

function extension(mediaType: ImageMediaType): string {
  switch (mediaType) {
    case 'image/png': return '.png'
    case 'image/jpeg': return '.jpg'
    case 'image/webp': return '.webp'
    case 'image/gif': return '.gif'
    default: return assertNever(mediaType, 'image extension')
  }
}

function normalizedAccessText(ref: ImageAttachmentRef, access: ImageAttachmentAccess): string {
  return ` Normalized copy (read-only; may be resized or re-encoded): ${quoted(access.readonlyPath)} (${ref.width}x${ref.height}px, ${ref.mediaType}).`
    + ' Source dimensions, format, and byte size may differ.'
    + ` Copy to a writable path ending in ${extension(ref.mediaType)} before editing.`
}

/**
 * Stable text shown to a model that cannot accept one durable image reference.
 * @param ref - durable normalized attachment omitted from the request.
 * @returns deterministic text-only placeholder.
 */
export function textOnlyImageText(ref: ImageAttachmentRef): string {
  const digest = String(ref.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8)
  return `[image omitted because this model accepts text only; attachment sha256:${digest}]`
}

/**
 * Stable model-facing handle for one exact request image. Identity comes from
 * the occurrence's own durable reference: request versions are prepared per
 * attachment id, so one shared version may serve occurrences whose display
 * names differ.
 * @param ref - the occurrence's durable normalized attachment.
 * @param version - exact request-image dimensions shown beside the text.
 * @param access - optional path resolved for the current tool execution world.
 * @returns attachment handle and request-image dimensions.
 */
export function requestImageHandleText(
  ref: ImageAttachmentRef,
  version: Pick<RequestImageAttachment, 'width' | 'height'>,
  access?: ImageAttachmentAccess,
): string {
  const preview = `Image ${imageIdentity(ref)}; request preview ${version.width}x${version.height}px.`
  return access === undefined
    ? `${preview} It may be resized or re-encoded; source dimensions, format, and byte size may differ.`
    : preview + normalizedAccessText(ref, access)
}

/**
 * Stable per-image placeholder for a request-limit omission.
 * @param ref - durable normalized attachment omitted from this request.
 * @param access - optional provider-resolved path for model tools.
 * @returns identity, normalized metadata, and the available recovery path.
 */
export function offloadedImageText(
  ref: ImageAttachmentRef,
  access?: ImageAttachmentAccess,
): string {
  const identity = `image omitted to fit request image limits; ${imageIdentity(ref)}.`
  if (access === undefined) {
    return `[${identity} No local normalized image path is available; ask the user to attach it again if needed.]`
  }
  return `[${identity}${normalizedAccessText(ref, access)}]`
}

/**
 * True when typed model content contains an image block. This is the one image
 * walk shared by every image policy (capability gating, text-only
 * serialization, compaction survey), so a consumer cannot silently diverge.
 * @param content - typed model content blocks.
 * @returns whether any block is an image.
 */
export function contentHasImage(content: readonly ContentBlock[]): boolean {
  return content.some(block => block.type === 'image')
}

/**
 * True when typed model content contains a file block.
 * Reads current content on every call without retaining scan results.
 * @param content - typed model content blocks.
 * @returns whether any block is a file.
 */
export function contentHasFile(content: readonly ContentBlock[]): boolean {
  for (const block of content) {
    if (block.type === 'file') return true
  }
  return false
}

/**
 * Why a route that accepts an audio/video file's kind did not deliver one
 * occurrence natively; see {@link projectFilesForRoute}.
 * - `'too-large'`: it exceeds the per-file ceiling or the route's `maxBytes`, in any turn; this takes precedence.
 * - `'over-budget'`: it is in the current turn but later media used the request's base64 budget.
 * - `'earlier-turn'`: it precedes the current turn and fits the size limits.
 */
export type FileHandleNote = 'earlier-turn' | 'too-large' | 'over-budget'

/** Model-facing sentence for each {@link FileHandleNote}; each starts with a space. */
const FILE_HANDLE_NOTES: Readonly<Record<FileHandleNote, string>> = {
  'earlier-turn': ' Its audio/video content was shown only in the turn it arrived; to see or hear it again, call a media-reading tool such as read_media with this saved path, if one is available.',
  'too-large': ' It exceeds the 14 MiB limit for audio/video shown to the model, so only this reference was sent.',
  'over-budget': ' It was not shown to the model in this request because the 20 MiB per-request media budget was used by later media.',
}

/**
 * Stable model-facing handle for one durable file reference: the address of
 * the verbatim stored copy and the instruction to read it on demand. Every
 * route receives this text for every file occurrence; a natively delivered
 * audio/video occurrence adds its bytes after it (see {@link projectFilesForRoute}).
 * @param ref - durable verbatim file reference.
 * @param readonlyPath - execution-world path of the stored copy, when resolvable.
 * @param note - why a route accepting this media kind did not deliver this occurrence
 *   natively; its sentence goes right before the closing `]`. Omitted, the text is unchanged.
 * @returns deterministic handle text naming the file, its size, and its address.
 */
export function fileHandleText(ref: FileAttachmentRef, readonlyPath: string | undefined, note?: FileHandleNote): string {
  const digest = String(ref.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8)
  const identity = `File ${quoted(ref.name)} (${ref.bytes} bytes, sha256:${digest})`
  const suffix = note === undefined ? '' : FILE_HANDLE_NOTES[note]
  if (readonlyPath === undefined) {
    return `[${identity} was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.${suffix}]`
  }
  return `[${identity}: verbatim read-only copy saved at ${quoted(readonlyPath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.${suffix}]`
}

/** Replace every file occurrence with handle text. */
function replaceFilesWithHandles(
  blocks: readonly ContentBlock[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
): ContentBlock[] {
  let next: ContentBlock[] | undefined
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'file') {
      next ??= blocks.slice(0, index)
      next.push({ type: 'text', text: fileHandleText(block.attachment, resolvePath(block.attachment)) })
      continue
    }
    next?.push(block)
  }
  return next ?? blocks as ContentBlock[]
}

/**
 * Project request file content into deterministic handle text alone. Request
 * assembly uses it for routes and calls that deliver no file natively
 * (auxiliary calls, adapters without a file target); {@link projectFilesForRoute}
 * handles the rest.
 * @param messages - complete request history.
 * @param resolvePath - resolve one reference's current execution-world read path.
 * @returns the original list without files, otherwise shallow message copies with handle text.
 */
export function projectFilesToText(
  messages: readonly Message[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
): readonly Message[]
/**
 * Project file content in mixed durable and request-only inputs.
 * @param messages - complete request inputs.
 * @param resolvePath - resolve a reference's execution-world read path.
 * @returns original inputs without files, otherwise copies with handle text.
 */
export function projectFilesToText(
  messages: readonly RequestMessage[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
): readonly RequestMessage[]
export function projectFilesToText(
  messages: readonly RequestMessage[],
  resolvePath: (ref: FileAttachmentRef) => string | undefined,
): readonly RequestMessage[] {
  if (!messages.some(message => contentHasFile(message.content))) return messages
  return messages.map((message) => {
    const content = replaceFilesWithHandles(message.content, resolvePath)
    return content === message.content ? message : { ...message, content }
  })
}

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

/** Replace every offloaded occurrence with its placeholder. */
function replaceOffloadedImages(
  blocks: readonly ContentBlock[],
  placeholder: (ref: ImageAttachmentRef) => string,
): ContentBlock[] {
  let next: ContentBlock[] | undefined
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'image' && block.offloaded === true) {
      next ??= blocks.slice(0, index)
      next.push({ type: 'text', text: placeholder(block.attachment) })
      continue
    }
    next?.push(block)
  }
  return next ?? blocks as ContentBlock[]
}

/**
 * Project the surface's offloaded occurrences into deterministic text for one
 * request. The offloaded set is a durable surface fact, so every route sends
 * the same set; only the placeholder text is route-owned.
 * @param messages - derived request history.
 * @param placeholder - build the model-visible replacement for one offloaded attachment.
 * @returns the original list when nothing is offloaded, otherwise shallow message copies with placeholders.
 */
export function projectOffloadedImages(
  messages: readonly Message[],
  placeholder: (ref: ImageAttachmentRef) => string,
): readonly Message[]
/**
 * Project offloaded images in mixed durable and request-only inputs.
 * @param messages - complete request inputs.
 * @param placeholder - replacement text for an offloaded attachment.
 * @returns original messages or shallow copies with placeholders.
 */
export function projectOffloadedImages(
  messages: readonly RequestMessage[],
  placeholder: (ref: ImageAttachmentRef) => string,
): readonly RequestMessage[]
export function projectOffloadedImages(
  messages: readonly RequestMessage[],
  placeholder: (ref: ImageAttachmentRef) => string,
): readonly RequestMessage[] {
  return messages.map((message) => {
    const content = replaceOffloadedImages(message.content, placeholder)
    return content === message.content ? message : { ...message, content }
  })
}

/** Replace every image occurrence for a text-only model. */
function replaceImagesForTextModel(blocks: readonly ContentBlock[]): ContentBlock[] {
  let next: ContentBlock[] | undefined
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'image') {
      next ??= blocks.slice(0, index)
      next.push({ type: 'text', text: textOnlyImageText(block.attachment) })
      continue
    }
    next?.push(block)
  }
  return next ?? blocks as ContentBlock[]
}

/**
 * Project request image content into deterministic text for an exact text-only model.
 * @param messages - complete request history.
 * @returns the original list without images, otherwise shallow message copies with stable placeholders.
 */
export function projectImagesForTextModel(messages: readonly Message[]): readonly Message[]
/**
 * Project image content in mixed durable and request-only inputs for a text-only model.
 * @param messages - complete request inputs.
 * @returns original inputs without images, otherwise copies with stable placeholders.
 */
export function projectImagesForTextModel(messages: readonly RequestMessage[]): readonly RequestMessage[]
export function projectImagesForTextModel(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  if (!messages.some(message => contentHasImage(message.content))) return messages
  return messages.map((message) => {
    const content = replaceImagesForTextModel(message.content)
    return content === message.content ? message : { ...message, content }
  })
}

/** Request messages and tools after one route's tool update projection. */
export interface ProjectedToolUpdates {
  /** History with only the developer updates supported by this route and declaration series. */
  readonly messages: readonly RequestMessage[]
  /** Provider declarations, including deferred and retained definitions when supported. */
  readonly tools: readonly ToolSchema[] | undefined
}

function withoutDeveloperMessages(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  const retained = messages.filter(message => message.role !== 'developer')
  return retained.length === messages.length ? messages : retained
}

function toolDeclarations(history: ToolHistory): Map<string, ToolSchema> {
  const declarations = new Map(history.tools.map(tool => [tool.name, tool]))
  for (const update of history.updates) {
    for (const tool of update.additions) {
      if (!declarations.has(tool.name)) {
        // Later additions activate these definitions at their recorded position.
        declarations.set(tool.name, { ...tool, deferLoading: true })
      }
    }
  }

  return declarations
}

/** Rebuild declarations on removals or additions to an empty set, where the request prefix changes. */
function rebaseAdditionOnlyHistory(
  history: ToolHistory,
  messages: ReadonlyMap<MessageId, readonly ContentBlock[]>,
): ToolHistory {
  const available = new Map(history.tools.map(tool => [tool.name, tool]))
  let baseline = history.tools
  let retainedFrom = 0
  for (const [index, update] of history.updates.entries()) {
    const additions = new Map(update.additions.map(tool => [tool.name, tool]))
    let reset = available.size === 0 && additions.size > 0
    // Completeness was checked before projection; Session resolves every addition's definition.
    for (const block of messages.get(update.messageId) as readonly ContentBlock[]) {
      if (block.type === 'tool-addition') {
        const { deferLoading: _loading, ...tool } = additions.get(block.toolName) as ToolSchema
        available.set(tool.name, tool)
      } else if (block.type === 'tool-removal') {
        reset = true
        available.delete(block.toolName)
      }
    }
    if (reset) {
      baseline = [...available.values()]
      retainedFrom = index + 1
    }
  }
  return retainedFrom === 0 ? history : { tools: baseline, updates: history.updates.slice(retainedFrom) }
}

/**
 * Construct provider declarations from session-folded history without changing logged active tools.
 * Unsupported routes and incomplete history use current declarations without developer updates.
 * Explicitly deferred declarations require an addition to activate them.
 * A rebuild makes previously activated declarations immediate; unactivated declarations stay deferred.
 * Addition-only routes rebuild when a tool is removed or tools are added to an empty set;
 * deferred declarations count as existing tools.
 * Later additions remain deferred and superseded tool blocks are omitted without dropping other content.
 * @param messages - complete request inputs, or the prefix selected for an auxiliary call.
 * @param tools - currently active tool schemas.
 * @param toolUpdate - the resolved route's update mode.
 * @param history - immutable state folded from committed headers and developer messages.
 * @returns provider declarations and the corresponding filtered history.
 */
export function projectToolUpdates(
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[] | undefined,
  toolUpdate: ToolUpdate | undefined,
  history?: ToolHistory,
): ProjectedToolUpdates {
  if (toolUpdate === undefined) {
    // Unsupported routes need immediately available tools and no update messages.
    let immediateTools = tools
    if (tools?.some(tool => tool.deferLoading === true)) {
      immediateTools = tools.map(({ deferLoading: _loading, ...tool }) => tool)
    }
    return { messages: withoutDeveloperMessages(messages), tools: immediateTools }
  }

  if (history === undefined) {
    // Current schemas alone cannot resolve definitions referenced by past updates.
    return { messages: withoutDeveloperMessages(messages), tools }
  }
  const updates = new Map(messages.flatMap(message => message.role === 'developer' ? [[message.id, message.content] as const] : []))
  if (history.updates.some(update => !updates.has(update.messageId))) {
    // An auxiliary prefix may omit updates needed to activate historical declarations.
    return { messages: withoutDeveloperMessages(messages), tools }
  }

  const projectedHistory = toolUpdate === 'addition-only' ? rebaseAdditionOnlyHistory(history, updates) : history
  const declarations = toolDeclarations(projectedHistory)
  const updateIds = new Set(history.updates.map(update => update.messageId))
  const retainedUpdateIds = new Set(projectedHistory.updates.map(update => update.messageId))
  // Deferred baseline tools still need their first addition to become available.
  const offered = new Set(projectedHistory.tools.filter(tool => !tool.deferLoading).map(tool => tool.name))
  const projectedMessages: RequestMessage[] = []
  for (const message of messages) {
    if (message.role !== 'developer') {
      projectedMessages.push(message)
      continue
    }
    // Earlier declaration series do not govern the current tool set.
    if (!updateIds.has(message.id)) continue

    const content = message.content.filter((block) => {
      switch (block.type) {
        case 'tool-addition':
          if (!retainedUpdateIds.has(message.id)) return false
          // Only declared tools that are not already available need activation.
          if (!declarations.has(block.toolName) || offered.has(block.toolName)) return false
          offered.add(block.toolName)
          return true
        case 'tool-removal':
          // Addition-only routes cannot deactivate a tool through history.
          if (toolUpdate !== 'in-history') return false
          return offered.delete(block.toolName)
        default:
          // Other core and plugin-defined blocks retain their content and order.
          return true
      }
    })
    if (content.length === 0) continue
    if (content.length === message.content.length) {
      projectedMessages.push(message)
    } else {
      projectedMessages.push({ ...message, content })
    }
  }

  const unchanged = projectedMessages.length === messages.length
    && projectedMessages.every((message, index) => message === messages[index])
  return {
    messages: unchanged ? messages : projectedMessages,
    tools: [...declarations.values()],
  }
}
