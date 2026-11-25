/**
 * Native audio/video file delivery for Chat Completions routes. pi-ai's
 * Context has no file content, so conversion leaves one marker text part where
 * each delivered file belongs and the payload hook swaps every marker for an
 * OpenAI-compatible `file` content part carrying the bytes as a data URL.
 *
 * A Chat Completions `tool` message carries text only, so a file delivered in
 * a tool result moves: the hook drops its marker from the tool text (the
 * handle text stays) and sends the part in a `user` message right after that
 * run of tool messages, the way pi-ai itself sends tool-result images.
 *
 * @module dsh-llm-pi-ai/native-files
 */

import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import type {
  AttachmentStore, FileAttachmentRef, FileRequestTarget, RequestFileAttachment,
} from '@deepseek-ai/dsh-attachment'

/**
 * Media types a Chat Completions route sends inline: the containers Gemini
 * documents for inline audio/video, spelled as `sniffFileMediaType` spells
 * them. Anything else (Matroska, M4A, Opus, AMR, WMA, …) keeps its handle
 * text only, because one unaccepted type fails the whole request upstream.
 */
export const GEMINI_INLINE_MEDIA_TYPES: readonly string[] = Object.freeze([
  'video/mp4', 'video/mpeg', 'video/quicktime', 'video/x-msvideo', 'video/x-flv', 'video/webm', 'video/x-ms-wmv', 'video/3gpp',
  'audio/mpeg', 'audio/wav', 'audio/aiff', 'audio/aac', 'audio/ogg', 'audio/flac',
])

/**
 * A route's native file target with its accepted media types. Restated here
 * so the adapter states the list whether or not the linked
 * `@deepseek-ai/dsh-attachment` declares `mediaTypes` yet.
 */
export type MediaFileRequestTarget = FileRequestTarget & {
  /** Media types the route accepts; absent means {@link GEMINI_INLINE_MEDIA_TYPES}. */
  readonly mediaTypes?: readonly string[]
}

/** Text that opens the user message carrying tool-result media. */
export const TOOL_RESULT_MEDIA_TEXT = 'Attached media from tool result:'

/** Text pi-ai opens its tool-result image follow-up with; media joins that message. */
const PI_TOOL_RESULT_IMAGE_TEXT = 'Attached image(s) from tool result:'

/** pi-ai's bridge between tool results and a user message under `requiresAssistantAfterToolResult`. */
const PI_TOOL_RESULT_BRIDGE = 'I have processed the tool results.'

/** Inputs that let request conversion deliver the runtime-selected files natively. */
export interface PiFileRequestContext {
  /** Route raw-byte target for one file; undefined drops the occurrence, leaving its handle text. */
  target: (ref: FileAttachmentRef) => MediaFileRequestTarget | undefined
  /** Observe one occurrence that falls back to its handle text because its bytes could not be read. */
  onDegrade?: (ref: FileAttachmentRef, reason: string) => void
  /**
   * Receives each delivered occurrence's wire part in marker order; the
   * converted context carries {@link nativeFileMarker} of the same index.
   */
  delivered: NativeFilePart[]
}

/** OpenAI-compatible Chat Completions file content part. */
export interface NativeFilePart {
  type: 'file'
  file: { file_data: string }
}

/**
 * Text part that holds one delivered file's place until the payload hook
 * replaces it. Deterministic, so identical histories convert identically, and
 * NUL-delimited, so no user-authored text block equals it.
 * @param index - position in {@link PiFileRequestContext.delivered}.
 * @returns the marker text.
 */
export function nativeFileMarker(index: number): string {
  return `\u0000dsh-native-file:${index}\u0000`
}

/**
 * Read every file the request delivers natively, once per attachment. A file
 * whose target is gone, whose read fails (including the attachment
 * provider's `ATTACHMENT_PROJECTION_UNSUPPORTED` for a media type outside the
 * target's list), or whose sniffed media type the route does not accept is
 * left out, so its occurrences keep only their handle text; cancellation
 * still propagates. The media-type check repeats here because an attachment
 * provider that predates `mediaTypes` ignores it.
 * @param messages - converted history; user- and tool-role file blocks are read.
 * @param attachments - durable provider of the verbatim bytes.
 * @param files - route target and degrade observer.
 * @param signal - request cancellation.
 * @returns request bytes by attachment id.
 */
export async function readNativeFiles(
  messages: readonly RequestMessage[],
  attachments: AttachmentStore,
  files: PiFileRequestContext,
  signal?: AbortSignal,
): Promise<ReadonlyMap<AttachmentId, RequestFileAttachment>> {
  const refs = new Map<AttachmentId, FileAttachmentRef>()
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'tool') continue
    for (const block of message.content) {
      if (block.type === 'file' && !refs.has(block.attachment.attachmentId)) {
        refs.set(block.attachment.attachmentId, block.attachment)
      }
    }
  }
  const read = new Map<AttachmentId, RequestFileAttachment>()
  for (const [id, ref] of refs) {
    let target: MediaFileRequestTarget | undefined
    try {
      target = files.target(ref)
    } catch {
      target = undefined
    }
    if (target === undefined) {
      files.onDegrade?.(ref, 'the route offers no native file target')
      continue
    }
    try {
      // An attachment provider built against an SDK without native files lacks the method.
      if (typeof attachments.readFileRequest !== 'function') {
        files.onDegrade?.(ref, 'the attachment provider cannot read request files')
        continue
      }
      const file = await attachments.readFileRequest(ref, target, signal)
      const accepted = target.mediaTypes ?? GEMINI_INLINE_MEDIA_TYPES
      if (!accepted.includes(file.mediaType)) {
        files.onDegrade?.(ref, `the route does not accept media type ${file.mediaType}`)
        continue
      }
      read.set(id, file)
    } catch (error) {
      signal?.throwIfAborted()
      files.onDegrade?.(ref, error instanceof Error ? error.message : String(error))
    }
  }
  return read
}

/**
 * The Chat Completions content part for one delivered file.
 * @param file - bytes and sniffed media type.
 * @returns the part the gateway accepts.
 */
export function nativeFilePart(file: RequestFileAttachment): NativeFilePart {
  return {
    type: 'file',
    file: { file_data: `data:${file.mediaType};base64,${Buffer.from(file.data).toString('base64')}` },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** How {@link injectNativeFiles} places tool-result media. */
export interface NativeFileInjectionOptions {
  /**
   * The route's `compat.requiresAssistantAfterToolResult`: a new media
   * message after tool results is preceded by pi-ai's own bridging
   * assistant message, exactly as pi-ai does for tool-result images.
   */
  readonly assistantAfterToolResult?: boolean
}

function isToolMessage(message: unknown): message is Record<string, unknown> {
  return isRecord(message) && message.role === 'tool'
}

/** pi-ai's tool-result image follow-up, whose image parts the moved media joins. */
function isImageFollowUp(message: unknown): message is Record<string, unknown> & { content: unknown[] } {
  if (!isRecord(message) || message.role !== 'user' || !Array.isArray(message.content)) return false
  const first: unknown = message.content[0]
  return isRecord(first) && first.type === 'text' && first.text === PI_TOOL_RESULT_IMAGE_TEXT
}

function isToolResultBridge(message: unknown): boolean {
  return isRecord(message) && message.role === 'assistant' && message.content === PI_TOOL_RESULT_BRIDGE
}

/**
 * Take the markers out of one tool message. pi-ai joins a tool result's text
 * parts with newlines, and each marker is a part of its own, so removing a
 * marker line leaves exactly the text the result has without the file.
 */
function stripToolMarkers(
  message: Record<string, unknown>,
  markers: ReadonlyMap<string, NativeFilePart>,
): { message: Record<string, unknown>; files: NativeFilePart[] } {
  const files: NativeFilePart[] = []
  const content = message.content
  if (typeof content === 'string') {
    if (!content.includes('\u0000')) return { message, files }
    const lines = content.split('\n').filter((line) => {
      const file = markers.get(line)
      if (file !== undefined) files.push(file)
      return file === undefined
    })
    if (files.length === 0) return { message, files }
    const text = lines.join('\n')
    return { message: { ...message, content: text.length > 0 ? text : '(see attached media)' }, files }
  }
  if (Array.isArray(content)) {
    const parts = (content as unknown[]).filter((part) => {
      const file = isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? markers.get(part.text) : undefined
      if (file !== undefined) files.push(file)
      return file === undefined
    })
    if (files.length > 0) return { message: { ...message, content: parts }, files }
  }
  return { message, files }
}

/**
 * Put every delivered file part into a Chat Completions payload. A marker
 * part in a user message becomes the file part in place. Markers in a run of
 * consecutive `tool` messages leave the tool text (its handle text stays) and
 * their parts, in tool-result then block order, go to the user message right
 * after the run: appended to pi-ai's "Attached image(s) from tool result:"
 * message when pi-ai added one, otherwise in a new
 * `{role:'user',content:[{type:'text',text:'Attached media from tool result:'},…]}`,
 * preceded by pi-ai's bridging assistant message when the route requires one.
 * @param payload - the request body pi-ai built.
 * @param delivered - file parts by marker index.
 * @param options - the route's tool-result ordering rule.
 * @returns a shallow-copied payload, or undefined to keep it when no marker is present.
 */
export function injectNativeFiles(
  payload: unknown,
  delivered: readonly NativeFilePart[],
  options: NativeFileInjectionOptions = {},
): unknown {
  if (delivered.length === 0 || !isRecord(payload) || !Array.isArray(payload.messages)) return undefined
  const markers = new Map(delivered.map((part, index) => [nativeFileMarker(index), part]))
  const fileOf = (part: unknown): NativeFilePart | undefined => (
    isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? markers.get(part.text) : undefined
  )
  const inPlace = (message: unknown): unknown => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message
    const parts: readonly unknown[] = message.content
    if (!parts.some(part => fileOf(part) !== undefined)) return message
    return { ...message, content: parts.map(part => fileOf(part) ?? part) }
  }
  const original: readonly unknown[] = payload.messages
  const messages: unknown[] = []
  let changed = false
  let index = 0
  while (index < original.length) {
    if (!isToolMessage(original[index])) {
      const message = inPlace(original[index])
      changed ||= message !== original[index]
      messages.push(message)
      index++
      continue
    }
    const moved: NativeFilePart[] = []
    for (; index < original.length && isToolMessage(original[index]); index++) {
      const stripped = stripToolMarkers(original[index] as Record<string, unknown>, markers)
      messages.push(stripped.message)
      moved.push(...stripped.files)
    }
    if (moved.length === 0) continue
    changed = true
    const bridged = isToolResultBridge(original[index]) ? 1 : 0
    const followUp = original[index + bridged]
    if (isImageFollowUp(followUp)) {
      if (bridged === 1) messages.push(original[index])
      messages.push({ ...followUp, content: [...followUp.content, ...moved] })
      index += bridged + 1
      continue
    }
    if (options.assistantAfterToolResult === true) messages.push({ role: 'assistant', content: PI_TOOL_RESULT_BRIDGE })
    messages.push({ role: 'user', content: [{ type: 'text', text: TOOL_RESULT_MEDIA_TEXT }, ...moved] })
  }
  return changed ? { ...payload, messages } : undefined
}
