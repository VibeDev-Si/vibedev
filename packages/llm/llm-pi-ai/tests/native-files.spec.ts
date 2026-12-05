import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentStore, type AttachmentId } from '@deepseek-ai/dsh-attachment'
import type {
  FileAttachmentRef,
  ImageAttachmentRef,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message, PreparedAdapterCall, ToolCallId } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { GEMINI_INLINE_MEDIA_TYPES, injectNativeFiles, nativeFileMarker } from '../src/native-files.ts'
import { assemble } from './assemble.ts'
import { memoryAuth } from './auth-double.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

afterEach(async () => {
  await closeMockServers()
})

function ascii(text: string): number[] {
  return Array.from({ length: text.length }, (_, index) => text.charCodeAt(index))
}

/** A tiny MP4: `ftyp` box with brand `isom`, then payload bytes. */
const MP4 = Uint8Array.of(0, 0, 0, 0x18, ...ascii('ftypisom'), 0, 0, 2, 0, ...ascii('isomiso2mp41'), 7, 7, 7)
const MP4_BASE64 = Buffer.from(MP4).toString('base64')
const MP4_DATA_URL = `data:video/mp4;base64,${MP4_BASE64}`

const VIDEO: FileAttachmentRef = {
  attachmentId: brandString<AttachmentId>(`sha256:${createHash('sha256').update(MP4).digest('hex')}`),
  name: 'clip.mp4',
  bytes: MP4.byteLength,
}

/** Streams the stored MP4 for every file; `readFileRequest` stays the base class's. */
class VideoStore extends AttachmentStore {
  readonly imageLimits = {
    maxImageBytes: 1, maxImagesPerMessage: 1, maxMessageImageBytes: 1, maxImagePixels: 1, maxImageDimension: 1,
    mediaTypes: ['image/png' as const],
  }

  failing = false

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.reject(new Error('not used'))
  }

  saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new Error('not used'))
  }

  readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return Promise.reject(new Error('not used'))
  }

  override async *readFileStream(_ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    signal?.throwIfAborted()
    if (this.failing) throw new Error('object missing')
    yield MP4.subarray(0, 10)
    yield MP4.subarray(10)
  }
}

/**
 * pi-ai's model vocabulary has no audio/video modality, so the route under
 * test adds `video` to the resolved metadata the way a media-capable adapter
 * declares it; `video` toggles that declaration between requests.
 */
class MediaPiAiAdapter extends PiAiAdapter {
  video = true

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const call = await super.prepareCall(provider, model, signal)
    if (!this.video) return call
    return { ...call, model: { ...call.model, inputModalities: [...call.model.inputModalities ?? [], 'video'] } }
  }
}

async function harness(baseURL: string): Promise<{ ctx: Context; adapter: MediaPiAiAdapter; store: VideoStore }> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(VideoStore)
  const store = ctx.get('attachments') as VideoStore
  const adapter = new MediaPiAiAdapter({
    profiles: () => resolveProfiles({ deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL } }),
    resolveApiKey: () => Promise.resolve('test-key'),
    auth: memoryAuth(),
    resolveAttachments: () => ctx.get('attachments'),
  })
  ctx.llm.registerAdapter(['deepseek'], adapter)
  return { ctx, adapter, store }
}

function videoTurn(): Message {
  return createUserMessage({
    content: [{ type: 'text', text: 'what happens in this clip?' }, { type: 'file', attachment: VIDEO }],
    source: { kind: 'user' },
  })
}

interface ChatBody { messages: { role: string; content: unknown }[] }

function userParts(body: unknown): unknown[] {
  const messages = (body as ChatBody).messages.filter(message => message.role === 'user')
  return messages.flatMap((message): unknown[] => Array.isArray(message.content) ? message.content as unknown[] : [message.content])
}

/** Asymmetric matcher for text containing `text`. */
function containing(text: string): unknown {
  return expect.stringContaining(text)
}

/** The handle line request assembly renders for the test video. */
const VIDEO_HANDLE = { type: 'text', text: containing('File "clip.mp4"') }

describe('native file delivery on Chat Completions routes', () => {
  it('sends the latest message\'s video as a base64 file part after its handle text on a video model', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { ctx, store } = await harness(server.url)
    const read = vi.spyOn(store, 'readFileRequest')

    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [videoTurn()] })

    expect(result.finish).toEqual({ kind: 'stop' })
    expect(read).toHaveBeenCalledWith(
      VIDEO,
      { maxBytes: 14 * 1024 * 1024, mediaTypes: GEMINI_INLINE_MEDIA_TYPES },
      expect.any(AbortSignal),
    )
    const parts = userParts(server.requests[0])
    expect(parts).toEqual([
      { type: 'text', text: 'what happens in this clip?' },
      VIDEO_HANDLE,
      { type: 'file', file: { file_data: MP4_DATA_URL } },
    ])
    expect(JSON.stringify(server.requests[0])).not.toContain('dsh-native-file')
  })

  it('sends handle text alone, without base64, on a model without video input', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { ctx, adapter, store } = await harness(server.url)
    adapter.video = false
    const read = vi.spyOn(store, 'readFileRequest')

    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [videoTurn()] })

    expect(result.finish).toEqual({ kind: 'stop' })
    expect(read).not.toHaveBeenCalled()
    const body = JSON.stringify(server.requests[0])
    expect(body).toContain('File \\"clip.mp4\\"')
    expect(body).not.toContain(MP4_BASE64)
    expect(body).not.toContain('"type":"file"')
  })

  it('drops the media, without failing, when the same log is sent after switching to a model without video', async () => {
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const { ctx, adapter } = await harness(server.url)
    const log = [
      videoTurn(),
      createAssistantMessage({
        content: [{ type: 'text', text: 'A cat jumps.' }],
        source: { provider: 'deepseek', model: 'deepseek-flash' },
      }),
      createUserMessage({ content: [{ type: 'text', text: 'and then?' }], source: { kind: 'user' } }),
    ]

    // The follow-up arrived within the video's turn, so the video is current on both requests.
    const turnStartMessageId = log[0]!.id
    const first = await assemble(ctx, { model: 'deepseek-flash', messages: log, turnStartMessageId })
    adapter.video = false
    const second = await assemble(ctx, { model: 'deepseek-flash', messages: log, turnStartMessageId })

    expect(first.finish).toEqual({ kind: 'stop' })
    expect(second.finish).toEqual({ kind: 'stop' })
    expect(JSON.stringify(server.requests[0])).toContain(MP4_BASE64)
    const after = JSON.stringify(server.requests[1])
    expect(after).not.toContain(MP4_BASE64)
    expect(after).toContain('File \\"clip.mp4\\"')
    expect(after).toContain('and then?')
  })

  it('falls back to the handle text when the bytes cannot be read', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { ctx, store } = await harness(server.url)
    store.failing = true

    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [videoTurn()] })

    expect(result.finish).toEqual({ kind: 'stop' })
    expect(userParts(server.requests[0])).toEqual([
      { type: 'text', text: 'what happens in this clip?' },
      VIDEO_HANDLE,
    ])
  })

  it('sends a PTC program\'s media as a file part in its deferred user message after the run_code result', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { ctx } = await harness(server.url)
    const ask = createUserMessage({ content: [{ type: 'text', text: 'look at the clip again' }], source: { kind: 'user' } })
    const callId = brandString<ToolCallId>('call_program')
    const log = [
      ask,
      createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: '{"code":"await tools.read_media({file_path:\\"clip.mp4\\"})"}' }],
        source: { provider: 'deepseek', model: 'deepseek-flash' },
      }),
      createToolResultMessage({ callId, content: [{ type: 'text', text: 'read the clip' }], isError: false }),
      // What the PTC transport defers for a nested read_media result.
      createUserMessage({
        content: [{ type: 'text', text: 'Read video "clip.mp4"; it is shown below for the rest of this turn.' }, { type: 'file', attachment: VIDEO }],
        source: { kind: 'ptc-mode' } as never,
      }),
    ]

    const result = await assemble(ctx, { model: 'deepseek-flash', messages: log, turnStartMessageId: ask.id })

    expect(result.finish).toEqual({ kind: 'stop' })
    const messages = (server.requests[0] as ChatBody).messages
    expect(messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 'call_program', content: 'read the clip' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Read video "clip.mp4"; it is shown below for the rest of this turn.' },
          VIDEO_HANDLE,
          { type: 'file', file: { file_data: MP4_DATA_URL } },
        ],
      },
    ])
  })

  it('never re-sends a video from an earlier user message', async () => {
    const server = await mockServer([{ events: textEvents }])
    const { ctx } = await harness(server.url)
    const later: FileAttachmentRef = { ...VIDEO, name: 'later.mp4' }

    await assemble(ctx, {
      model: 'deepseek-flash',
      messages: [
        videoTurn(),
        createUserMessage({ content: [{ type: 'file', attachment: later }], source: { kind: 'user' } }),
      ],
    })

    const files = userParts(server.requests[0]).filter(part => (part as { type?: string }).type === 'file')
    expect(files).toEqual([{ type: 'file', file: { file_data: MP4_DATA_URL } }])
    expect(JSON.stringify(server.requests[0])).toContain('File \\"clip.mp4\\"')
  })
})

describe('injectNativeFiles', () => {
  it('replaces only exact marker parts and keeps payloads without markers', () => {
    const part = { type: 'file' as const, file: { file_data: 'data:audio/mpeg;base64,AA==' } }
    const payload = {
      model: 'm',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: `x${nativeFileMarker(0)}` }, { type: 'text', text: nativeFileMarker(0) }] },
      ],
    }
    expect(injectNativeFiles(payload, [part])).toEqual({
      model: 'm',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: `x${nativeFileMarker(0)}` }, part] },
      ],
    })
    expect(injectNativeFiles({ messages: [{ role: 'user', content: 'plain' }] }, [part])).toBeUndefined()
    expect(injectNativeFiles(payload, [])).toBeUndefined()
    expect(injectNativeFiles('not an object', [part])).toBeUndefined()
  })
})
