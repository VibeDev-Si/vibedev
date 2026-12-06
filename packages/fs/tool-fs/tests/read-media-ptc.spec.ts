/**
 * `read_media` inside PTC programs, end to end: the REAL agent loop in PTC
 * mode, the REAL `run_code` transport and registered program tools, the REAL
 * `read_media` tool over the local filesystem and attachment store, and REAL
 * request assembly. Only the model is scripted; it records every request the
 * runtime hands it, after file projection, so each assertion reads what the
 * route would actually be sent.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { AttachmentId, FileAttachmentRef, FileRequestTarget } from '@deepseek-ai/dsh-attachment'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { createUserMessage, LlmAdapter, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock, GenerateOptions, LlmResolvedModelInfo, ModelModality, RequestMessage, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { PtcRuntime, type PtcBindingFunction, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { applyReadMediaTool } from '../src/read-media.ts'
import { previewFixture } from './media-preview-fixture.ts'

const MIB = 1024 * 1024
const MEDIA: readonly ModelModality[] = ['text', 'image', 'audio', 'video']
/** An MP4 `ftyp` header padded to 64 bytes: sniffed as `video/mp4`. */
const MP4 = Buffer.concat([Buffer.from('\0\0\0\x18ftypisom\0\0\0\0', 'latin1'), Buffer.alloc(48, 7)])

/** One program step: the bindings the runtime exposes under `tools`. */
type Program = (tools: Record<string, PtcBindingFunction>) => Promise<string>

/** Runs each program by its source text, so an outer program and a nested program tool share one runtime. */
class ProgramRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  readonly programs = new Map<string, Program>()
  cwd = process.cwd()

  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? this.cwd, timeoutMs: 120_000 }
  }

  async run(spec: PtcRunSpec): Promise<PtcRunResult> {
    const program = this.programs.get(spec.program)
    if (program === undefined) throw new Error(`no fixture program ${spec.program}`)
    const tools = spec.bindings.find(binding => binding.global === 'tools')?.functions ?? {}
    return { output: [{ type: 'text', text: await program(tools) }] }
  }
}

/**
 * A route that delivers audio/video natively (`fileRequestTarget`) while its
 * declared modalities include them. Request `n` calls `run_code` with
 * `calls[n]`, or answers in text when there is none.
 */
class MediaModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  modalities: readonly ModelModality[] = MEDIA
  constructor(private readonly calls: readonly (string | undefined)[]) { super() }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, inputModalities: [...this.modalities] })
  }

  override fileRequestTarget(_provider: string, _model: string, _file: FileAttachmentRef): FileRequestTarget {
    return { maxBytes: 14 * MIB, supportsRangeLabels: true }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const code = this.calls[this.requests.length]
    this.requests.push(options)
    if (code !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: brandString<ToolCallId>(`program-${this.requests.length}`),
        name: 'run_code', arguments: JSON.stringify({ code, description: 'Look at the clip again' }),
      } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Seen it.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

let dir: string
let home: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-read-media-ptc-'))
  home = await mkdtemp(join(tmpdir(), 'dsh-read-media-ptc-home-'))
  await writeFile(join(dir, 'clip.mp4'), MP4)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

async function setup(calls: readonly (string | undefined)[], toolFs: ToolFs.Config = {}) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'ptc' } })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(ProgramRuntime)
  const runtime = ctx.ptcRuntime as ProgramRuntime
  runtime.cwd = dir
  await ctx.plugin(ToolFs, toolFs)
  const model = new MediaModel(calls)
  ctx.llm.registerAdapter(['gem'], model)
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>('read-media-ptc'), meta: { cwd: dir },
    agentOptions: { provider: 'gem', model: 'media-model' },
  })
  const agent: Agent = handle.agent
  const ask = async (text: string): Promise<void> => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  return { ctx, runtime, model, agent, ask }
}

/** The deferred context message PTC wrote for nested results, as one request carries it. */
function programContext(request: GenerateOptions | undefined): RequestMessage {
  const found = request?.messages.find(message => message.role === 'user' && message.source?.kind === 'ptc-mode')
  if (found === undefined) throw new Error('the request carries no PTC context message')
  return found
}

function fileBlocks(request: GenerateOptions | undefined): ContentBlock[] {
  return request?.messages.flatMap(message => message.content.filter(block => block.type === 'file')) ?? []
}

/** Asymmetric matcher for text matching `pattern`. */
function matching(pattern: RegExp): unknown {
  return expect.stringMatching(pattern)
}

/** Asymmetric matcher for text containing `text`. */
function containing(text: string): unknown {
  return expect.stringContaining(text)
}

function toolResults(agent: Agent) {
  return agent.session.deriveMessages().filter(message => message.role === 'tool')
}

describe('read_media in PTC programs', () => {
  it('shows the media a program read to a video model on its next request', async () => {
    const { runtime, model, agent, ask } = await setup(['watch'])
    let value: unknown
    runtime.programs.set('watch', async (tools) => {
      value = await tools.read_media!({ file_path: 'clip.mp4' })
      return 'read the clip'
    })

    await ask('look at clip.mp4 again')

    expect(toolResults(agent).map(result => result.isError)).toEqual([false])
    expect(value).toMatchObject({ file: { name: 'clip.mp4', bytes: MP4.byteLength, mediaType: 'video/mp4', kind: 'video' } })
    expect(model.requests).toHaveLength(2)
    expect(fileBlocks(model.requests[0])).toEqual([])
    const request = model.requests[1]!
    const roles = request.messages.map(message => message.role)
    // The run_code result, then the media the program read, in the same turn.
    expect(roles.slice(-2)).toEqual(['tool', 'user'])
    expect(request.messages.at(-2)?.content).toEqual([{ type: 'text', text: 'read the clip' }])
    expect(programContext(request).content).toEqual([
      { type: 'text', text: matching(/^Read video "clip\.mp4" \(video\/mp4, 64 bytes\) from .*clip\.mp4\.$/u) },
      { type: 'text', text: matching(/^\[File "clip\.mp4" \(64 bytes, sha256:[0-9a-f]{8}\): verbatim read-only copy saved at .*attachment m1\. Preselected for this request\.$/u) },
      { type: 'file', attachment: { attachmentId: matching(/^sha256:/u), name: 'clip.mp4', bytes: MP4.byteLength } },
    ])
    expect(fileBlocks(request)).toHaveLength(1)
  })

  it('sends a model without audio/video input only the handle text, without failing', async () => {
    const { runtime, model, agent, ask } = await setup(['watch'])
    runtime.programs.set('watch', async (tools) => {
      await tools.read_media!({ file_path: 'clip.mp4' })
      // The next step routes to a model like Claude: text and images only.
      model.modalities = ['text', 'image']
      return 'read the clip'
    })

    await ask('look at clip.mp4 again')

    expect(toolResults(agent).map(result => result.isError)).toEqual([false])
    expect(model.requests).toHaveLength(2)
    const request = model.requests[1]!
    expect(fileBlocks(request)).toEqual([])
    const [summary, handle, ...rest] = programContext(request).content
    expect(summary).toMatchObject({ type: 'text', text: containing('Read video "clip.mp4"') })
    expect(handle).toMatchObject({ type: 'text', text: containing('Reference only in this request: native media is unavailable at this position on the current route.') })
    expect(rest).toEqual([])
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Seen it.' }] })
  })

  it('sends only the handle text, marked too large, for media over 14 MiB', async () => {
    const { ctx, runtime, model, agent, ask } = await setup(['fetch'])
    ctx.tools.register(defineTool({
      name: 'fetch_recording', description: 'Fetch the meeting recording.', parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            attachmentId: { type: 'string', required: true },
            name: { type: 'string', required: true },
            bytes: { type: 'integer', required: true },
          },
        },
        render: (_args, value) => [
          { type: 'text', text: 'Fetched the recording' },
          { type: 'file', attachment: { attachmentId: brandString<AttachmentId>(value.attachmentId), name: value.name, bytes: value.bytes } },
        ],
      },
      execute: async () => {
        const large = Buffer.concat([MP4, Buffer.alloc(15 * MIB, 1)])
        const ref = await ctx.attachments.saveFile({ data: large, name: 'recording.mp4' })
        return { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes }
      },
    }))
    runtime.programs.set('fetch', async (tools) => {
      await tools.fetch_recording!({})
      return 'fetched'
    })

    await ask('watch the recording')

    expect(toolResults(agent).map(result => result.isError)).toEqual([false])
    const request = model.requests[1]!
    expect(fileBlocks(request)).toEqual([])
    expect(programContext(request).content).toEqual([
      { type: 'text', text: 'Fetched the recording' },
      { type: 'text', text: containing('Reference only in this request: the file exceeds the single-file media limit for this route.') },
    ])
  })

  it('counts media read by a program nested in a program tool as the current turn, and only that turn', async () => {
    // A PTC root answers lookups with run_code only, so the test registers read_media itself to hold its definition.
    const { ctx, runtime, model, agent, ask } = await setup(['outer', undefined, undefined], { readMedia: false })
    const readMedia = applyReadMediaTool(ctx).get('read_media')
    if (readMedia === undefined) throw new Error('read_media is not registered')
    // Let the check for the existing Agent settle before its first step captures the tools.
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    const programs = new PtcToolRegistry(ctx, { name: 'media_program', description: 'Run a program over media tools.', runtime })
    programs.register(readMedia)
    ctx.tools.include(programs)
    runtime.programs.set('outer', async (tools) => {
      await tools.media_program!({ code: 'inner', description: 'Read the clip in a nested program' })
      return 'outer done'
    })
    runtime.programs.set('inner', async (tools) => {
      expect(Object.keys(tools)).toEqual(['read_media'])
      await tools.read_media!({ file_path: 'clip.mp4' })
      return 'inner done'
    })

    await ask('look at clip.mp4 again')

    expect(toolResults(agent).map(result => result.isError)).toEqual([false])
    const dispatches = agent.session.snapshotEvents().filter(event => event.type === 'tool/ptc-dispatch')
    expect(dispatches.map(event => [event.data.name, event.data.parentCallId])).toEqual([
      ['read_media', 'program-1:ptc:1'],
      ['media_program', 'program-1'],
    ])
    const current = model.requests[1]!
    expect(programContext(current).content.at(-1)).toMatchObject({ type: 'file', attachment: { name: 'clip.mp4' } })
    expect(fileBlocks(current)).toHaveLength(1)

    // A new turn: the same history no longer carries the bytes, and says how to see them again.
    await ask('thanks')

    const later = model.requests[2]!
    expect(fileBlocks(later)).toEqual([])
    expect(programContext(later).content.at(-1)).toMatchObject({
      type: 'text', text: containing('Reference only in this request: this file is from an earlier turn.'),
    })
  })

  it('returns structured intervals to a program and defers each time label with its clip', async () => {
    const { ctx, runtime, model, agent, ask } = await setup(['compare'])
    ctx.provide('mediaRangePreview', previewFixture())
    runtime.programs.set('compare', async (tools) => {
      const value = await tools.read_media!({ file_path: 'clip.mp4', ranges: [
        { start_seconds: 30, end_seconds: 45 }, { start_seconds: 45, end_seconds: 60 },
      ] })
      expect(value).toMatchObject({ mode: 'ranges', clips: [{ range_index: 1 }, { range_index: 2 }] })
      return 'prepared comparison'
    })
    await ask('compare two intervals of the workspace clip')
    expect(toolResults(agent).map(result => result.isError)).toEqual([false])
    const [first, second] = model.requests
    expect(fileBlocks(first)).toEqual([])
    const blocks = programContext(second).content
    expect(blocks.map(block => block.type)).toEqual(['text', 'text', 'file', 'text', 'text', 'file'])
    expect(blocks[0]).toMatchObject({ text: containing('Prepared clip 1 · source 30000–45000 ms') })
    expect(blocks[3]).toMatchObject({ text: containing('Prepared clip 2 · source 45000–60000 ms') })
    expect(fileBlocks(second).map(block => block.type === 'file' && block.attachment.name)).toEqual([
      matching(/^clip-[0-9a-f]{12}-30000-45000ms\.mp4$/u), matching(/^clip-[0-9a-f]{12}-45000-60000ms\.mp4$/u),
    ])
  })
})
