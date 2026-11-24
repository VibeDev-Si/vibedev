/**
 * Native audio/video file delivery for Chat Completions routes. pi-ai's
 * Context has no file content, so conversion leaves one marker text part where
 * each delivered file belongs and the payload hook swaps every marker for an
 * OpenAI-compatible `file` content part carrying the bytes as a data URL.
 *
 * @module dsh-llm-pi-ai/native-files
 */

import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import type {
  AttachmentStore, FileAttachmentRef, FileRequestTarget, RequestFileAttachment,
} from '@deepseek-ai/dsh-attachment'

/** Inputs that let request conversion deliver the runtime-selected files natively. */
export interface PiFileRequestContext {
  /** Route raw-byte target for one file; undefined drops the occurrence, leaving its handle text. */
  target: (ref: FileAttachmentRef) => FileRequestTarget | undefined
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
 * whose target is gone or whose read fails is left out, so its occurrences
 * keep only their handle text; cancellation still propagates.
 * @param messages - converted history; only user-role file blocks are read.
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
    if (message.role !== 'user') continue
    for (const block of message.content) {
      if (block.type === 'file' && !refs.has(block.attachment.attachmentId)) {
        refs.set(block.attachment.attachmentId, block.attachment)
      }
    }
  }
  const read = new Map<AttachmentId, RequestFileAttachment>()
  for (const [id, ref] of refs) {
    let target: FileRequestTarget | undefined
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
      read.set(id, await attachments.readFileRequest(ref, target, signal))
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

/**
 * Replace every marker text part in a Chat Completions payload with its file part.
 * @param payload - the request body pi-ai built.
 * @param delivered - file parts by marker index.
 * @returns a shallow-copied payload, or undefined to keep it when no marker is present.
 */
export function injectNativeFiles(payload: unknown, delivered: readonly NativeFilePart[]): unknown {
  if (delivered.length === 0 || !isRecord(payload) || !Array.isArray(payload.messages)) return undefined
  const markers = new Map(delivered.map((part, index) => [nativeFileMarker(index), part]))
  const fileOf = (part: unknown): NativeFilePart | undefined => (
    isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? markers.get(part.text) : undefined
  )
  const original: readonly unknown[] = payload.messages
  const messages = original.map((message) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message
    const parts: readonly unknown[] = message.content
    if (!parts.some(part => fileOf(part) !== undefined)) return message
    return { ...message, content: parts.map(part => fileOf(part) ?? part) }
  })
  return messages.some((message, index) => message !== original[index]) ? { ...payload, messages } : undefined
}
