/** Request-local projection and final Chat Completions file/handle reconciliation. Mirrored in llm-pi-ai. */
import { createHash, randomUUID } from 'node:crypto'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  isRecord,
  mapMediaText,
  placeNativeFiles,
  stripVisibleNativeFiles,
  type NativeFilePart,
} from './file-placement.js'

type FileBlock = Extract<ContentBlock, { type: 'file' }>
type TextBlock = Extract<ContentBlock, { type: 'text' }>
type MediaRole = 'tool' | 'user'
interface Occurrence {
  readonly attachmentId: string
  readonly mediaId: string
  readonly status: string
  readonly handle: TextBlock
  readonly file?: FileBlock
  readonly label: string
  readonly rangeLabel?: string
  readonly referenceText: string
}
// Optional structural intersection: the account plugin also compiles with the published pre-fork peer.
type ProjectedRequest = GenerateOptions & {
  readonly nativeFilePolicy?: 'legacy' | 'unique-v1'
  readonly nativeFileOccurrences?: readonly Occurrence[]
}

interface Target { maxBytes: number; mediaTypes?: readonly string[] }
interface FileRead { attachment?: FileAttachmentRef; data: Uint8Array; mediaType: string; bytes: number }

/** Only request-local ordinal, anonymous media ID and byte count enter debug diagnostics. */
interface ReceiptFile { position: number; mediaId: string; bytes: number; state: 'included' | 'reference-only' | 'shared' }
/** Bounded file-delivery diagnostics for one stage of a provider request. */
export interface NativeFileReceipt {
  attemptId: string
  stage: 'payload' | 'fetch' | 'response'
  fileCount: number
  files: readonly ReceiptFile[]
  httpStatus?: number
}
/**
 * Correlate file diagnostics across a single request attempt without logging file content.
 * @param observe - optional diagnostics sink; failures do not affect the request.
 * @returns stage callbacks, or undefined when no sink is configured.
 */
export function fileReceiptAttempt(observe?: (receipt: NativeFileReceipt) => void): {
  payload: (files: ReceiptFile[]) => void
  fetching: () => void
  responded: (status: number) => void
} | undefined {
  if (!observe) return undefined
  const attemptId = randomUUID()
  let snapshot: Pick<NativeFileReceipt, 'fileCount' | 'files'> | undefined
  const emit = (stage: NativeFileReceipt['stage'], httpStatus?: number): void => {
    if (!snapshot) return
    try {
      observe({ attemptId, ...snapshot, stage, ...(httpStatus === undefined ? {} : { httpStatus }) })
    } catch { /* observers never change transport */ }
  }
  return {
    payload: (files: ReceiptFile[]) => {
      snapshot = { fileCount: files.length, files: files.slice(0, 64) }
      emit('payload')
    },
    fetching: () => { emit('fetch') },
    responded: (status: number) => { emit('response', status) },
  }
}
interface ReadOptions {
  attachments?: AttachmentStore | undefined
  target: (ref: FileAttachmentRef) => Target | undefined
  mediaTypes: readonly string[]
  modalities?: readonly string[] | undefined
  maxBytes: number
  maxEncoded: number
  onDegrade?: (mediaId: string, reason: string) => void
  signal: AbortSignal
}

interface Slot {
  file: FileBlock
  role: MediaRole
  mediaId: string
  label: string
  range: boolean
  target?: Target
  reason?: string
  /** Other occurrence using these bytes, set only for a direct unprojected repeat. */
  representative?: Slot
  part?: NativeFilePart
}

const mismatch = 'the stored attachment does not match its reference'
const mapping = 'the SDK could not verify the attachment position'
const budget = 'the request media budget is full; read this attachment separately'
const noSelection = 'the selected attachment is missing from this request'
const clipName = /^clip-([a-f0-9]{12})-(\d+)-(\d+)ms\.mp4$/u
const kindOf = (name: string): string | undefined => {
  if (/\.(?:mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|3gp|flv|wmv)$/iu.test(name)) return 'video'
  if (/\.(?:mp3|wav|m4a|aac|flac|ogg|oga|opus|aiff|aif|amr|wma)$/iu.test(name)) return 'audio'
  return undefined
}
const text = (value: string): TextBlock => ({ type: 'text', text: value })
const referenceOnly = (label: string, why: string): string => `${label} — reference only in this request (${why}).`

function describe(ref: FileAttachmentRef, mediaId: string, occurrence?: Occurrence): string {
  const range = occurrence?.rangeLabel && clipName.exec(ref.name)
  const name = JSON.stringify(ref.name)
  const label = occurrence?.rangeLabel ?? occurrence?.label ?? `Attachment ${mediaId}`
  // Keep source interval and name adjacent to the bytes, including when the SDK moves a tool result.
  if (range && !label.includes(ref.name)) return `${label} · source ${range[1]} [${range[2]}, ${range[3]}) ms · ${name}`
  return label.includes(ref.name) ? label : `${label} · ${name}`
}

function eligibleTarget(slot: Slot, options: ReadOptions): void {
  const ref = slot.file.attachment
  let target: Target | undefined
  try { target = options.target(ref) } catch { /* an unavailable route retains the reference */ }
  const kind = kindOf(ref.name)
  const unsupportedKind = !kind || (options.modalities !== undefined && !options.modalities.includes(kind))
  if (target === undefined || !Number.isSafeInteger(target.maxBytes) || target.maxBytes < 0 || unsupportedKind) {
    slot.reason = 'the route does not support this attachment'
  } else if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 0) slot.reason = mismatch
  else if (ref.bytes > Math.min(target.maxBytes, options.maxBytes)) slot.reason = 'the single-file size limit was exceeded'
  else slot.target = { maxBytes: Math.min(target.maxBytes, options.maxBytes), mediaTypes: target.mediaTypes ?? options.mediaTypes }
}

/** A projected request can only lose files here. For a direct call, choose the last eligible occurrence per ID. */
function select(slots: Slot[], unique: boolean, options: ReadOptions): Map<string, Slot> {
  const last = new Map<string, Slot>()
  const conflicts = new Set<string>()
  for (const slot of slots) {
    if (slot.reason) continue
    eligibleTarget(slot, options)
    if (slot.reason) continue
    const ref = slot.file.attachment
    const previous = last.get(ref.attachmentId)
    const conflictingSize = previous !== undefined && previous.file.attachment.bytes !== ref.bytes
    const conflictingKind = previous !== undefined && kindOf(previous.file.attachment.name) !== kindOf(ref.name)
    if (conflictingSize || conflictingKind) conflicts.add(ref.attachmentId)
    last.set(ref.attachmentId, slot)
  }
  let total = 0
  const candidates: Slot[] = []
  for (const slot of slots) {
    if (slot.reason) continue
    const ref = slot.file.attachment
    const representative = last.get(ref.attachmentId)
    if (representative === undefined) {
      slot.reason = mismatch
      continue
    }
    if (conflicts.has(ref.attachmentId)) slot.reason = mismatch
    else if (unique && slot !== representative) slot.representative = representative
    else {
      candidates.push(slot)
      total += 4 * Math.ceil(ref.bytes / 3)
    }
  }
  for (const slot of candidates) {
    if (total <= options.maxEncoded) break
    slot.reason = budget
    total -= 4 * Math.ceil(slot.file.attachment.bytes / 3)
  }
  // A projected representative can lose its target. Its aliases must receive that same cause.
  for (const slot of slots) if (!last.has(slot.file.attachment.attachmentId)) last.set(slot.file.attachment.attachmentId, slot)
  return last
}

async function readSelected(slots: readonly Slot[], options: ReadOptions): Promise<void> {
  const read = (options.attachments as {
    readFileRequest?: (ref: FileAttachmentRef, target: Target, signal: AbortSignal) => Promise<FileRead>
  } | undefined)?.readFileRequest
  const byId = new Map<string, NativeFilePart | string>()
  for (const slot of slots) {
    if (slot.reason || slot.representative) continue
    options.signal.throwIfAborted()
    const ref = slot.file.attachment
    const target = slot.target
    if (target === undefined) {
      slot.reason = mismatch
      continue
    }
    let result = byId.get(ref.attachmentId)
    if (!result) {
      if (typeof read !== 'function') result = 'the attachment service cannot read request files'
      else {
        try {
          const file = await read.call(options.attachments, ref, target, options.signal)
          options.signal.throwIfAborted()
          if (!(file.data instanceof Uint8Array) || file.data.byteLength !== ref.bytes || file.bytes !== ref.bytes
            || file.attachment?.attachmentId !== ref.attachmentId || file.attachment.bytes !== ref.bytes) result = mismatch
          else if (!target.mediaTypes?.includes(file.mediaType) || file.mediaType.split('/')[0] !== kindOf(ref.name)) {
            result = 'the stored media type does not match this file or route'
          } else if (/^sha256:[a-f0-9]{64}$/u.test(ref.attachmentId)
            && `sha256:${createHash('sha256').update(file.data).digest('hex')}` !== ref.attachmentId) result = mismatch
          else result = { type: 'file', file: { file_data: `data:${file.mediaType};base64,${Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength).toString('base64')}` } }
        } catch (error) {
          options.signal.throwIfAborted()
          // Attachment backends may include paths, signed URLs or other private details in thrown messages.
          const code = isRecord(error) ? error.code : undefined
          result = code === 'ATTACHMENT_CORRUPT' ? mismatch : code === 'ATTACHMENT_PROJECTION_UNSUPPORTED'
            ? 'the stored media type or size is unsupported' : 'the stored attachment could not be read'
        }
      }
      byId.set(ref.attachmentId, result)
    }
    if (typeof result === 'string') slot.reason = result
    else slot.part = slot.range ? { ...result, file: { ...result.file, filename: ref.name } } : result
  }
}

/** Projected messages and the marker operations bound to their verified file data. */
export interface VerifiedFiles {
  messages: RequestMessage[]
  isMarker: (value: string) => boolean
  inject: (payload: unknown, assistantAfterToolResult?: boolean, written?: (files: ReceiptFile[]) => void) => unknown
}

interface Caption { marker: string; slot: Slot; role: MediaRole; label: string; duplicate: boolean; anchor: boolean }

/** Replace only this attempt's tokens, wherever the SDK stored a string. Original payload/history stay immutable. */
function mapStrings(value: unknown, visit: (value: string) => string): unknown {
  if (typeof value === 'string') return visit(value)
  if (Array.isArray(value)) return value.map((part: unknown) => mapStrings(part, visit))
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, visit)]))
}

function receiptFiles(slots: readonly Slot[], invalid: ReadonlySet<Slot>): ReceiptFile[] {
  return slots.map((slot, index) => {
    const rep = slot.representative ?? slot
    return { position: index + 1, mediaId: /^m[1-9]\d*$/u.test(slot.mediaId) ? slot.mediaId : `m${index + 1}`,
      bytes: Number.isSafeInteger(slot.file.attachment.bytes) && slot.file.attachment.bytes >= 0 ? slot.file.attachment.bytes : 0,
      state: rep.part && !invalid.has(rep) ? (slot.representative ? 'shared' : 'included') : 'reference-only' }
  })
}

/** Files in an actual SDK-supplied content array, not similarly spelled text inside tool arguments. */
function payloadFiles(payload: unknown): unknown[] {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return []
  return (payload.messages as unknown[]).flatMap(message => isRecord(message) && Array.isArray(message.content)
    ? (message.content as unknown[]).filter(part => isRecord(part) && part.type === 'file') : [])
}

interface MarkerLocation { role: MediaRole; messageIndex: number; contentIndex: number; offset: number; atEnd: boolean }

function paired(anchor: MarkerLocation, file: MarkerLocation | undefined): boolean {
  if (!file || anchor.role !== file.role || anchor.messageIndex !== file.messageIndex) return false
  if (file.role === 'user') return anchor.atEnd && anchor.contentIndex >= 0 && file.contentIndex === anchor.contentIndex + 1
  // The SDK can join a tool's text and put all of its file lines after it.
  return anchor.contentIndex < file.contentIndex || (anchor.contentIndex === file.contentIndex && anchor.offset < file.offset)
}

function reconciler(prefix: string, markers: Map<string, Slot>, captions: readonly Caption[], slots: Slot[], onDegrade: ReadOptions['onDegrade']): VerifiedFiles['inject'] {
  return (payload, assistantAfterToolResult = false, written) => {
    const owners = new Map<Slot, number>()
    const invalid = new Set<Slot>()
    const ordered: Slot[] = []
    // A changed envelope might put text outside messages. Do not start a request carrying opaque tokens.
    if (!isRecord(payload) || !Array.isArray(payload.messages)) throw /* plain-error: pi-ai turns an onPayload throw into a failed request with this message; nothing routes on it. */ new Error('Unable to verify the Chat Completions message envelope.')
    if (!markers.size) {
      const messages = stripVisibleNativeFiles(payload.messages)
      written?.(receiptFiles(slots, invalid))
      return messages ? { ...payload, messages } : undefined
    }
    // First inspect the exact positions the placement routine supports. Never send a best-effort partial substitution.
    placeNativeFiles(payload, (value, role, index) => {
      const slot = markers.get(value)
      if (!slot) return undefined
      if (slot.role !== role || owners.has(slot)) invalid.add(slot)
      owners.set(slot, index)
      ordered.push(slot)
      return []
    })
    const counts = new Map<string, number>()
    const locations = new Map<string, MarkerLocation>()
    const tokens = new RegExp(`${prefix}(?:f|h)\\d+!`, 'gu')
    mapMediaText(payload.messages, (value, role, messageIndex, contentIndex) => {
      if (value.includes(prefix)) for (const match of value.matchAll(tokens)) {
        const token = match[0]
        counts.set(token, (counts.get(token) ?? 0) + 1)
        locations.set(token, { role, messageIndex, contentIndex, offset: match.index, atEnd: match.index + token.length === value.length })
      }
      return value
    })
    for (const [marker, slot] of markers) if (counts.get(marker) !== 1 || !owners.has(slot)) invalid.add(slot)
    const absent: Caption[] = []
    const fileLocation = new Map([...markers].map(([marker, slot]) => [slot, locations.get(marker)]))
    for (const caption of captions) {
      const anchor = locations.get(caption.marker)
      if (!anchor || anchor.role !== caption.role) {
        invalid.add(caption.slot)
        absent.push(caption)
      } else if (counts.get(caption.marker) !== 1 || (caption.anchor && !paired(anchor, fileLocation.get(caption.slot)))) {
        invalid.add(caption.slot)
      }
    }
    const actual = ordered.filter(slot => !invalid.has(slot))
    if ([...markers.values()].filter(slot => !invalid.has(slot)).some((slot, i) => slot !== actual[i])) {
      for (const slot of markers.values()) invalid.add(slot)
    }
    const placement = placeNativeFiles(payload, (value, role) => {
      const slot = markers.get(value)
      if (!slot) return undefined
      if (invalid.has(slot)) return []
      const part = slot.part
      if (part === undefined) return []
      return role === 'tool' || slot.range ? [text(slot.label), part] : [part]
    }, assistantAfterToolResult)
    let messages: unknown[] = isRecord(placement) && Array.isArray(placement.messages) ? placement.messages : payload.messages
    const expected = [...markers.values()].filter(slot => !invalid.has(slot))
    const materialized = payloadFiles({ messages })
    if (materialized.length !== expected.length || materialized.some((part, index) => part !== expected[index]?.part)) {
      // Unexpected native part or a changed SDK layout. Keep original message and tool structure and clear all media.
      for (const slot of markers.values()) invalid.add(slot)
      messages = stripVisibleNativeFiles(payload.messages) ?? payload.messages
    }
    const status = new Map<string, string>()
    for (const caption of captions) {
      const delivery = caption.duplicate ? `same content as ${caption.slot.mediaId}, included once` : 'included'
      status.set(caption.marker, invalid.has(caption.slot) ? referenceOnly(caption.label, mapping) : `${caption.label} — ${delivery} in this request.`)
    }
    for (const caption of absent) status.delete(caption.marker)
    for (const slot of invalid) onDegrade?.(slot.mediaId, mapping)
    const residue = new RegExp(`${prefix.slice(1)}(?:[fh]\\d*!?)?`, 'gu')
    messages = mapMediaText(messages, value => value.includes(prefix) ? value.replace(tokens, token => status.get(token) ?? '') : value)
    // A token copied into metadata or arguments is never expanded into a caption there.
    const cleaned = mapStrings({ ...payload, messages }, value => value.includes(prefix.slice(1))
      ? value.replace(tokens, '').replace(residue, '') : value) as Record<string, unknown>
    if (absent.length) {
      const output = cleaned.messages as unknown[]
      if (assistantAfterToolResult && isRecord(output.at(-1)) && (output.at(-1) as Record<string, unknown>).role === 'tool') {
        output.push({ role: 'assistant', content: 'I have processed the tool results.' })
      }
      output.push({ role: 'user', content: [...new Set(absent.map(item => referenceOnly(item.label, mapping)))].join('\n') })
    }
    written?.(receiptFiles(slots, invalid))
    return cleaned
  }
}

/**
 * Prepare only the blocks already handed to this adapter.
 * @param request - projected messages with their native file policy and occurrence data.
 * @param options - attachment access and model-specific file limits.
 * @returns prepared messages and substitutions, or undefined to retain the legacy delivery path.
 */
export async function prepareVerifiedFiles(request: ProjectedRequest, options: ReadOptions): Promise<VerifiedFiles | undefined> {
  if (request.nativeFilePolicy !== 'unique-v1' && (request.nativeFilePolicy !== 'legacy' || !request.nativeFileOccurrences)) return undefined
  const occurrences = request.nativeFileOccurrences
  const fileEntries = new Map<FileBlock, Occurrence>()
  for (const item of occurrences ?? []) {
    if (item.file !== undefined && item.status === 'selected') fileEntries.set(item.file, item)
  }
  const handles = new Map(occurrences?.filter(item => item.status === 'selected' || item.status === 'duplicate').map(item => [item.handle, item]))
  const missing = new Map(handles)
  const slots: Slot[] = []
  const at = new Map<FileBlock, Slot>()
  const originalToSlot = new Map<FileBlock, Slot>()
  const ids = new Map<string, string>()
  const messages = request.messages.map((message) => {
    if (message.role !== 'user' && message.role !== 'tool') return message
    const role = message.role
    return { ...message, content: message.content.map((block, position) => {
      if (block.type === 'text') missing.delete(block)
      if (block.type !== 'file') return block
      const ref = block.attachment
      const entry = fileEntries.get(block)
      const mediaId = entry?.mediaId ?? ids.get(ref.attachmentId) ?? `m${ids.size + 1}`
      ids.set(ref.attachmentId, mediaId)
      // A caller may reuse the very same block object in multiple positions. Give each placement its own identity.
      const file = { ...block }
      const slot: Slot = { file, role, mediaId, label: describe(ref, mediaId, entry), range: !!entry?.rangeLabel }
      if ((request as { purpose?: unknown }).purpose !== undefined) slot.reason = 'auxiliary requests use file references'
      else if (occurrences && (!entry || entry.attachmentId !== ref.attachmentId || message.content[position - 1] !== entry.handle)) {
        slot.reason = noSelection
      }
      slots.push(slot)
      at.set(file, slot)
      originalToSlot.set(block, slot)
      return file
    }) }
  })
  if (!slots.length && !occurrences?.length) return undefined
  const detached = [...missing.values()]
  if (detached.length) {
    const affected = new Set(detached.map(item => item.attachmentId))
    for (const slot of slots) if (affected.has(slot.file.attachment.attachmentId)) slot.reason = mapping
  }
  const last = select(slots, request.nativeFilePolicy === 'unique-v1', options)
  await readSelected(slots, options)
  const prefix = `!dsh-native-file-${randomUUID()}-`
  const markers = new Map<string, Slot>()
  const captions: Caption[] = []
  const feedback = (slot: Slot | undefined, role: MediaRole, label: string, duplicate: boolean, anchor: boolean): string => {
    const rep = slot?.representative ?? slot
    if (!rep?.part) return referenceOnly(label, rep?.reason ?? noSelection)
    const marker = `${prefix}h${captions.length}!`
    captions.push({ marker, slot: rep, role, label, duplicate, anchor })
    return marker
  }
  for (const slot of slots) if (slot.reason) options.onDegrade?.(slot.mediaId, slot.reason)
  const projected: RequestMessage[] = messages.map((message) => {
    if (message.role !== 'tool' && message.role !== 'user') return message
    return { ...message, content: message.content.flatMap((block): ContentBlock[] => {
      const entry = block.type === 'text' && handles.get(block)
      if (entry) {
        const slot = entry.file ? originalToSlot.get(entry.file) : last.get(entry.attachmentId)
        return [text(`${entry.referenceText}\n${feedback(slot, message.role, entry.label, entry.status === 'duplicate', entry.status === 'selected')}`)]
      }
      if (block.type !== 'file') return [block]
      const slot = at.get(block)
      if (slot === undefined) return [text(referenceOnly(JSON.stringify(block.attachment.name), noSelection))]
      const parts: TextBlock[] = []
      // Direct adapter calls have no host handle. Give each position its own authoritative status line.
      if (!occurrences || (slot.part === undefined && slot.reason === noSelection)) {
        parts.push(text(feedback(slot, message.role, slot.label, slot.representative !== undefined, slot.representative === undefined)))
      }
      if (slot.part) {
        const marker = `${prefix}f${markers.size}!`
        markers.set(marker, slot)
        parts.push(text(marker))
      }
      return parts
    }) }
  })
  if (detached.length) {
    // If middleware cloned or removed the generated handles, their lookalikes may be user text. Leave them alone.
    projected.push({ role: 'user', content: [text(`Media status for this request:\n${detached.map(item => referenceOnly(item.label, mapping)).join('\n')}`)] })
  }
  return {
    messages: projected,
    isMarker: value => markers.has(value),
    inject: reconciler(prefix, markers, captions, slots, options.onDegrade),
  }
}
