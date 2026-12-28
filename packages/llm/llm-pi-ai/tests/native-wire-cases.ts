/** The same final-HTTP matrix runs against the independently shipped SDK versions. */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AttachmentId, AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createToolResultMessage, type ContentBlock, type RequestMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'

type File = Extract<ContentBlock, { type: 'file' }>
type Text = Extract<ContentBlock, { type: 'text' }>
interface Entry {
  attachmentId: string
  mediaId: string
  status: string
  file?: File
  handle: Text
  referenceText: string
  label: string
  rangeLabel?: string
}
export interface WireInput {
  messages: RequestMessage[]
  nativeFilePolicy?: 'legacy' | 'unique-v1'
  nativeFileOccurrences?: Entry[]
}
type Part = { type: string; text?: string; file?: { file_data: string; filename?: string }; image_url?: { url: string } }
export interface ChatBody { messages: { role: string; content: Part[] | string; tool_call_id?: string }[] }
interface Receipt { attemptId: string; stage: string; fileCount: number; files: readonly unknown[]; httpStatus?: number }
type Driver = (
  input: WireInput,
  store?: AttachmentStore,
  damage?: (body: ChatBody) => void,
  observe?: (receipt: Receipt) => void,
) => Promise<ChatBody>

const MiB = 1024 * 1024
const digest = (value: Uint8Array): string => `sha256:${createHash('sha256').update(value).digest('hex')}`
function asset(name: string, bytes: number, byte: number) {
  const data = Buffer.alloc(bytes, byte)
  data.set(Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]))
  const ref: FileAttachmentRef = { name, bytes, attachmentId: digest(data) as AttachmentId }
  return { ref, data, mediaType: 'video/mp4' }
}
type Asset = ReturnType<typeof asset>
function storeFor(assets: Asset[], fault?: (file: Asset) => Partial<Asset> | undefined) {
  const reads: string[] = []
  const store = {
    readFileRequest(ref: FileAttachmentRef) {
      reads.push(ref.attachmentId)
      const stored = assets.find(entry => entry.ref.attachmentId === ref.attachmentId)!
      const file = { ...stored, ...fault?.(stored) }
      return Promise.resolve({ attachment: ref, bytes: file.data.byteLength, mediaType: file.mediaType, data: file.data })
    },
    readImageRequest(ref: { mediaType: 'image/png' }) {
      return Promise.resolve({ variantId: `sha256:${'1'.repeat(64)}`, attachment: ref, data: Uint8Array.of(1), bytes: 1,
        width: 1, height: 1, depth: 'uchar', space: 'srgb', mediaType: ref.mediaType, hasAlpha: true })
    },
  } as unknown as AttachmentStore
  return { store, reads }
}
const text = (value: string): Text => ({ type: 'text', text: value })
const file = (ref: FileAttachmentRef): File => ({ type: 'file', attachment: ref })
const user = (content: ContentBlock[]): RequestMessage => ({ role: 'user', content })
const ask = user([text('Compare the source intervals.')])
const userText = 'User-authored status: Preselected for this request.'
const key = '0123456789ab'
const clip = (start: number, end: number) => `clip-${key}-${start}-${end}ms.mp4`

/** Make exactly the blocks a newly negotiated host hands to either version of the adapter. */
function occurrence(ref: FileAttachmentRef, mediaId: string, selected: boolean, source: string) {
  const label = `${source} · attachment ${mediaId}`
  const referenceText = `[File ${JSON.stringify(ref.name)} (${ref.bytes} bytes)] ${label}.`
  const handle = text(`${referenceText} Preselected for this request.`)
  const block = file(ref)
  const entry: Entry = { attachmentId: ref.attachmentId, mediaId, status: selected ? 'selected' : 'duplicate', label, rangeLabel: label, referenceText, handle,
    ...selected ? { file: block } : {} }
  return { entry, blocks: selected ? [handle, block] : [handle] }
}
function files(body: ChatBody) {
  return body.messages.flatMap(msg => Array.isArray(msg.content) ? msg.content.flatMap(part => part.file ?? []) : [])
}
function messagesText(body: ChatBody) {
  return body.messages.map(msg => Array.isArray(msg.content) ? msg.content.map(part => part.text ?? '').join('\n') : msg.content).join('\n')
}
const sourceId = (fileData: string) => digest(Buffer.from(fileData.split(',')[1]!, 'base64'))
const dataIds = (body: ChatBody) => files(body).map(part => sourceId(part.file_data))

function addUnexpectedFiles(body: ChatBody): void {
  const rogue: Part = { type: 'file', file: { file_data: 'data:video/mp4;base64,AA==' } }
  const message = body.messages.at(-1)!
  message.content = [...typeof message.content === 'string' ? [text(message.content)] : message.content, rogue]
  body.messages.unshift({ role: 'system', content: [text('Keep SDK text'), rogue] })
}

function checkReceipt(events: Receipt[], states: string[]): void {
  expect(events.map(event => event.stage)).toEqual(['payload', 'fetch', 'response'])
  expect(new Set(events.map(event => event.attemptId)).size).toBe(1)
  for (const event of events) expect(event).toMatchObject({ fileCount: states.length, files: states.map(state => ({ state })) })
  expect(events[2]?.httpStatus).toBe(200)
  expect(JSON.stringify(events)).not.toMatch(/\.mp4|sha256:|base64|!dsh-native-file-|Keep SDK text/u)
}

export function nativeWireCases(send: Driver): void {
  describe('verified native files in the final HTTP body', () => {
    it.each([7, 8])('ABAA at %i MiB each selects the latest eligible suffix by full ID before encoding', async (size) => {
      // Same display name and same block object reused three times, with two distinct hashes.
      const a = asset('same.mp4', size * MiB, 65)
      const b = asset('same.mp4', size * MiB, 66)
      const { store, reads } = storeFor([a, b])
      const repeated = file(a.ref)
      const body = await send({ nativeFilePolicy: 'unique-v1', messages: [user([repeated, file(b.ref), repeated, repeated])] }, store)
      const expected = size === 7 ? [b.ref.attachmentId, a.ref.attachmentId] : [a.ref.attachmentId]
      expect(dataIds(body)).toEqual(expected)
      expect(reads).toEqual(expected)
      expect(files(body).reduce((sum, part) => sum + part.file_data.split(',')[1]!.length, 0)).toBe(expected.length * 4 * Math.ceil(size * MiB / 3))
      expect(messagesText(body)).not.toContain('!dsh-native-file-')
      expect(messagesText(body)).toContain('included once')
      if (size === 8) expect(messagesText(body)).toContain('request media budget')
    })

    it('allows exactly 20 MiB of base64 and drops the earliest item one raw byte over', async () => {
      const a = asset('first.mp4', 6 * MiB, 1)
      const b = asset('last.mp4', 9 * MiB, 2)
      for (const over of [false, true]) {
        const first = over ? asset('first.mp4', a.ref.bytes + 1, 1) : a
        const body = await send({ nativeFilePolicy: 'unique-v1', messages: [user([file(first.ref), file(b.ref)])] }, storeFor([first, b]).store)
        expect(dataIds(body)).toEqual(over ? [b.ref.attachmentId] : [a.ref.attachmentId, b.ref.attachmentId])
      }
    })

    it('uses each occurrence on legacy hosts and retains range labels when only deduplication is off', async () => {
      const a = asset(clip(0, 1000), 31, 1)
      const b = asset(clip(1000, 2000), 32, 2)
      const refs = [a.ref, b.ref, a.ref, { ...a.ref, name: clip(2000, 3000) }]
      const { store, reads } = storeFor([a, b])
      const old = await send({ messages: [user(refs.map(file))] }, store)
      expect(dataIds(old)).toEqual(refs.map(ref => ref.attachmentId))
      expect(reads).toHaveLength(2)
      const ready = refs.map((ref, i) => occurrence(ref, i === 1 ? 'm2' : 'm1', true, `Clip ${i + 1}`))
      const legacy = await send({ nativeFilePolicy: 'legacy', nativeFileOccurrences: ready.map(item => item.entry),
        messages: [user(ready.flatMap(item => item.blocks))] }, store)
      expect(dataIds(legacy)).toEqual(refs.map(ref => ref.attachmentId))
      expect(files(legacy).map(part => part.filename)).toEqual(refs.map(ref => ref.name))
      expect(reads).toHaveLength(4)
    })

    it('presents a range-shaped upload with its literal name', async () => {
      const a = asset(clip(30000, 45000), 32, 1)
      const body = await send({ nativeFilePolicy: 'unique-v1', messages: [user([file(a.ref)])] }, storeFor([a]).store)
      expect(messagesText(body)).toContain(a.ref.name)
      expect(messagesText(body)).not.toContain('source 0123456789ab')
      expect(files(body)[0]!.filename).toBeUndefined()
    })

    it('adds authoritative references if middleware detached sidecar handles', async () => {
      const a = asset('original.mp4', 32, 1)
      const old = occurrence(a.ref, 'm1', false, 'First view')
      const rep = occurrence(a.ref, 'm1', true, 'Second view')
      const { store, reads } = storeFor([a])
      const body = await send({ nativeFilePolicy: 'unique-v1', nativeFileOccurrences: [old.entry, rep.entry], messages: [user([
        { ...old.entry.handle }, ...rep.blocks,
      ])] }, store)
      expect(files(body)).toEqual([])
      expect(reads).toEqual([])
      expect(messagesText(body)).toContain('First view · attachment m1 — reference only')
      expect(messagesText(body)).toContain('Second view · attachment m1 — reference only')
      expect(messagesText(body)).toContain('Media status for this request:')
    })

    it('removes an SDK file when no attachment store is available', async () => {
      const a = asset('no-store.mp4', 32, 1)
      const projected = occurrence(a.ref, 'm1', true, 'Unavailable clip')
      const events: Receipt[] = []
      const input: WireInput = { nativeFilePolicy: 'unique-v1', nativeFileOccurrences: [projected.entry], messages: [user(projected.blocks)] }
      const body = await send(input, undefined, addUnexpectedFiles, (event) => { events.push(event) })
      expect(files(body)).toEqual([])
      expect(messagesText(body)).toContain('Unavailable clip · attachment m1 — reference only in this request')
      expect(messagesText(body)).toContain('the attachment service cannot read request files')
      expect(messagesText(body)).toContain('Keep SDK text')
      checkReceipt(events, ['reference-only'])
    })

    it.each(['unique-v1', 'legacy'] as const)('removes SDK files with only omitted occurrences under %s', async (nativeFilePolicy) => {
      const a = asset('omitted.mp4', 32, 1)
      const omitted = ['over-budget', 'earlier-turn'].map((status) => {
        const entry = occurrence(a.ref, 'm1', false, 'Omitted clip').entry
        return { ...entry, status, handle: text(`${entry.referenceText} Reference only: ${status}.`) }
      })
      const events: Receipt[] = []
      const { store, reads } = storeFor([a])
      const body = await send({ nativeFilePolicy, nativeFileOccurrences: omitted, messages: [user(omitted.map(item => item.handle))] },
        store, addUnexpectedFiles, (event) => { events.push(event) })
      expect(files(body)).toEqual([])
      expect(reads).toEqual([])
      for (const { handle } of omitted) expect(messagesText(body)).toContain(handle.text)
      expect(messagesText(body)).toContain('Keep SDK text')
      checkReceipt(events, [])
    })

    it('does not attach a verifier or receipts to ordinary legacy text', async () => {
      const events: Receipt[] = []
      const body = await send({ messages: [ask] }, undefined, undefined, (event) => { events.push(event) })
      expect(messagesText(body)).toBe('Compare the source intervals.')
      expect(events).toEqual([])
    })

    it.each(['across a text part', 'after text joined onto the caption'])('rejects a user file moved %s and retains B', async (damage) => {
      const a = asset('a.mp4', 32, 1)
      const b = asset('b.mp4', 33, 2)
      const events: Receipt[] = []
      const input: WireInput = { nativeFilePolicy: 'unique-v1', messages: [user([file(a.ref), text('Unrelated text.'), file(b.ref)])] }
      const body = await send(input, storeFor([a, b]).store, (sdkBody) => {
        const parts = sdkBody.messages.at(-1)!.content as Part[]
        const i = parts.findIndex(part => /-f0!$/u.test(part.text ?? ''))
        expect(parts[i + 1]?.text).toBe('Unrelated text.')
        if (damage === 'across a text part') [parts[i], parts[i + 1]] = [parts[i + 1]!, parts[i]!]
        else {
          const [joined] = parts.splice(i + 1, 1)
          parts[i - 1]!.text = parts[i - 1]!.text! + joined!.text!
        }
      }, (event) => { events.push(event) })
      expect(dataIds(body)).toEqual([b.ref.attachmentId])
      expect(messagesText(body)).toContain('"a.mp4" — reference only in this request')
      expect(messagesText(body)).toContain('"b.mp4" — included in this request')
      expect(messagesText(body)).toContain('Unrelated text.')
      checkReceipt(events, ['reference-only', 'included'])
    })

    it.each(['metadata', 'tool args'] as const)('does not count an explanation marker hidden in %s', async (location) => {
      const a = asset('hidden-anchor.mp4', 32, 1)
      const events: Receipt[] = []
      const body = await send({ nativeFilePolicy: 'unique-v1', messages: [user([text(userText), file(a.ref)])] }, storeFor([a]).store, (sdkBody) => {
        const message = sdkBody.messages.at(-1)!
        const content = message.content as Part[]
        const i = content.findIndex(part => /-h0!$/u.test(part.text ?? ''))
        expect(i).toBeGreaterThanOrEqual(0)
        const { text: marker } = content.splice(i, 1)[0]!
        if (location === 'metadata') Object.assign(message, { metadata: { marker, keep: 7 } })
        else sdkBody.messages.unshift({ role: 'assistant', content: '', ...{ tool_calls: [{ id: 'audit', type: 'function',
          function: { name: 'check', arguments: JSON.stringify({ marker, keep: 7 }) } }] } }, { role: 'tool', content: 'Done', tool_call_id: 'audit' })
      }, (event) => { events.push(event) })
      expect(files(body)).toEqual([])
      expect(messagesText(body)).toContain('"hidden-anchor.mp4" — reference only in this request')
      expect(messagesText(body)).toContain('verify the attachment position')
      expect(messagesText(body)).toContain(userText)
      expect(messagesText(body)).not.toContain('included in this request')
      expect(JSON.stringify(body)).not.toContain('!dsh-native-file-')
      const carrying = location === 'metadata' ? body.messages.find(msg => 'metadata' in msg) : body.messages[0]
      expect(JSON.stringify(carrying)).toContain('keep')
      expect(JSON.stringify(carrying)).not.toContain('reference only in this request')
      checkReceipt(events, ['reference-only'])
    })

    it('keeps multi-tool pairing, the SDK image follow-up and the deferred PTC source labels in order', async () => {
      const a = asset(clip(30000, 45000), 35, 1)
      const b = asset(clip(45000, 60000), 42, 2)
      const alias = occurrence(a.ref, 'm1', false, 'Clip 1 · source 30000–45000 ms')
      const second = occurrence(b.ref, 'm2', true, 'Clip 2 · source 45000–60000 ms')
      // Another source interval happens to contain the same bytes.
      const deferred = occurrence({ ...a.ref, name: clip(60000, 75000) }, 'm1', true, 'Clip 3 · source 60000–75000 ms')
      const image = { type: 'image', attachment: { attachmentId: `sha256:${'0'.repeat(64)}`, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } } as ContentBlock
      const called = { role: 'assistant', id: 'calls', source: {}, content: ['one', 'two'].map(id => ({ type: 'tool-call', name: 'read_media', id, arguments: '{}' })) } as unknown as RequestMessage
      const tool = (id: string, content: ContentBlock[]) => ({
        ...createToolResultMessage({ callId: id as ToolCallId, content: [], isError: false }),
        content,
      })
      const body = await send({ nativeFilePolicy: 'unique-v1', nativeFileOccurrences: [alias.entry, second.entry, deferred.entry],
        messages: [ask, called, tool('one', [text('First tool'), ...alias.blocks, image]),
          tool('two', [text('Second tool'), ...second.blocks, text('Keep trailing tool output.')]),
          { ...user([text('PTC deferred'), ...deferred.blocks]), source: { kind: 'ptc-mode' } } as unknown as RequestMessage] }, storeFor([a, b]).store)
      expect(body.messages.map(item => item.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user', 'user'])
      expect(body.messages.filter(item => item.role === 'tool').map(item => item.tool_call_id)).toEqual(['one', 'two'])
      expect(body.messages[2]!.content).toContain('30000–45000 ms')
      expect(body.messages[2]!.content).toContain('same content as m1')
      expect(body.messages[3]!.content).toContain('Keep trailing tool output.')
      expect(dataIds(body)).toEqual([b.ref.attachmentId, a.ref.attachmentId])
      const follow = body.messages[4]!.content as Part[]
      expect(follow.map(part => part.type)).toEqual(['text', 'image_url', 'text', 'file'])
      expect(follow[2]!.text).toContain('source 45000–60000 ms')
      expect(follow[2]!.text).toContain(b.ref.name)
      expect(follow[3]!.file!.filename).toBe(b.ref.name)
      const ptc = body.messages[5]!.content as Part[]
      expect(ptc.at(-2)!.text).toContain('60000–75000 ms')
      expect(ptc.at(-1)!.file!.filename).toBe(clip(60000, 75000))
      expect(messagesText(body)).not.toContain('Preselected')
    })

    it.each(['missing store', 'read failure', 'wrong length', 'wrong kind', 'wrong digest'])('makes %s visible to every alias', async (fault) => {
      const a = asset(clip(30000, 45000), 35, 1)
      const first = occurrence(a.ref, 'm1', false, 'source 30000–45000 ms')
      const second = occurrence({ ...a.ref, name: clip(45000, 60000) }, 'm1', true, 'source 45000–60000 ms')
      const { store } = storeFor([a], () => {
        if (fault === 'read failure') throw new Error('secret https://invalid.test/?token=PRIVATE')
        if (fault === 'wrong length') return { data: Buffer.alloc(32) }
        if (fault === 'wrong kind') return { mediaType: 'audio/mpeg' }
        return { data: Buffer.alloc(a.ref.bytes) }
      })
      const body = await send({ nativeFilePolicy: 'unique-v1', nativeFileOccurrences: [first.entry, second.entry],
        messages: [user([text(userText), ...first.blocks, ...second.blocks])] }, fault === 'missing store' ? undefined : store)
      expect(files(body)).toEqual([])
      const feedback = messagesText(body)
      expect(feedback.match(/reference only in this request/g)).toHaveLength(2)
      expect(feedback).toContain('30000–45000 ms')
      expect(feedback).toContain('45000–60000 ms')
      expect(feedback).toContain(userText)
      expect(feedback).not.toContain('PRIVATE')
      expect(feedback).not.toContain('!dsh-native-file-')
    })

    it.each(['missing', 'duplicate', 'joined', 'truncated', 'extra file', 'reordered'])('reconciles %s SDK marker positions before fetch', async (damage) => {
      const a = asset('a.mp4', 32, 1)
      const b = asset('b.mp4', 33, 2)
      const body = await send({ nativeFilePolicy: 'unique-v1', messages: [user([file(a.ref), file(b.ref)])] }, storeFor([a, b]).store, (sdkBody) => {
        const parts = sdkBody.messages.at(-1)!.content as Part[]
        const indices = parts.flatMap((part, index) => /-f\d+!$/u.test(part.text ?? '') ? [index] : [])
        expect(indices).toHaveLength(2)
        const [i, j] = indices as [number, number]
        if (damage === 'missing') parts.splice(i, 1)
        if (damage === 'duplicate') parts.splice(i, 0, { ...parts[i]! })
        if (damage === 'joined') parts[i]!.text = `SDK joined this:${parts[i]!.text}`
        if (damage === 'truncated') parts[i]!.text = parts[i]!.text!.slice(0, -1)
        if (damage === 'extra file') parts.push({ type: 'file', file: { file_data: 'data:video/mp4;base64,AA==' } })
        if (damage === 'reordered') [parts[i], parts[j]] = [parts[j]!, parts[i]!]
      })
      expect(dataIds(body)).toEqual(damage === 'reordered' || damage === 'extra file' ? [] : [b.ref.attachmentId])
      expect(messagesText(body)).toContain('reference only in this request')
      expect(messagesText(body)).toContain('verify the attachment position')
      expect(JSON.stringify(body)).not.toContain('!dsh-native-file-')
    })

    it('records actual HTTP stages per attempt with bounded metadata', async () => {
      const a = asset('private-name.mp4', 32, 1)
      const events: Receipt[] = []
      const input: WireInput = { nativeFilePolicy: 'unique-v1', messages: [user([text('private question'), file(a.ref)])] }
      await send(input, storeFor([a]).store, undefined, (event) => { events.push(event) })
      await send(input, undefined, undefined, (event) => { events.push(event) })
      expect(events.map(event => event.stage)).toEqual(['payload', 'fetch', 'response', 'payload', 'fetch', 'response'])
      expect(events[0]!.attemptId).toBe(events[2]!.attemptId)
      expect(events[0]!.attemptId).not.toBe(events[3]!.attemptId)
      expect(events[2]).toMatchObject({ httpStatus: 200, fileCount: 1, files: [{ position: 1, mediaId: 'm1', state: 'included', bytes: 32 }] })
      expect(events[5]).toMatchObject({ httpStatus: 200, files: [{ state: 'reference-only' }] })
      expect(JSON.stringify(events)).not.toMatch(/private-name|private question|sha256:|base64|token|https?:/u)
    })
  })
}
