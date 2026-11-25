/**
 * The `read_media` tool over the REAL local filesystem and attachment store:
 * step-time visibility by declared audio/video input, the attachments
 * registration gate, every pre-save refusal in order (empty path, extension,
 * route, 14 MiB without reading, container sniffing, inline-format allowlist),
 * the verbatim commit and file-block rendering, and its presentation surface.
 */
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { type ToolCallId, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  applyReadMediaTool,
  assertMediaCapableRoute,
  formatMediaBytes,
  formatMediaReadOutput,
  mediaKindOf,
  mediaRefFromValue,
  READ_MEDIA_MAX_BYTES,
  READ_MEDIA_TYPES,
  readMediaAvailable,
} from '../src/read-media.ts'

const MIB = 1024 * 1024
const signal = new AbortController().signal

/** Container signatures `sniffFileMediaType` recognizes, padded with arbitrary payload. */
function bytes(head: number[] | string, size = 64): Buffer {
  const prefix = typeof head === 'string' ? Buffer.from(head, 'latin1') : Buffer.from(head)
  return Buffer.concat([prefix, Buffer.alloc(Math.max(0, size - prefix.length), 7)])
}
const MP4 = bytes('\0\0\0\x18ftypisom\0\0\0\0')
const MOV = bytes('\0\0\0\x14ftypqt  \0\0\0\0')
const M4A = bytes('\0\0\0\x18ftypM4A \0\0\0\0')
const MP3 = bytes('ID3\x04\0\0\0\0\0\0')
const WAV = bytes('RIFF\x24\0\0\0WAVEfmt ')
const MKV = bytes([0x1a, 0x45, 0xdf, 0xa3, 0x01])

/** Exact-route fake adapter; `stream` is unreachable in these tests. */
class CatalogAdapter extends LlmAdapter {
  constructor(private readonly models: LlmModelInfo[]) {
    super()
  }

  override listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.models)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (model === 'broken-model') return Promise.reject(new Error('catalog offline'))
    const resolved = this.models.find(candidate => candidate.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: resolved?.name ?? model,
      ...resolved?.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] },
    })
  }

  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('read_media tests never stream')
  }
}

const MODELS: LlmModelInfo[] = [
  { provider: 'gem', id: 'media-model', name: 'Media', inputModalities: ['text', 'image', 'audio', 'video'] },
  { provider: 'gem', id: 'audio-model', name: 'Audio', inputModalities: ['text', 'audio'] },
  { provider: 'gem', id: 'video-model', name: 'Video', inputModalities: ['text', 'video'] },
  { provider: 'gem', id: 'image-model', name: 'Image', inputModalities: ['text', 'image'] },
  { provider: 'gem', id: 'legacy-model', name: 'Legacy' },
]

let dir: string
let home: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-read-media-'))
  home = await mkdtemp(join(tmpdir(), 'dsh-read-media-home-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

interface SetupOptions {
  toolFs?: ToolFs.Config
  attachments?: boolean
  llm?: boolean
}

async function setup(options: SetupOptions = {}) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  if (options.attachments !== false) await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  if (options.llm !== false) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['gem'], new CatalogAdapter(MODELS))
  }
  await ctx.plugin(ToolFs, options.toolFs ?? {})
  return ctx
}

/** A fake calling agent pinned to one routed provider/model. */
function agentOn(model: string | undefined, provider = 'gem'): object {
  return {
    options: {},
    session: {
      header: { cwd: dir },
      requestHeader: () => (model === undefined ? undefined : { config: { provider, model } }),
      deriveMessages: () => [],
      append: () => undefined,
    },
  }
}

/** Resolve one step's tool admission for an agent and model selection. */
function admit(ctx: Context, agent: object, model: string, provider = 'gem', abort = signal): Promise<ResolvedToolSet> {
  return ctx.tools.resolve({ agent: agent as never, modelSelection: { provider, model }, signal: abort })
}

let callCounter = 0
/**
 * Run `read_media` the way a model step does: admitted by the step's selection
 * (`stepModel`, the routed model by default), executed for the routed agent.
 */
async function readMedia(ctx: Context, args: unknown, routed = 'media-model', stepModel = routed) {
  const agent = agentOn(routed)
  return executeToolFixture(ctx, {
    signal,
    callId: brandString<ToolCallId>(`media-call-${++callCounter}`),
    name: 'read_media',
    arguments: args,
    agent: agent as never,
    toolSet: await admit(ctx, agent, stepModel),
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

function mountedStore(ctx: Context): AttachmentStore {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) throw new Error('expected the attachment service')
  return attachments
}

async function storedBytes(store: AttachmentStore, ref: FileAttachmentRef): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const chunk of store.readFileStream(ref)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

describe('helpers', () => {
  it('classifies media types, formats sizes, and re-brands references', () => {
    expect(mediaKindOf('video/mp4')).toBe('video')
    expect(mediaKindOf('audio/flac')).toBe('audio')
    expect(mediaKindOf('image/png')).toBeUndefined()
    expect(mediaKindOf(undefined)).toBeUndefined()
    expect(formatMediaBytes(512)).toBe('512 bytes')
    expect(formatMediaBytes(1536)).toBe('1.5 KiB')
    expect(formatMediaBytes(5 * MIB + MIB / 4)).toBe('5.3 MiB')
    expect(mediaRefFromValue({ attachmentId: 'sha256:00', name: 'a.mp4', bytes: 3, mediaType: 'video/mp4', kind: 'video' }))
      .toEqual({ attachmentId: 'sha256:00', name: 'a.mp4', bytes: 3 })
  })

  it('allows exactly the fourteen inline media types', () => {
    expect(Object.keys(READ_MEDIA_TYPES).sort()).toEqual([
      'audio/aac', 'audio/aiff', 'audio/flac', 'audio/mpeg', 'audio/ogg', 'audio/wav',
      'video/3gpp', 'video/mp4', 'video/mpeg', 'video/quicktime', 'video/webm', 'video/x-flv', 'video/x-ms-wmv', 'video/x-msvideo',
    ])
    expect(READ_MEDIA_MAX_BYTES).toBe(14 * MIB)
  })
})

describe('step-time visibility', () => {
  it.each([
    ['media-model', true], ['audio-model', true], ['video-model', true],
    ['image-model', false], ['legacy-model', false], ['unknown-model', false], ['broken-model', false],
  ])('offers read_media on %s: %s', async (model, offered) => {
    const ctx = await setup()
    const agent = agentOn(model)
    const toolSet = await admit(ctx, agent, model)
    expect(toolSet.view(agent as never).has('read_media')).toBe(offered)
    // read_image keeps its own unconditional registration either way.
    expect(toolSet.view(agent as never).has('read_image')).toBe(true)
  })

  it('hides read_media for an unregistered provider and without an llm service', async () => {
    const ctx = await setup()
    const agent = agentOn('media-model', 'nowhere')
    expect((await admit(ctx, agent, 'media-model', 'nowhere')).view(agent as never).has('read_media')).toBe(false)

    const bare = await setup({ llm: false })
    expect((await admit(bare, agent, 'media-model')).view(agent as never).has('read_media')).toBe(false)
  })

  it('switches with the step selection, so a text-only step cannot dispatch it', async () => {
    await writeFile(join(dir, 'clip.mp4'), MP4)
    const ctx = await setup()
    const hidden = await readMedia(ctx, { file_path: 'clip.mp4' }, 'media-model', 'image-model')
    expect(hidden.isError).toBe(true)
    expect(text(hidden)).toContain('unknown tool "read_media"')
  })

  it('hides on a failed lookup but rejects when the step was cancelled', async () => {
    const ctx = await setup()
    const agent = agentOn('broken-model')
    const modelSelection = { provider: 'gem', model: 'broken-model' }
    await expect(readMediaAvailable(ctx, { agent: agent as never, modelSelection, signal })).resolves.toBe(false)
    const controller = new AbortController()
    controller.abort(new Error('step cancelled'))
    await expect(readMediaAvailable(ctx, { agent: agent as never, modelSelection, signal: controller.signal }))
      .rejects.toThrow('step cancelled')
  })
})

describe('registration surface', () => {
  it('registers read_media beside read_image while an attachment store is mounted', async () => {
    const ctx = await setup()
    expect(ctx.tools.schemas().map(tool => tool.name).sort()).toEqual(['edit', 'read', 'read_image', 'read_media', 'write'])
  })

  it('does not register without an attachment service, and withdraws with it', async () => {
    const ctx = await setup({ attachments: false })
    expect(ctx.tools.get('read_media')).toBeUndefined()
    const store = await ctx.plugin(LocalAttachmentStore, { dshHome: home })
    expect(ctx.tools.get('read_media')).toBeDefined()
    await store.dispose()
    expect(ctx.tools.get('read_media')).toBeUndefined()
  })

  it('omits read_media when readMedia is false', async () => {
    const ctx = await setup({ toolFs: { readMedia: false } })
    expect(ctx.tools.get('read_media')).toBeUndefined()
    expect(ctx.tools.get('read_image')).toBeDefined()
  })

  it('declares read_media parallel-safe, presents a read-family card, and persists the path only', async () => {
    const ctx = await setup()
    const agent = agentOn('media-model')
    expect(new ToolExecutionPipeline(ctx).executionMode({
      signal, callId: brandString<ToolCallId>('media-parallel'), name: 'read_media', arguments: { file_path: 'a.mp4' },
      agent: agent as never, toolSet: await admit(ctx, agent, 'media-model'),
    })).toEqual({ kind: 'parallel' })
    const definition = ctx.tools.get('read_media')
    expect(definition?.presentCall?.({ file_path: 'clip.mp4' })).toEqual({
      card: 'generic', title: 'Read media clip.mp4', kind: 'read', locations: [{ path: 'clip.mp4' }],
    })
    const value = { path: '/w/clip.mp4', file: { attachmentId: 'sha256:00', name: 'clip.mp4', bytes: 3, mediaType: 'video/mp4', kind: 'video' as const } }
    expect(definition?.output.presentationMeta?.({ file_path: 'clip.mp4' }, value)).toEqual({ path: '/w/clip.mp4' })
  })

  it('describes the formats, the limit, and when to call it', async () => {
    const ctx = await setup()
    const description = ctx.tools.schemas().find(tool => tool.name === 'read_media')?.description
    expect(description).toBe('Watch or listen to an audio/video file (MP4, MOV, WebM, MPEG, AVI, FLV, WMV, 3GP; MP3, WAV, AAC, OGG, FLAC, AIFF), up to 14 MiB, and see it yourself for the rest of this turn. '
      + 'Use it to see or hear media again — for example a file the user attached in an earlier turn, whose saved path appears in the conversation — or a media file in the workspace. '
      + 'Your earlier observations are still in the conversation; call this only when you need to re-examine the media itself.')
  })
})

describe('read_media happy path', () => {
  it('commits the bytes verbatim and renders the summary beside a file block', async () => {
    await writeFile(join(dir, 'clip.mp4'), MP4)
    const ctx = await setup()
    const observed: string[] = []
    ctx.on('fs/observed', target => void observed.push(target.displayPath))
    const result = await readMedia(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(false)
    const path = await realpath(join(dir, 'clip.mp4'))
    const file = result.content[1] as { type: string; attachment: FileAttachmentRef }
    expect(file.type).toBe('file')
    expect(file.attachment.name).toBe('clip.mp4')
    expect(file.attachment.bytes).toBe(MP4.length)
    expect(file.attachment.attachmentId).toMatch(/^sha256:[0-9a-f]{64}$/u)
    expect(result.value).toEqual({
      path,
      file: { attachmentId: file.attachment.attachmentId, name: 'clip.mp4', bytes: MP4.length, mediaType: 'video/mp4', kind: 'video' },
    })
    expect(text(result)).toBe(`Read video "clip.mp4" (video/mp4, 64 bytes) from ${path}; it is shown below for the rest of this turn.`)
    expect(text(result)).toBe(formatMediaReadOutput(result.value as never))
    expect(result.meta).toEqual({ path })
    expect(observed).toEqual([join(dir, 'clip.mp4')])
    expect(await storedBytes(mountedStore(ctx), file.attachment)).toEqual(MP4)
  })

  it.each([
    ['movie.mov', MOV, 'video/quicktime', 'video', 'video-model'],
    ['song.mp3', MP3, 'audio/mpeg', 'audio', 'audio-model'],
    ['voice.wav', WAV, 'audio/wav', 'audio', 'audio-model'],
  ] as const)('reads %s as %s on a route declaring only that kind', async (name, data, mediaType, kind, model) => {
    await writeFile(join(dir, name), data)
    const ctx = await setup()
    const result = await readMedia(ctx, { file_path: name }, model)
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ file: { name, mediaType, kind } })
  })

  it('re-reading the same file reuses the content-addressed attachment', async () => {
    await writeFile(join(dir, 'clip.mp4'), MP4)
    const ctx = await setup()
    const first = await readMedia(ctx, { file_path: 'clip.mp4' })
    const objectPath = mountedStore(ctx).fileHostPath((first.content[1] as { attachment: FileAttachmentRef }).attachment)
    if (objectPath === undefined) throw new Error('expected a host-file-backed store')
    const again = await readMedia(ctx, { file_path: objectPath })
    expect(again.isError).toBe(false)
    expect((again.content[1] as { attachment: FileAttachmentRef }).attachment)
      .toEqual((first.content[1] as { attachment: FileAttachmentRef }).attachment)
  })

  it('names an extension-less copy after its sniffed container so projection can classify it', async () => {
    await writeFile(join(dir, 'recording'), MP4)
    await writeFile(join(dir, '.hidden'), MP3)
    const ctx = await setup()
    const plain = await readMedia(ctx, { file_path: 'recording' })
    expect(plain.value).toMatchObject({ file: { name: 'recording.mp4', mediaType: 'video/mp4', kind: 'video' } })
    const dotfile = await readMedia(ctx, { file_path: '.hidden' })
    expect(dotfile.value).toMatchObject({ file: { name: '.hidden.mp3', mediaType: 'audio/mpeg', kind: 'audio' } })
  })

  it('renames a copy whose extension declares the other kind, and keeps a same-kind extension', async () => {
    await writeFile(join(dir, 'actually-video.mp3'), MP4)
    await writeFile(join(dir, 'actually-mp4.mkv'), MP4)
    const ctx = await setup()
    const renamed = await readMedia(ctx, { file_path: 'actually-video.mp3' })
    expect(renamed.value).toMatchObject({ file: { name: 'actually-video.mp3.mp4', mediaType: 'video/mp4', kind: 'video' } })
    const kept = await readMedia(ctx, { file_path: 'actually-mp4.mkv' })
    expect(kept.value).toMatchObject({ file: { name: 'actually-mp4.mkv', mediaType: 'video/mp4', kind: 'video' } })
  })

  it('accepts a file of exactly 14 MiB', async () => {
    await writeFile(join(dir, 'edge.mp3'), bytes('ID3\x04\0\0\0\0\0\0', READ_MEDIA_MAX_BYTES))
    const ctx = await setup()
    const result = await readMedia(ctx, { file_path: 'edge.mp3' })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('(audio/mpeg, 14.0 MiB)')
  })
})

describe('refusals, in order', () => {
  it('rejects an empty path as an argument error', async () => {
    const ctx = await setup()
    const result = await readMedia(ctx, { file_path: '  ' })
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(text(result)).toContain('file_path must be a non-empty string')
  })

  it.each(['notes.txt', 'photo.png', 'foo.'])('refuses %s by extension before any I/O', async (name) => {
    const ctx = await setup()
    const stat = vi.spyOn(ctx.fs, 'stat')
    const result = await readMedia(ctx, { file_path: name })
    expect(result.error?.info).toEqual({ name: 'MediaInputError', code: 'MEDIA_UNSUPPORTED_FORMAT' })
    expect(text(result)).toContain(`cannot read "${name}": the `)
    expect(text(result)).toContain('extension does not declare an audio/video format; read_media accepts MP4, MOV, WebM, MPEG, AVI, FLV, WMV, 3GP; MP3, WAV, AAC, OGG, FLAC, AIFF files')
    expect(stat).not.toHaveBeenCalled()
  })

  it.each(['image-model', 'legacy-model', 'unknown-model'])('refuses on %s before any I/O', async (model) => {
    // The step admitted the tool for a media model; the routed model changed since.
    const ctx = await setup()
    const stat = vi.spyOn(ctx.fs, 'stat')
    const result = await readMedia(ctx, { file_path: 'clip.mp4' }, model, 'media-model')
    expect(result.error?.info).toEqual({ name: 'MediaInputError', code: 'MODEL_DOES_NOT_SUPPORT_MEDIA' })
    expect(text(result)).toBe(`Error: cannot read "clip.mp4": model "${model}" does not accept audio/video input; switch to a model that does`)
    expect(stat).not.toHaveBeenCalled()
  })

  it('names the missing kind when the route declares only the other one', async () => {
    const ctx = await setup()
    const video = await readMedia(ctx, { file_path: 'clip.mp4' }, 'audio-model', 'media-model')
    expect(text(video)).toBe('Error: cannot read "clip.mp4": model "audio-model" does not accept video input; switch to a model that does')
    const audio = await readMedia(ctx, { file_path: 'song.mp3' }, 'video-model', 'media-model')
    expect(text(audio)).toBe('Error: cannot read "song.mp3": model "video-model" does not accept audio input; switch to a model that does')
  })

  it('re-checks the sniffed kind of an extension-less file and saves nothing', async () => {
    await writeFile(join(dir, 'recording'), MP4)
    const ctx = await setup()
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    const result = await readMedia(ctx, { file_path: 'recording' }, 'audio-model')
    expect(result.error?.info).toEqual({ name: 'MediaInputError', code: 'MODEL_DOES_NOT_SUPPORT_MEDIA' })
    expect(text(result)).toBe(`Error: cannot read "${join(dir, 'recording')}": model "audio-model" does not accept video input; switch to a model that does`)
    expect(save).not.toHaveBeenCalled()
  })

  it('refuses when the route cannot be resolved', async () => {
    const ctx = await setup()
    const agent = agentOn(undefined)
    const noRoute = await executeToolFixture(ctx, {
      signal, callId: brandString<ToolCallId>('media-no-route'), name: 'read_media', arguments: { file_path: 'clip.mp4' },
      agent: agent as never, toolSet: await admit(ctx, agent, 'media-model'),
    })
    expect(noRoute.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
    expect(text(noRoute)).toContain('cannot read "clip.mp4" as audio/video: the current model route could not be resolved')
  })

  it('refuses at execution when no llm service is mounted', async () => {
    const bare = await setup({ llm: false })
    await expect(assertMediaCapableRoute(bare, { agent: agentOn('media-model'), signal } as never, 'clip.mp4', 'video'))
      .rejects.toMatchObject({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
  })

  it('refuses a file above 14 MiB from its size without reading it', async () => {
    await writeFile(join(dir, 'long.mp4'), bytes('\0\0\0\x18ftypisom', READ_MEDIA_MAX_BYTES + 1))
    const ctx = await setup()
    const read = vi.spyOn(ctx.fs, 'readBytes')
    const result = await readMedia(ctx, { file_path: 'long.mp4' })
    expect(result.error?.info).toEqual({ name: 'MediaInputError', code: 'MEDIA_TOO_LARGE' })
    expect(text(result)).toBe(`Error: "${join(dir, 'long.mp4')}" is 14.0 MiB; audio/video shown to the model is limited to 14 MiB — use a shorter or more compressed clip`)
    expect(read).not.toHaveBeenCalled()
  })

  it('reports the read cap as the same refusal when the backend gives no size', async () => {
    await writeFile(join(dir, 'grown.mp4'), bytes('\0\0\0\x18ftypisom', READ_MEDIA_MAX_BYTES + 1))
    const ctx = await setup()
    const stat = ctx.fs.stat.bind(ctx.fs)
    vi.spyOn(ctx.fs, 'stat').mockImplementation(async (target, abort) => {
      const info = await stat(target, abort)
      if (info === undefined) return undefined
      const { size: _size, ...sizeless } = info
      return sizeless
    })
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    const result = await readMedia(ctx, { file_path: 'grown.mp4' })
    expect(result.error?.info).toEqual({ name: 'MediaInputError', code: 'MEDIA_TOO_LARGE' })
    expect(text(result)).toContain('is larger than 14 MiB; audio/video shown to the model is limited to 14 MiB')
    expect(save).not.toHaveBeenCalled()
  })

  it.each([
    ['clip.mkv', MKV, 'the file content is video/x-matroska'],
    ['voice.m4a', M4A, 'the file content is audio/mp4'],
    ['noise', bytes('plain text, not media'), 'the file content is not an audio/video format'],
  ] as const)('refuses %s after sniffing, with a conversion hint, and saves nothing', async (name, data, detail) => {
    await writeFile(join(dir, name), data)
    const ctx = await setup()
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    const result = await readMedia(ctx, { file_path: name })
    expect(result.error?.info).toEqual({ name: 'MediaInputError', code: 'MEDIA_UNSUPPORTED_FORMAT' })
    expect(text(result)).toBe(`Error: cannot read "${join(dir, name)}": ${detail}, which the model cannot be shown; convert it to MP4 (video) or MP3 (audio) and read the converted copy`)
    expect(save).not.toHaveBeenCalled()
  })

  it('reports a missing file through the fs vocabulary', async () => {
    const ctx = await setup()
    const result = await readMedia(ctx, { file_path: 'absent.mp4' })
    expect(result.error?.info).toEqual({ name: 'FsError', code: 'FS_NOT_FOUND' })
  })

  it('defensively refuses execution without an attachment service', async () => {
    await writeFile(join(dir, 'clip.mp4'), MP4)
    const ctx = await setup({ attachments: false })
    applyReadMediaTool(ctx)
    const result = await readMedia(ctx, { file_path: 'clip.mp4' })
    expect(result.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
    expect(text(result)).toContain('no attachment service is mounted')
  })

  it('passes a store that cannot keep verbatim files through with its attachment code', async () => {
    await writeFile(join(dir, 'clip.mp4'), MP4)
    const ctx = await setup()
    const { AttachmentError } = await import('@deepseek-ai/dsh-attachment')
    vi.spyOn(mountedStore(ctx), 'saveFile').mockRejectedValue(new AttachmentError('no files here', 'ATTACHMENT_FILES_UNSUPPORTED'))
    const observed: string[] = []
    ctx.on('fs/observed', target => void observed.push(target.displayPath))
    const result = await readMedia(ctx, { file_path: 'clip.mp4' })
    expect(result.error?.info).toEqual({ name: 'AttachmentError', code: 'ATTACHMENT_FILES_UNSUPPORTED' })
    expect(observed).toEqual([])
  })
})
