import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentStore, type AttachmentId, type ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type {
  FileAttachmentRef,
  FileRequestTarget,
  ImageAttachmentRef,
  RequestFileAttachment,
  RequestImageAttachment,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { GEMINI_INLINE_MEDIA_TYPES, injectNativeFiles, nativeFileMarker, TOOL_RESULT_MEDIA_TEXT } from '../src/native-files.ts'
import { memoryAuth } from './auth-double.ts'
import { anthropicTextEvents, closeMockServers, mockServer, textEvents } from './mock-server.ts'

afterEach(async () => {
  await closeMockServers()
})

function ascii(text: string): number[] {
  return Array.from({ length: text.length }, (_, index) => text.charCodeAt(index))
}

/** A tiny MP4: `ftyp` box with brand `isom`, then payload bytes. */
const MP4 = Uint8Array.of(0, 0, 0, 0x18, ...ascii('ftypisom'), 0, 0, 2, 0, ...ascii('isomiso2mp41'), 7, 7, 7)
const MP4_DATA_URL = `data:video/mp4;base64,${Buffer.from(MP4).toString('base64')}`
/** A second MP4 whose payload differs, so ordering is observable. */
const MP4_SECOND = Uint8Array.of(...MP4.subarray(0, -1), 8)
const SECOND_DATA_URL = `data:video/mp4;base64,${Buffer.from(MP4_SECOND).toString('base64')}`
/** A Matroska (EBML) header: sniffed as `video/x-matroska`, which no Chat Completions route accepts inline. */
const MKV = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 9, 9, 9)

function fileRef(name: string, letter: string, bytes: number): FileAttachmentRef {
  return { attachmentId: brandString<AttachmentId>(`sha256:${letter.repeat(64)}`), name, bytes }
}

const VIDEO = fileRef('clip.mp4', 'd', MP4.byteLength)
const SECOND = fileRef('second.mp4', 'e', MP4_SECOND.byteLength)
const MATROSKA = fileRef('clip.mkv', 'f', MKV.byteLength)

const IMAGE: ImageAttachmentRef = {
  attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
}

/** Serves the two MP4s by name, Matroska bytes for any other name, and every image as one 1-byte PNG. */
class MediaStore extends AttachmentStore {
  readonly imageLimits = {
    maxImageBytes: 1, maxImagesPerMessage: 1, maxMessageImageBytes: 1, maxImagePixels: 1, maxImageDimension: 1,
    mediaTypes: ['image/png' as const],
  }

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.reject(new Error('not used'))
  }

  saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new Error('not used'))
  }

  readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return Promise.resolve({ ref, data: Uint8Array.of(1) })
  }

  override readImageRequest(value: ImageAttachmentRef): Promise<RequestImageAttachment> {
    return Promise.resolve({
      variantId: brandString<ImageVariantId>(`sha256:${'b'.repeat(64)}`),
      attachment: value,
      data: Uint8Array.of(1),
      mediaType: value.mediaType,
      bytes: 1,
      width: value.width,
      height: value.height,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: true,
    })
  }

  override async *readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    signal?.throwIfAborted()
    yield ref.name === 'second.mp4' ? MP4_SECOND : ref.name.endsWith('.mp4') ? MP4 : MKV
  }
}

/** An attachment provider that predates `FileRequestTarget.mediaTypes`: it reads any sniffed type. */
class LegacyMediaStore extends MediaStore {
  override readFileRequest(
    ref: FileAttachmentRef,
    target: FileRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestFileAttachment> {
    return super.readFileRequest(ref, { maxBytes: target.maxBytes }, signal)
  }
}

interface Harness {
  adapter: PiAiAdapter
  store: MediaStore
  degraded: { file: string; reason: string }[]
}

/**
 * A Gemini-like Chat Completions route (`media/gem`, images too) next to
 * Claude over Anthropic Messages. Request assembly is bypassed: each test
 * hands the adapter the projection request assembly makes for a natively
 * delivered tool-result file — its handle text, then the kept file block.
 */
async function harness(
  baseURL: string,
  compat: Record<string, unknown> = {},
  Store: typeof MediaStore = MediaStore,
): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(Store)
  const store = ctx.get('attachments') as MediaStore
  const degraded: { file: string; reason: string }[] = []
  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles({
      media: {
        api: 'openai-completions',
        baseURL,
        apiKeyEnv: 'PI_TEST_KEY',
        models: [{ id: 'gem', input: ['text', 'image'] }],
        ...Object.keys(compat).length === 0 ? {} : { compat },
      },
      anthropic: { apiKeyEnv: 'PI_TEST_KEY', baseURL },
    }),
    resolveApiKey: () => Promise.resolve('test-key'),
    auth: memoryAuth(),
    resolveAttachments: () => ctx.get('attachments'),
    onNativeFileDegrade: ({ file, reason }) => { degraded.push({ file, reason }) },
  })
  return { adapter, store, degraded }
}

async function drain(adapter: PiAiAdapter, options: GenerateOptions): Promise<void> {
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'finish' && chunk.reason.kind === 'error') throw new Error(JSON.stringify(chunk.reason))
  }
}

function handle(ref: FileAttachmentRef): string {
  return `[File "${ref.name}" (${ref.bytes} bytes): saved at /attachments/${ref.name}]`
}

/** What `read_media` renders, as request assembly projects it for a route that delivers the file. */
function mediaResult(callId: ToolCallId, ref: FileAttachmentRef, extra: ContentBlock[] = []): Message {
  return createToolResultMessage({
    callId,
    content: [
      { type: 'text', text: `Read video "${ref.name}"; it is shown below for the rest of this turn.` },
      { type: 'text', text: handle(ref) },
      { type: 'file', attachment: ref },
      ...extra,
    ],
    isError: false,
  })
}

function callsTo(provider: string, model: string, ...ids: ToolCallId[]): Message {
  return createAssistantMessage({
    content: ids.map(id => ({ type: 'tool-call' as const, id, name: 'read_media', arguments: '{"file_path":"clip.mp4"}' })),
    source: { provider, model },
  })
}

const ASK = createUserMessage({ content: [{ type: 'text', text: 'look again at the clip' }], source: { kind: 'user' } })
const CALL_A = brandString<ToolCallId>('call_a')
const CALL_B = brandString<ToolCallId>('call_b')

interface ChatBody { messages: { role: string; content: unknown; tool_call_id?: string }[] }

/** The request's messages after the first user message (the system prompt and question are not under test). */
function afterAsk(body: unknown): ChatBody['messages'] {
  const messages = (body as ChatBody).messages
  return messages.slice(messages.findIndex(message => message.role === 'user') + 1)
}

describe('tool-result media on Chat Completions routes', () => {
  it('moves a tool result\'s video out of the tool message into a user message after the tool run', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { adapter, store } = await harness(server.url)
    const read = vi.spyOn(store, 'readFileRequest')

    await drain(adapter, {
      provider: 'media',
      model: 'gem',
      messages: [
        ASK,
        callsTo('media', 'gem', CALL_A, CALL_B),
        createToolResultMessage({ callId: CALL_A, content: [{ type: 'text', text: 'listed 2 clips' }], isError: false }),
        mediaResult(CALL_B, VIDEO),
      ],
    })

    expect(read).toHaveBeenCalledWith(
      VIDEO,
      { maxBytes: 14 * 1024 * 1024, mediaTypes: GEMINI_INLINE_MEDIA_TYPES },
      expect.any(AbortSignal),
    )
    expect(afterAsk(server.requests[0])).toEqual([
      expect.objectContaining({ role: 'assistant' }),
      { role: 'tool', tool_call_id: 'call_a', content: 'listed 2 clips' },
      {
        role: 'tool',
        tool_call_id: 'call_b',
        content: `Read video "clip.mp4"; it is shown below for the rest of this turn.\n${handle(VIDEO)}`,
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: TOOL_RESULT_MEDIA_TEXT },
          { type: 'file', file: { file_data: MP4_DATA_URL } },
        ],
      },
    ])
    expect(JSON.stringify(server.requests[0])).not.toContain('dsh-native-file')
  })

  it('orders media by tool result, then by block, and keeps user-message media in place', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { adapter } = await harness(server.url)
    const userVideo = createUserMessage({
      content: [{ type: 'text', text: handle(SECOND) }, { type: 'file', attachment: SECOND }],
      source: { kind: 'user' },
    })

    await drain(adapter, {
      provider: 'media',
      model: 'gem',
      messages: [
        userVideo,
        callsTo('media', 'gem', CALL_A, CALL_B),
        mediaResult(CALL_A, SECOND),
        mediaResult(CALL_B, VIDEO, [{ type: 'text', text: handle(SECOND) }, { type: 'file', attachment: SECOND }]),
      ],
    })

    const messages = (server.requests[0] as ChatBody).messages
    const second = { type: 'file', file: { file_data: SECOND_DATA_URL } }
    const clip = { type: 'file', file: { file_data: MP4_DATA_URL } }
    expect(messages.find(message => message.role === 'user')?.content).toEqual([{ type: 'text', text: handle(SECOND) }, second])
    expect(messages.filter(message => message.role === 'tool').map(message => message.content)).toEqual([
      `Read video "second.mp4"; it is shown below for the rest of this turn.\n${handle(SECOND)}`,
      `Read video "clip.mp4"; it is shown below for the rest of this turn.\n${handle(VIDEO)}\n${handle(SECOND)}`,
    ])
    expect(messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: TOOL_RESULT_MEDIA_TEXT }, second, clip, second],
    })
  })

  it('joins pi-ai\'s "Attached image(s) from tool result:" message instead of adding another', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { adapter } = await harness(server.url)

    await drain(adapter, {
      provider: 'media',
      model: 'gem',
      messages: [ASK, callsTo('media', 'gem', CALL_A), mediaResult(CALL_A, VIDEO, [{ type: 'image', attachment: IMAGE }])],
    })

    const after = afterAsk(server.requests[0])
    expect(after.map(message => message.role)).toEqual(['assistant', 'tool', 'user'])
    expect(after[2]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(Uint8Array.of(1)).toString('base64')}` } },
        { type: 'file', file: { file_data: MP4_DATA_URL } },
      ],
    })
  })

  it('bridges with pi-ai\'s assistant message when the route requires one after tool results', async () => {
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const { adapter } = await harness(server.url, { requiresAssistantAfterToolResult: true })

    await drain(adapter, {
      provider: 'media',
      model: 'gem',
      messages: [ASK, callsTo('media', 'gem', CALL_A), mediaResult(CALL_A, VIDEO)],
    })
    await drain(adapter, {
      provider: 'media',
      model: 'gem',
      messages: [ASK, callsTo('media', 'gem', CALL_A), mediaResult(CALL_A, VIDEO, [{ type: 'image', attachment: IMAGE }])],
    })

    expect(afterAsk(server.requests[0]).slice(1)).toEqual([
      expect.objectContaining({ role: 'tool', tool_call_id: 'call_a' }),
      { role: 'assistant', content: 'I have processed the tool results.' },
      { role: 'user', content: [{ type: 'text', text: TOOL_RESULT_MEDIA_TEXT }, { type: 'file', file: { file_data: MP4_DATA_URL } }] },
    ])
    // pi-ai's own bridge and image message take the media; no second bridge.
    const withImage = afterAsk(server.requests[1]).slice(1)
    expect(withImage.map(message => message.role)).toEqual(['tool', 'assistant', 'user'])
    expect(withImage[2]?.content).toEqual([
      { type: 'text', text: 'Attached image(s) from tool result:' },
      expect.objectContaining({ type: 'image_url' }),
      { type: 'file', file: { file_data: MP4_DATA_URL } },
    ])
  })

  it('drops a media type outside the route\'s list, keeping the handle text and the request', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { adapter, degraded } = await harness(server.url)

    await drain(adapter, {
      provider: 'media',
      model: 'gem',
      messages: [ASK, callsTo('media', 'gem', CALL_A), mediaResult(CALL_A, MATROSKA)],
    })

    expect(afterAsk(server.requests[0]).slice(1)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call_a',
        content: `Read video "clip.mkv"; it is shown below for the rest of this turn.\n${handle(MATROSKA)}`,
      },
    ])
    expect(JSON.stringify(server.requests[0])).not.toContain('"type":"file"')
    // The attachment provider refuses the type the route's `mediaTypes` leaves out.
    expect(degraded).toEqual([
      { file: 'clip.mkv', reason: 'File "clip.mkv" is video/x-matroska, which this model request does not accept.' },
    ])
  })

  it('repeats the media-type check for an attachment provider that ignores the route\'s list', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { adapter, degraded } = await harness(server.url, {}, LegacyMediaStore)

    await drain(adapter, {
      provider: 'media',
      model: 'gem',
      messages: [ASK, callsTo('media', 'gem', CALL_A), mediaResult(CALL_A, MATROSKA)],
    })

    expect(afterAsk(server.requests[0]).slice(1)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call_a',
        content: `Read video "clip.mkv"; it is shown below for the rest of this turn.\n${handle(MATROSKA)}`,
      },
    ])
    expect(JSON.stringify(server.requests[0])).not.toContain('"type":"file"')
    expect(degraded).toEqual([{ file: 'clip.mkv', reason: 'the route does not accept media type video/x-matroska' }])
  })

  it('sends no media and does not fail when the same history goes to Claude over Messages', async () => {
    const server = await mockServer([{ events: anthropicTextEvents }])
    const { adapter, store } = await harness(server.url)
    const read = vi.spyOn(store, 'readFileRequest')

    expect(adapter.fileRequestTarget('anthropic', 'claude-sonnet-4-5', VIDEO)).toBeUndefined()
    await drain(adapter, {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      messages: [ASK, callsTo('media', 'gem', CALL_A), mediaResult(CALL_A, VIDEO)],
    })

    expect(read).not.toHaveBeenCalled()
    const body = JSON.stringify(server.requests[0])
    expect(body).toContain('File \\"clip.mp4\\"')
    expect(body).not.toContain(Buffer.from(MP4).toString('base64'))
    expect(body).not.toContain('dsh-native-file')
  })
})

describe('injectNativeFiles for tool messages', () => {
  const part = (n: number) => ({ type: 'file' as const, file: { file_data: `data:audio/mpeg;base64,${n}` } })

  it('strips marker lines from tool text and leaves payloads without tool markers alone', () => {
    const payload = {
      messages: [
        { role: 'assistant', content: null, tool_calls: [] },
        { role: 'tool', tool_call_id: 'a', content: `${nativeFileMarker(0)}\nline one\nline two\n${nativeFileMarker(1)}` },
        { role: 'user', content: 'next question' },
      ],
    }
    expect(injectNativeFiles(payload, [part(0), part(1)])).toEqual({
      messages: [
        { role: 'assistant', content: null, tool_calls: [] },
        { role: 'tool', tool_call_id: 'a', content: 'line one\nline two' },
        { role: 'user', content: [{ type: 'text', text: TOOL_RESULT_MEDIA_TEXT }, part(0), part(1)] },
        { role: 'user', content: 'next question' },
      ],
    })
    expect(injectNativeFiles({ messages: [{ role: 'tool', content: 'plain\u0000text' }] }, [part(0)])).toBeUndefined()
  })

  it('keeps a placeholder when a tool text held only markers', () => {
    expect(injectNativeFiles({ messages: [{ role: 'tool', content: nativeFileMarker(0) }] }, [part(0)])).toEqual({
      messages: [
        { role: 'tool', content: '(see attached media)' },
        { role: 'user', content: [{ type: 'text', text: TOOL_RESULT_MEDIA_TEXT }, part(0)] },
      ],
    })
  })
})
