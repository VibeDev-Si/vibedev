/**
 * The `read_media` tool over the REAL local filesystem and attachment store:
 * per-Agent visibility by declared audio/video input, the attachments
 * registration gate, every pre-save refusal in order (empty path, extension,
 * route, 14 MiB without reading, container sniffing, inline-format allowlist),
 * the verbatim commit and file-block rendering, and its presentation surface.
 */
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { AgentToolRegistry, ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { createLiveSession, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import { type ToolCallId, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { FsError } from '@deepseek-ai/dsh-fs'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import type { AttachmentStore, FileAttachmentRef, FileRequestTarget } from '@deepseek-ai/dsh-attachment'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  applyReadMediaTool,
  assertMediaCapableRoute,
  formatMediaBytes,
  formatMediaReadOutput,
  mediaKindOf,
  mediaRefFromValue,
  mediaRouteAvailable,
  READ_MEDIA_MAX_BYTES,
  READ_MEDIA_TYPES,
} from '../src/read-media.ts'
import { previewFixture } from './media-preview-fixture.ts'
import type { RangeReadValue } from '../src/read-media-output.ts'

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

  override fileRequestTarget(_provider: string, model: string): FileRequestTarget {
    return { maxBytes: READ_MEDIA_MAX_BYTES, supportsRangeLabels: model !== 'unlabelled-model' }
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

/** A catalog that counts lookups and, while holding, answers each one only when the test releases it. */
class HeldCatalogAdapter extends CatalogAdapter {
  readonly asked: string[] = []
  readonly held: { readonly model: string; readonly release: () => void }[] = []
  holding = false

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.asked.push(model)
    if (!this.holding) return super.resolveModel(provider, model)
    return new Promise((resolve, reject) => {
      this.held.push({ model, release: () => { super.resolveModel(provider, model).then(resolve, reject) } })
    })
  }
}

/** A fresh copy of the catalog, so a test can change a model's declared input. */
function catalog(): LlmModelInfo[] {
  return [
    { provider: 'gem', id: 'media-model', name: 'Media', inputModalities: ['text', 'image', 'audio', 'video'] },
    { provider: 'gem', id: 'audio-model', name: 'Audio', inputModalities: ['text', 'audio'] },
    { provider: 'gem', id: 'video-model', name: 'Video', inputModalities: ['text', 'video'] },
    { provider: 'gem', id: 'unlabelled-model', name: 'Unlabelled video', inputModalities: ['text', 'video'] },
    { provider: 'gem', id: 'image-model', name: 'Image', inputModalities: ['text', 'image'] },
    { provider: 'gem', id: 'legacy-model', name: 'Legacy' },
  ]
}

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
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  if (options.attachments !== false) await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  if (options.llm !== false) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['gem'], new CatalogAdapter(catalog()))
  }
  await ctx.plugin(ToolFs, options.toolFs ?? {})
  return ctx
}

let agentCounter = 0
/**
 * A fake Agent whose Session last routed a request to `routed`, while its next
 * step uses `next` (the routed model by default): visibility follows `next`,
 * the execution-time gate follows `routed`.
 */
function agentOn(routed: string | undefined, next: string | undefined = routed, provider = 'gem'): object {
  return {
    id: brandString<SessionId>(`read-media-agent-${++agentCounter}`),
    options: {},
    model: { current: () => (next === undefined ? undefined : { provider, model: next }) },
    session: {
      header: { cwd: dir },
      requestHeader: () => (routed === undefined ? undefined : { config: { provider, model: routed } }),
      deriveMessages: () => [],
      append: () => undefined,
    },
  }
}

/** Announce an Agent as the agent loop does; tool-fs checks its next route and offers read_media before this settles. */
async function announce(ctx: Context, agent: object): Promise<void> {
  await ctx.plugin(Object.assign((inner: Context) => { createScope(inner, agent) }, { inject: ['tools'] }))
  await agentEvents(ctx, agent as never).serial('agent/created', { source: 'startup' })
}

/** Let checks started by a Session or catalog event settle. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/** The tool names a model step of the Agent declares. */
function declared(ctx: Context, agent: object): string[] {
  return ToolStep.capture(ctx.tools, agent as never).declarations.map(tool => tool.name)
}

let callCounter = 0
/**
 * Run `read_media` the way a model step does: declared by the step of an Agent
 * whose next route is `next` (the routed model by default), executed for that
 * Agent, whose Session routed its latest request to `routed`.
 */
async function readMedia(ctx: Context, args: unknown, routed = 'media-model', next = routed) {
  const agent = agentOn(routed, next)
  await announce(ctx, agent)
  return callAs(ctx, agent, args)
}

function callAs(ctx: Context, agent: object, args: unknown, callSignal = signal) {
  return executeToolFixture(ctx, {
    signal: callSignal,
    callId: brandString<ToolCallId>(`media-call-${++callCounter}`),
    name: 'read_media',
    arguments: args,
    agent: agent as never,
    toolStep: ToolStep.capture(ctx.tools, agent as never),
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

  it('recognizes the default formats and the route-specific formats', () => {
    expect(Object.keys(READ_MEDIA_TYPES).sort()).toEqual([
      'audio/aac', 'audio/aiff', 'audio/flac', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/opus', 'audio/wav',
      'video/3gpp', 'video/mp4', 'video/mpeg', 'video/quicktime', 'video/webm', 'video/x-flv', 'video/x-matroska', 'video/x-ms-wmv', 'video/x-msvideo',
    ])
    expect(READ_MEDIA_MAX_BYTES).toBe(14 * MIB)
  })
})

describe('per-Agent visibility', () => {
  it.each([
    ['media-model', true], ['audio-model', true], ['video-model', true],
    ['image-model', false], ['legacy-model', false], ['unknown-model', false], ['broken-model', false],
  ])('offers read_media on %s: %s', async (model, offered) => {
    const ctx = await setup()
    const agent = agentOn(model)
    await announce(ctx, agent)
    expect(declared(ctx, agent).includes('read_media')).toBe(offered)
    // read_image keeps its own unconditional registration either way.
    expect(declared(ctx, agent)).toContain('read_image')
  })

  it('hides read_media for an unregistered provider and without an llm service', async () => {
    const ctx = await setup()
    const elsewhere = agentOn('media-model', 'media-model', 'nowhere')
    await announce(ctx, elsewhere)
    expect(declared(ctx, elsewhere)).not.toContain('read_media')

    const bare = await setup({ llm: false })
    const agent = agentOn('media-model')
    await announce(bare, agent)
    expect(declared(bare, agent)).not.toContain('read_media')
  })

  it('follows the next route, so a text-only step cannot dispatch it', async () => {
    await writeFile(join(dir, 'clip.mp4'), MP4)
    const ctx = await setup()
    const hidden = await readMedia(ctx, { file_path: 'clip.mp4' }, 'media-model', 'image-model')
    expect(hidden.isError).toBe(true)
    expect(text(hidden)).toContain('unknown tool "read_media"')
  })

  it('answers false for a failed lookup but rejects when the caller was cancelled', async () => {
    const ctx = await setup()
    const route = { provider: 'gem', model: 'broken-model' }
    await expect(mediaRouteAvailable(ctx, route, signal)).resolves.toBe(false)
    await expect(mediaRouteAvailable(ctx, route)).resolves.toBe(false)
    await expect(mediaRouteAvailable(ctx, undefined)).resolves.toBe(false)
    const controller = new AbortController()
    controller.abort(new Error('creation cancelled'))
    await expect(mediaRouteAvailable(ctx, route, controller.signal)).rejects.toThrow('creation cancelled')
  })

  /** Real Agents from the agent loop over the held catalog, with tool-fs mounted before the loop. */
  async function liveAgents() {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    provideWorkingDirectoryFixture(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(LocalFileSystem, { cwd: dir })
    await ctx.plugin(LocalAttachmentStore, { dshHome: home })
    const models = catalog()
    const adapter = new HeldCatalogAdapter(models)
    ctx.llm.registerAdapter(['gem'], adapter)
    const fiber = ctx.use(ToolFs)
    await fiber
    const loop = await mountAgentLoopTestHarness(ctx)
    const create = (id: string, model: string) => loop.create(brandString<SessionId>(id), { provider: 'gem', model })
    const offered = async (agent: object): Promise<boolean> => {
      await settle()
      return declared(ctx, agent).includes('read_media')
    }
    return { ctx, fiber, models, adapter, create, offered }
  }

  it('checks a live Agent again when its model, its provider\'s catalog, or the providers change', async () => {
    const { ctx, models, create, offered: offeredTo } = await liveAgents()
    const agent = await create('read-media-route', 'image-model')
    const offered = () => offeredTo(agent)
    expect(await offered()).toBe(false)
    agent.model.select({ provider: 'gem', model: 'media-model' })
    expect(await offered()).toBe(true)
    agent.model.select({ provider: 'gem', model: 'legacy-model' })
    expect(await offered()).toBe(false)

    // The provider now declares video input for the selected model.
    models.find(model => model.id === 'legacy-model')!.inputModalities = ['text', 'video']
    ctx.emit('llm/models-updated', 'gem')
    expect(await offered()).toBe(true)

    // A route whose provider registers after the Agent was checked.
    agent.model.select({ provider: 'late', model: 'media-model' })
    expect(await offered()).toBe(false)
    ctx.llm.registerAdapter(['late'], new CatalogAdapter(catalog()))
    expect(await offered()).toBe(true)
  })

  it('asks again only when a recorded event can change the answer', async () => {
    const { ctx, adapter, create } = await liveAgents()
    const agent = await create('read-media-events', 'media-model')
    const asked = adapter.asked.length
    // Another reasoning effort on the checked route, a Session without an Agent, and another provider's catalog.
    agent.model.select({ provider: 'gem', model: 'media-model', reasoningEffort: brandString<ReasoningEffortId>('high') })
    const orphan = await createLiveSession(ctx, { id: brandString<SessionId>('read-media-orphan') })
    orphan.append('model/selection', { provider: 'gem', model: 'video-model' })
    ctx.emit('llm/models-updated', 'elsewhere')
    await settle()
    expect(adapter.asked).toHaveLength(asked)
    // A preset change can move the Agent into another composition, so it is checked whatever its route. The
    // preset registry that records it is not composed here; sequence 0 keeps the projections from folding it.
    ctx.emit('session/event', agent.session, { type: 'agent-preset/selected', seq: 0, data: { agentPreset: 'standard' } } as never)
    await settle()
    expect(adapter.asked).toHaveLength(asked + 1)
    expect(declared(ctx, agent)).toContain('read_media')
  })

  it('keeps the newest check\'s answer when an older one settles later', async () => {
    const { adapter, create, offered } = await liveAgents()
    const agent = await create('read-media-race', 'image-model')
    adapter.holding = true
    agent.model.select({ provider: 'gem', model: 'media-model' })
    agent.model.select({ provider: 'gem', model: 'legacy-model' })
    await settle()
    expect(adapter.held.map(held => held.model)).toEqual(['media-model', 'legacy-model'])
    adapter.held[1]!.release()
    await settle()
    adapter.held[0]!.release()
    expect(await offered(agent)).toBe(false)
  })

  it('reports a check that fails outside the catalog lookup, and drops answers that settle after unload', async () => {
    const { ctx, fiber, adapter, create } = await liveAgents()
    const agent = await create('read-media-faults', 'media-model')
    const error = vi.spyOn(ctx.logger, 'error').mockImplementation(() => undefined)
    const failure = new Error('model selection unreadable')
    const current = vi.spyOn(agent.model, 'current').mockImplementationOnce(() => { throw failure })
    ctx.emit('llm/adapters-updated')
    await settle()
    expect(error).toHaveBeenCalledWith('tool-fs: cannot update read_media for Session read-media-faults: %o', failure)
    current.mockRestore()

    error.mockClear()
    adapter.holding = true
    ctx.emit('llm/adapters-updated')
    await settle()
    expect(adapter.held).toHaveLength(1)
    await fiber.dispose()
    adapter.held[0]!.release()
    await settle()
    expect(error).not.toHaveBeenCalled()
  })
})

describe('registration surface', () => {
  it('registers read_media beside read_image while an attachment store is mounted', async () => {
    const ctx = await setup()
    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['apply_patch', 'edit', 'read', 'read_image', 'read_media', 'write'])
  })

  it('holds read_media in an Agent tool registry, which wrappers of the definition can follow', async () => {
    const ctx = await setup()
    const definition = ctx.tools.get('read_media')
    if (definition === undefined) throw new Error('read_media is not registered')
    const registry = AgentToolRegistry.registryOf(definition)
    expect(registry).toBeDefined()
    const agent = agentOn('media-model')
    expect(registry?.get('read_media', agent as never)).toBeUndefined()
    await announce(ctx, agent)
    expect(registry?.get('read_media', agent as never)).toBe(definition)
  })

  it('does not register without an attachment service, and withdraws with it', async () => {
    const ctx = await setup({ attachments: false })
    expect(ctx.tools.get('read_media')).toBeUndefined()
    const store = ctx.use(LocalAttachmentStore, { dshHome: home })
    await store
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
    await announce(ctx, agent)
    expect(new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) }).executionMode({
      signal, callId: brandString<ToolCallId>('media-parallel'), name: 'read_media', arguments: { file_path: 'a.mp4' },
      agent: agent as never, toolStep: ToolStep.capture(ctx.tools, agent as never),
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
    const description = ctx.tools.getAll().find(tool => tool.name === 'read_media')?.description
    expect(description).toBe('Read a workspace or saved audio/video file (MP4, MOV, WebM, MKV, MPEG, AVI, FLV, WMV, 3GP; MP3, WAV, AAC, OGG, FLAC, AIFF, M4A, Opus) for inspection. Limits depend on the model and format. If the model supports joint input and the user asks to inspect a video and a separate audio file together, request both named files in the same step with one read_media call per path. '
      + 'To inspect part of a workspace video, including larger originals, request intervals from that one source. '
      + 'Use an earlier attachment’s saved path when you need to examine it again.')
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
    expect(text(result)).toBe(`Read video "clip.mp4" (video/mp4, 64 bytes) from ${path}.`)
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

  it('keeps Matroska for upload routes that explicitly accept it', async () => {
    const ctx = await setup()
    const mediaTypes = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska']
    vi.spyOn(ctx.llm, 'fileRequestTarget').mockReturnValue({ maxBytes: 32 * MIB, transport: 'upload', mediaTypes })
    await writeFile(join(dir, 'clip.mkv'), MKV)
    const result = await readMedia(ctx, { file_path: 'clip.mkv' })
    expect(result.value).toMatchObject({ file: { name: 'clip.mkv', mediaType: 'video/x-matroska', bytes: MKV.byteLength } })
  })

  it('does not treat a video upload limit as Matroska support on MP4-only routes', async () => {
    const ctx = await setup()
    vi.spyOn(ctx.llm, 'fileRequestTarget').mockReturnValue({ maxBytes: 32 * MIB, transport: 'upload', mediaTypes: ['video/mp4'] })
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    await writeFile(join(dir, 'clip.mkv'), MKV)
    const result = await readMedia(ctx, { file_path: 'clip.mkv' })
    expect(result.error?.info).toEqual({ name: 'MediaInputError', code: 'MEDIA_UNSUPPORTED_FORMAT' })
    expect(save).not.toHaveBeenCalled()
  })

  it('accepts opt-in M4A and Ogg Opus without changing their bytes', async () => {
    const ctx = await setup()
    vi.spyOn(ctx.llm, 'fileRequestTarget').mockReturnValue({ maxBytes: 25 * MIB, toolMaxBytes: 20 * MIB, mediaTypes: ['audio/mp4', 'audio/opus'] })
    for (const [name, data, mediaType] of [['test.m4a', M4A, 'audio/mp4'], ['test.opus', bytes('OggS', 1024), 'audio/opus']] as const) {
      await writeFile(join(dir, name), data)
      const result = await readMedia(ctx, { file_path: name })
      expect(result.value).toMatchObject({ file: { mediaType, bytes: data.byteLength } })
    }
  })

  it('uses the workspace audio cap and separate video upload cap, including the last byte', async () => {
    const ctx = await setup()
    const spy = vi.spyOn(ctx.llm, 'fileRequestTarget')
    for (const [name, prefix, limit, target] of [
      ['edge.mp3', 'ID3', 20, { maxBytes: 25 * MIB, toolMaxBytes: 20 * MIB, mediaTypes: ['audio/mpeg'] }],
      ['edge.mp4', '\0\0\0\x18ftypisom', 32, { maxBytes: 32 * MIB, transport: 'upload', mediaTypes: ['video/mp4'] }],
    ] as const) {
      spy.mockReturnValue(target)
      await writeFile(join(dir, name), bytes(prefix, limit * MIB))
      const result = await readMedia(ctx, { file_path: name })
      expect(result.value).toMatchObject({ file: { bytes: limit * MIB } })
      await truncate(join(dir, name), limit * MIB + 1)
      expect(text(await readMedia(ctx, { file_path: name }))).toContain(`limited to ${limit} MiB`)
    }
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
    expect(text(result)).toContain('extension does not declare an audio/video format; read_media accepts MP4, MOV, WebM, MKV, MPEG, AVI, FLV, WMV, 3GP; MP3, WAV, AAC, OGG, FLAC, AIFF, M4A, Opus files')
    expect(stat).not.toHaveBeenCalled()
  })

  it.each(['image-model', 'legacy-model', 'unknown-model'])('refuses on %s before any I/O', async (model) => {
    // The step declared the tool for a media model; the routed model changed since.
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
    // The next step uses a media model, but the Session has routed no request and the Agent names no model.
    const agent = agentOn(undefined, 'media-model')
    await announce(ctx, agent)
    const noRoute = await executeToolFixture(ctx, {
      signal, callId: brandString<ToolCallId>('media-no-route'), name: 'read_media', arguments: { file_path: 'clip.mp4' },
      agent: agent as never, toolStep: ToolStep.capture(ctx.tools, agent as never),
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

  it('passes any other read failure through with its fs code', async () => {
    await writeFile(join(dir, 'clip.mp4'), MP4)
    const ctx = await setup()
    const { FsError } = await import('@deepseek-ai/dsh-fs')
    vi.spyOn(ctx.fs, 'readBytes').mockRejectedValue(new FsError('the disk stopped answering', 'FS_IO_ERROR'))
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    const result = await readMedia(ctx, { file_path: 'clip.mp4' })
    expect(result.error?.info).toEqual({ name: 'FsError', code: 'FS_IO_ERROR' })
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

describe('workspace video ranges', () => {
  const A = { start_seconds: 30, end_seconds: 45 }
  const B = { start_seconds: 45, end_seconds: 60 }
  const args = (ranges: unknown, expected?: string) => ({ file_path: 'source.mp4', ranges, ...expected === undefined ? {} : { expected_source_version: expected } })

  async function fixture(config?: ToolFs.Config) {
    await writeFile(join(dir, 'source.mp4'), MP4)
    const ctx = await setup(config ? { toolFs: config } : {})
    const preview = previewFixture()
    const provider = ctx.use((inner: Context) => { inner.provide('mediaRangePreview', preview) })
    await provider
    const agent = agentOn('video-model')
    await announce(ctx, agent)
    const call = (input: unknown, control = signal) => callAs(ctx, agent, input, control)
    return { ctx, preview, provider, agent, call }
  }

  it('exposes ranges only on labelled native video routes and refuses undeclared fields without reading the original', async () => {
    const { ctx } = await fixture()
    const read = vi.spyOn(ctx.fs, 'readBytes')
    for (const [model, offered] of [['video-model', true], ['unlabelled-model', false], ['audio-model', false]] as const) {
      const agent = agentOn(model)
      await announce(ctx, agent)
      const schema = ctx.tools.get('read_media', agent)?.parameters.properties
      expect(Object.hasOwn(schema as object, 'ranges')).toBe(offered)
      if (!offered) expect((await callAs(ctx, agent, args([A]))).error?.info?.code).toBe('MEDIA_RANGE_UNAVAILABLE')
    }
    const disabled = await fixture({ mediaRanges: false })
    const readDisabled = vi.spyOn(disabled.ctx.fs, 'readBytes')
    expect((await disabled.call(args([A]))).error?.info?.code).toBe('MEDIA_RANGE_UNAVAILABLE')
    expect(read).not.toHaveBeenCalled()
    expect(readDisabled).not.toHaveBeenCalled()
  })

  it('rejects malformed objects, counts, rounded endpoints and repeated workload before filesystem I/O', async () => {
    const { ctx, call, preview } = await fixture()
    const stat = vi.spyOn(ctx.fs, 'stat')
    for (const input of [
      args([]), args([A, A, A, A, A]), args([{ start_seconds: 0 }]), args([{ ...A, extra: true }]), args(null),
      args([{ start_seconds: -0.0001, end_seconds: 1 }]), args([{ start_seconds: 1, end_seconds: 1.0004 }]),
      args([{ start_seconds: 1e100, end_seconds: 2e100 }]), args(Array(2).fill({ start_seconds: 0, end_seconds: 60.001 })),
      { file_path: 'source.mp4', expected_source_version: 'previous' },
    ]) {
      expect((await call(input)).error?.info?.code).toBe('INVALID_ARGS')
    }
    expect(stat).not.toHaveBeenCalled()
    expect(preview.prepareRanges).not.toHaveBeenCalled()
  })

  it('streams a larger original once, deduplicates rounded intervals and preserves all ordered labels and file identities', async () => {
    const { ctx, call, preview } = await fixture()
    await truncate(join(dir, 'source.mp4'), READ_MEDIA_MAX_BYTES + 1)
    const read = vi.spyOn(ctx.fs, 'readBytes')
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    const result = await call(args([B, { start_seconds: 30.0002, end_seconds: 44.9999 }, A, { start_seconds: 40, end_seconds: 50 }]))
    expect(result.isError, text(result)).toBe(false)
    expect(preview.prepareRanges).toHaveBeenCalledTimes(1)
    const input = preview.prepareRanges.mock.calls[0]![0]
    expect(Object.keys(input.source).sort()).toEqual(['bytes', 'read'])
    expect(input.source.bytes).toBe(READ_MEDIA_MAX_BYTES + 1)
    expect(input.ranges).toEqual([
      { startMs: 45_000, endMs: 60_000 }, { startMs: 30_000, endMs: 45_000 }, { startMs: 40_000, endMs: 50_000 },
    ])
    await expect(input.source.read(new AbortController().signal)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ name: 'AbortError' })
    expect(save).toHaveBeenCalledTimes(3)
    expect(read).not.toHaveBeenCalled()
    const value = result.value as RangeReadValue
    expect(value).toMatchObject({ mode: 'ranges', source_duration_ms: 180_000 })
    expect(typeof value.source_version).toBe('string')
    expect(value.clips.map(clip => clip.range_index)).toEqual([1, 2, 3, 4])
    expect(value.clips[0]).toMatchObject({
      requested_start_ms: 45_000, actual_start_ms: 45_000, actual_end_ms: 60_000, video_stream: 2, audio_stream: 3, width: 96, height: 64,
    })
    expect(value.clips[1]?.file).toEqual(value.clips[2]?.file)
    expect(value.clips[1]?.file.name).toMatch(/^clip-[0-9a-f]{12}-30000-45000ms\.mp4$/u)
    expect(result.meta).toEqual(value)
    expect(result.content.map(block => block.type)).toEqual(['text', 'file', 'text', 'file', 'text', 'file', 'text', 'file'])
  })

  it('reuses individual verified intervals, rechecks read permission, and works without Film for ready clips', async () => {
    const { ctx, call, preview, provider } = await fixture()
    const first = await call(args([A]))
    expect(first.isError, text(first)).toBe(false)
    const { source_version: version, clips } = first.value as RangeReadValue
    expect((await call(args([B, A], version))).isError).toBe(false)
    expect(preview.prepareRanges.mock.calls.map(([r]) => r.ranges))
      .toEqual([[{ startMs: 30_000, endMs: 45_000 }], [{ startMs: 45_000, endMs: 60_000 }]])
    await provider.dispose()
    const reads = vi.spyOn(mountedStore(ctx), 'readFileRequest')
    expect((await call(args([A, B], version))).isError).toBe(false)
    expect(reads).toHaveBeenCalledTimes(2)
    const fsRead = vi.spyOn(ctx.fs, 'readLocalFileVersion').mockImplementationOnce(async function* () {
      throw new FsError('workspace read was revoked', 'FS_PERMISSION_DENIED')
    })
    const denied = await call(args([A], version))
    expect(denied.error?.info?.code).toBe('FS_PERMISSION_DENIED')
    expect(denied.content.some(block => block.type === 'file')).toBe(false)
    expect(reads).toHaveBeenCalledTimes(2)
    fsRead.mockRestore()
    const saved = mountedStore(ctx).fileHostPath(mediaRefFromValue(clips[0]!.file))!
    const existing = await call({ file_path: saved })
    expect(existing.value).toMatchObject({ file: clips[0]!.file })
    const unavailable = await call(args([{ start_seconds: 60, end_seconds: 68 }], version))
    expect(unavailable.error?.info?.code).toBe('MEDIA_RANGE_UNAVAILABLE')
    expect(text(unavailable)).toContain(`expected_source_version ${JSON.stringify(version)}`)
    expect(unavailable.content.some(block => block.type === 'file')).toBe(false)
  })

  it('enforces workspace containment and original version before processing or reading a cached clip', async () => {
    const { ctx, call, preview } = await fixture()
    const source = join(dir, 'source.mp4')
    await writeFile(join(home, 'elsewhere.mp4'), MP4)
    expect((await call({ ...args([A]), file_path: join(home, 'elsewhere.mp4') })).error?.info?.code).toBe('FS_PERMISSION_DENIED')
    const first = await call(args([A]))
    expect(first.isError, text(first)).toBe(false)
    const version = (first.value as RangeReadValue).source_version
    await writeFile(source, MOV)
    const reads = vi.spyOn(mountedStore(ctx), 'readFileRequest')
    expect((await call(args([A], version))).error?.info?.code).toBe('MEDIA_SOURCE_CHANGED')
    expect(reads).not.toHaveBeenCalled()
    expect((await call(args([A]))).isError).toBe(false)
    expect(preview.prepareRanges).toHaveBeenCalledTimes(2)
  })

  it('verifies every output before saving and enforces the inclusive per-route byte limit', async () => {
    const { ctx, call, preview } = await fixture()
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    const limit = vi.spyOn(ctx.llm, 'fileRequestTarget').mockReturnValue({ maxBytes: 16, supportsRangeLabels: true })
    const over = await call(args([A, B]))
    expect(over.error?.info?.code).toBe('MEDIA_PREVIEW_LIMIT')
    expect(text(over)).toContain('ranges[0]')
    expect(save).not.toHaveBeenCalled()
    const outOfBounds = await call(args([A, { start_seconds: 179, end_seconds: 181 }]))
    expect(outOfBounds.isError).toBe(true)
    limit.mockReturnValue({ maxBytes: 27, supportsRangeLabels: true, mediaTypes: ['video/mp4'] })
    const end = await call(args([A, { start_seconds: 179, end_seconds: 181 }]))
    expect(end.error?.info?.code).toBe('INVALID_ARGS')
    expect(text(end)).toContain('ranges[1]')
    expect(save).not.toHaveBeenCalled()
    expect((await call(args([A]))).isError).toBe(false)
    expect(save).toHaveBeenCalledTimes(1)
    limit.mockReturnValue({ maxBytes: 27, supportsRangeLabels: true, mediaTypes: ['audio/mpeg'] })
    expect((await call(args([A]))).error?.info?.code).toBe('MEDIA_RANGE_UNAVAILABLE')
    expect(preview.prepareRanges).toHaveBeenCalledTimes(4)
  })

  it('invalidates cached attachments after profile changes or storage loss and maps a missing-piece index to the original call', async () => {
    const { ctx, call, preview } = await fixture()
    expect((await call(args([A]))).isError).toBe(false)
    preview.profileId = 'updated encoder'
    expect((await call(args([A]))).isError).toBe(false)
    const { AttachmentError } = await import('@deepseek-ai/dsh-attachment')
    vi.spyOn(mountedStore(ctx), 'readFileRequest').mockRejectedValueOnce(new AttachmentError('evicted', 'ATTACHMENT_NOT_FOUND'))
    expect((await call(args([A]))).isError).toBe(false)
    expect(preview.prepareRanges).toHaveBeenCalledTimes(3)
    preview.prepareRanges.mockRejectedValueOnce(Object.assign(new Error('no usable frames'), { code: 'MEDIA_RANGE_UNSUPPORTED', rangeIndex: 1 }))
    const failed = await call(args([A, B]))
    expect(failed.error?.info?.code).toBe('MEDIA_RANGE_UNSUPPORTED')
    expect(text(failed)).toContain('ranges[1] (45000–60000 ms)')
    expect(failed.content.some(block => block.type === 'file')).toBe(false)
  })

  it('shares the overlapping interval between concurrent batches and keeps it running for the remaining caller', async () => {
    const { call, preview } = await fixture()
    const entered = Promise.withResolvers<AbortSignal>()
    const joined = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const produce = preview.prepareRanges.getMockImplementation()!
    preview.prepareRanges.mockImplementation(async (request) => {
      if (request.ranges.some(range => range.startMs === 30_000)) entered.resolve(request.signal)
      else joined.resolve(undefined)
      await release.promise
      return produce(request)
    })
    const firstController = new AbortController()
    const first = call(args([A, B]), firstController.signal)
    const sharedSignal = await entered.promise
    const second = call(args([B, { start_seconds: 60, end_seconds: 70 }]))
    await joined.promise
    firstController.abort(new Error('first caller cancelled'))
    expect((await first).error?.info?.code).toBe('ABORTED')
    expect(sharedSignal.aborted).toBe(false)
    release.resolve(undefined)
    const comparison = await second
    expect(comparison.isError, text(comparison)).toBe(false)
    expect((comparison.value as RangeReadValue).clips.map(clip => clip.requested_start_ms)).toEqual([45_000, 60_000])
    expect(preview.prepareRanges.mock.calls.map(([request]) => request.ranges.map(range => range.startMs)))
      .toEqual([[30_000, 45_000], [60_000]])
  })

  it('revokes the source when the last caller cancels and allows a later request to prepare the interval', async () => {
    const { ctx, call, preview } = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const save = vi.spyOn(mountedStore(ctx), 'saveFile')
    preview.prepareRanges.mockImplementationOnce(async (request) => {
      const cancelled = Promise.withResolvers<undefined>()
      request.signal.addEventListener('abort', () => { cancelled.resolve(undefined) }, { once: true })
      entered.resolve(undefined)
      await cancelled.promise
      await expect(request.source.read(new AbortController().signal)[Symbol.asyncIterator]().next()).rejects.toThrow('last caller cancelled')
      throw request.signal.reason
    })
    const controller = new AbortController()
    const pending = call(args([A]), controller.signal)
    await entered.promise
    controller.abort(new Error('last caller cancelled'))
    expect((await pending).error?.info?.code).toBe('ABORTED')
    expect(save).not.toHaveBeenCalled()
    expect((await call(args([A]))).isError).toBe(false)
    expect(preview.prepareRanges).toHaveBeenCalledTimes(2)
  })

  it('indexes only the most recently used references within each Session', async () => {
    const { ctx, call, preview } = await fixture({ mediaRangeCacheEntries: 2 })
    const C = { start_seconds: 60, end_seconds: 70 }
    for (const range of [A, B, A, C, B]) expect((await call(args([range]))).isError).toBe(false)
    expect(preview.prepareRanges.mock.calls.map(([r]) => r.ranges[0]?.startMs)).toEqual([30_000, 45_000, 60_000, 45_000])
    expect((await readMedia(ctx, args([B]), 'video-model')).isError).toBe(false)
    expect(preview.prepareRanges).toHaveBeenCalledTimes(5)
  })

  it('reports a source replacement after decoding and publishes no result files for the superseded call', async () => {
    const { call, preview } = await fixture()
    const produce = preview.prepareRanges.getMockImplementation()!
    preview.prepareRanges.mockImplementationOnce(async (request) => {
      const value = await produce(request)
      await writeFile(join(dir, 'source.mp4'), MOV)
      return value
    })
    const replaced = await call(args([A]))
    expect(replaced.error?.info?.code).toBe('MEDIA_SOURCE_CHANGED')
    expect(replaced.content.some(block => block.type === 'file')).toBe(false)
    expect((await call(args([A]))).isError).toBe(false)
  })
})
