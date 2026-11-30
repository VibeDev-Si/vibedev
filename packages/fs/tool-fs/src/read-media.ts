/**
 * The model-facing `read_media` tool commits one audio/video file verbatim and
 * returns it as a file block, so a route that declares audio or video input
 * sees or hears the media itself for the rest of the turn. A path without a
 * file extension is identified from its container signature. The mounted
 * `ctx.fs` backend owns path resolution and read access.
 *
 * The tool is offered to an Agent only while the model route of its next step
 * declares audio or video input (an `AgentToolRegistry` that `ctx.tools`
 * includes), and execution re-checks the exact calling route the way
 * `read_image` does. Every refusal that needs no I/O runs first, an
 * oversized file is refused from its `stat` size before any byte is read, and
 * the attachment write happens only after every check passed, so a refusal
 * never leaves a partial read or an orphaned attachment behind.
 * @module @deepseek-ai/dsh-tool-fs/src/read-media
 */

import { basename, extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { fileMediaTypeFromName, sniffFileMediaType } from '@deepseek-ai/dsh-attachment'
import type { AttachmentId, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, ModelModality } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolExecution } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { FsError } from '@deepseek-ai/dsh-fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MediaInputError } from './media-error.ts'
import { resolveRegularReadTarget } from './read-target.ts'

/** Media kind `read_media` delivers. */
export type MediaKind = 'audio' | 'video'

/** Raw-byte ceiling for one file shown to the model (14 MiB), matching the native file route. */
export const READ_MEDIA_MAX_BYTES = 14 * 1024 * 1024

/**
 * Media types the model may be shown inline, as `sniffFileMediaType` spells
 * them, with the extension a saved copy gets when its name does not already
 * declare the same kind. Formats outside this table (Matroska, M4A, Opus, AMR,
 * WMA, …) are refused with a conversion hint.
 */
export const READ_MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  'video/mp4': 'mp4',
  'video/mpeg': 'mpeg',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/x-flv': 'flv',
  'video/webm': 'webm',
  'video/x-ms-wmv': 'wmv',
  'video/3gpp': '3gp',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/aiff': 'aiff',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
})

const SUPPORTED_FORMATS = 'MP4, MOV, WebM, MPEG, AVI, FLV, WMV, 3GP; MP3, WAV, AAC, OGG, FLAC, AIFF'

const MIB = 1024 * 1024

/**
 * The audio/video kind a media type names.
 * @param mediaType - a media type such as `video/mp4`, or undefined.
 * @returns `'audio'` or `'video'`, or undefined for any other type.
 */
export function mediaKindOf(mediaType: string | undefined): MediaKind | undefined {
  if (mediaType?.startsWith('video/') === true) return 'video'
  if (mediaType?.startsWith('audio/') === true) return 'audio'
  return undefined
}

/**
 * Whether a set of declared input modalities admits audio or video.
 * @param modalities - the model's declared input modalities, if any.
 * @returns true when `'audio'` or `'video'` is declared.
 */
export function acceptsMedia(modalities: readonly ModelModality[] | undefined): boolean {
  return modalities !== undefined && (modalities.includes('audio') || modalities.includes('video'))
}

/**
 * Human-readable byte size for the model-facing summary.
 * @param bytes - size in bytes.
 * @returns the size in bytes, KiB, or MiB, with one decimal for the binary units.
 */
export function formatMediaBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / MIB).toFixed(1)} MiB`
}

const FILE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: true,
  properties: {
    attachmentId: { type: 'string', required: true },
    name: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    mediaType: { type: 'string', required: true },
    kind: { type: 'string', enum: ['audio', 'video'], required: true },
  },
} as const

/** The structured outcome declared by the `read_media` output schema. */
export interface MediaReadValue {
  /** Canonical absolute path in the filesystem provider's execution world. */
  path: string
  file: {
    attachmentId: string
    /** Stored display name; its extension always declares `kind`. */
    name: string
    bytes: number
    /** Media type identified from the bytes. */
    mediaType: string
    kind: MediaKind
  }
}

/**
 * Re-brand a structured media outcome into the durable reference a `FileBlock` carries.
 * @param file - the file metadata from the output schema.
 * @returns the branded attachment reference.
 */
export function mediaRefFromValue(file: MediaReadValue['file']): FileAttachmentRef {
  return { attachmentId: brandString<AttachmentId>(file.attachmentId), name: file.name, bytes: file.bytes }
}

/**
 * Format the model-facing summary placed before the media block.
 * @param value - the media-read outcome.
 * @returns one line naming the kind, file, type, size, and source path.
 */
export function formatMediaReadOutput(value: MediaReadValue): string {
  const { file } = value
  return `Read ${file.kind} "${file.name}" (${file.mediaType}, ${formatMediaBytes(file.bytes)}) from ${value.path}; it is shown below for the rest of this turn.`
}

function mediaReadContent(value: MediaReadValue): ContentBlock[] {
  return [
    { type: 'text', text: formatMediaReadOutput(value) },
    { type: 'file', attachment: mediaRefFromValue(value.file) },
  ]
}

/**
 * The stored display name. Request projection classifies a file block as audio
 * or video by its name's extension alone, so a name whose extension is missing
 * or declares the other kind gains the canonical extension of the sniffed type.
 */
function storedName(sourceName: string, mediaType: string, kind: MediaKind): string {
  if (mediaKindOf(fileMediaTypeFromName(sourceName)) === kind) return sourceName
  return `${sourceName}.${READ_MEDIA_TYPES[mediaType] as string}`
}

/**
 * Refusal for a route that does not declare the needed input. `kind` is named
 * only when the model declares the other media kind; a model declaring neither
 * is refused for audio/video as a whole.
 */
function unsupportedRoute(displayPath: string, model: string, kind: MediaKind | undefined): MediaInputError {
  return new MediaInputError(
    `cannot read "${displayPath}": model "${model}" does not accept ${kind ?? 'audio/video'} input; switch to a model that does`,
    'MODEL_DOES_NOT_SUPPORT_MEDIA',
  )
}

/** Refusal text for a file above the 14 MiB limit; `bytes` is undefined when only the read cap noticed. */
function tooLarge(displayPath: string, bytes: number | undefined, cause?: unknown): MediaInputError {
  const size = bytes === undefined ? 'larger than 14 MiB' : `${(bytes / MIB).toFixed(1)} MiB`
  return new MediaInputError(
    `"${displayPath}" is ${size}; audio/video shown to the model is limited to 14 MiB — use a shorter or more compressed clip`,
    'MEDIA_TOO_LARGE',
    cause === undefined ? undefined : { cause },
  )
}

/**
 * Enforce the execution-time media gate for the calling route. Resolves the
 * session's latest routed provider/model (request header config, then agent
 * options), as `read_image` does.
 * @param ctx - the plugin context used to resolve the optional `llm` service.
 * @param exec - the tool-execution context supplying the calling agent.
 * @param requestedPath - the path rendered in refusal messages.
 * @param kind - the kind the file needs, or undefined when it is not known yet (either kind suffices).
 * @returns the route's declared input modalities, for the post-sniff check.
 * @throws ToolContextUnavailableError when no Agent route or `llm` service is available.
 * @throws MediaInputError `MODEL_DOES_NOT_SUPPORT_MEDIA` when the route does not declare the needed input.
 */
export async function assertMediaCapableRoute(
  ctx: Context,
  exec: ToolExecution,
  requestedPath: string,
  kind: MediaKind | undefined,
): Promise<{ model: string; modalities: readonly ModelModality[] }> {
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider
  const model = routed?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new ToolContextUnavailableError(`cannot read "${requestedPath}" as audio/video: the current model route could not be resolved`)
  }
  const modalities = (await llm.resolveModelInfo(provider, model, exec.signal)).inputModalities ?? []
  if (!acceptsMedia(modalities)) throw unsupportedRoute(requestedPath, model, undefined)
  if (kind !== undefined && !modalities.includes(kind)) throw unsupportedRoute(requestedPath, model, kind)
  return { model, modalities }
}

/** Name of the tool this module registers. */
const READ_MEDIA = 'read_media'

/**
 * Whether `read_media` may be offered on one model route: the route's model
 * declares audio or video input. A failed capability lookup answers false
 * rather than failing the caller, because the tool is optional and execution
 * re-checks the route; cancellation still rejects.
 * @param ctx - the registration scope whose optional `llm` service answers.
 * @param route - provider and model of an Agent's next step; undefined when the Agent has none.
 * @param signal - cancellation of the caller, when it has one.
 * @returns whether the route accepts audio or video input.
 */
export async function mediaRouteAvailable(
  ctx: Context,
  route: Readonly<ModelSelection> | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  const llm = ctx.get('llm')
  if (route === undefined || llm === undefined) return false
  try {
    return acceptsMedia((await llm.resolveModelInfo(route.provider, route.model, signal)).inputModalities)
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

/** Whether two routes name the same provider and model; reasoning effort does not change input modalities. */
function sameRoute(left: Readonly<ModelSelection> | undefined, right: Readonly<ModelSelection> | undefined): boolean {
  return left === right
    || (left !== undefined && right !== undefined && left.provider === right.provider && left.model === right.model)
}

/**
 * Keep `read_media` offered to each Agent while the model route of its next
 * step, `agent.model.current()`, declares audio or video input. An Agent is
 * checked when it is created, which awaits the check; when its Session records
 * a model selection or a request on another route, or a preset change; for
 * every live Agent when this context loads and when the provider topology
 * changes; and for the Agents on a provider whose model catalog changes. A
 * step that starts while a check runs uses the previous answer, and a newer
 * check for the same Agent discards the answer of an older one that settles
 * later.
 * @param ctx - context owning the listeners and the `agents` service.
 * @param registry - the registry holding `read_media`.
 */
function offerOnMediaRoutes(ctx: Context, registry: AgentToolRegistry): void {
  let closed = false
  ctx.effect(() => () => { closed = true }, 'tool-fs.read_media.checks')
  // The route each Agent's latest check read, keyed by identity so a newer check supersedes it.
  const checks = new WeakMap<Agent, { readonly route: Readonly<ModelSelection> | undefined }>()
  const check = async (agent: Agent, signal?: AbortSignal): Promise<void> => {
    const latest = { route: agent.model.current() }
    checks.set(agent, latest)
    const offered = await mediaRouteAvailable(ctx, latest.route, signal)
    if (!closed && checks.get(agent) === latest) registry.set(agent, offered ? [READ_MEDIA] : [])
  }
  // Only a fault outside the capability lookup, which answers false itself, rejects a background check.
  const checkInBackground = (agent: Agent): void => {
    check(agent).catch((error: unknown) => {
      ctx.logger.error(`tool-fs: cannot update read_media for Session ${agent.id}: %o`, error)
    })
  }
  const checkAll = (): void => {
    for (const agent of ctx.agents.list()) checkInBackground(agent)
  }
  ctx.on('agent/created', async ({ agent, signal }) => { await check(agent, signal) })
  ctx.on('session/event', (session, event) => {
    // A string comparison: the preset registry that declares `agent-preset/selected` is not a dependency.
    const type: string = event.type
    if (type !== 'model/selection' && type !== 'request/header' && type !== 'agent-preset/selected') return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    // A recorded selection or request changes the route only when it names another provider or model.
    if (type !== 'agent-preset/selected' && sameRoute(checks.get(agent)?.route, agent.model.current())) return
    checkInBackground(agent)
  })
  ctx.on('llm/adapters-updated', checkAll)
  ctx.on('llm/models-updated', (provider) => {
    for (const agent of ctx.agents.list()) {
      if (agent.model.current()?.provider === provider) checkInBackground(agent)
    }
  })
  checkAll()
}

/**
 * Register the `read_media` tool into the given context. The composing plugin
 * owns the attachments gate: `src/index.ts` calls this inside
 * `ctx.inject(['attachments'], …)` so the tool exists only while a durable
 * store is mounted. The tool lives in an `AgentToolRegistry` that `ctx.tools`
 * includes: the unscoped view lists it, and an Agent sees it only while
 * `ctx.agents` is mounted and the route of the Agent's next step declares
 * audio or video input. Execution still re-checks `ctx.get('attachments')`
 * for direct callers and gates on the calling route's declared audio/video
 * input.
 * @param ctx - the registration scope; execution uses its `fs` service plus
 *   the optional `attachments`/`llm` services.
 * @returns the registry holding the tool; `get('read_media', agent)` reports whether that Agent currently has it.
 */
export function applyReadMediaTool(ctx: Context): AgentToolRegistry {
  const registry = new AgentToolRegistry()
  ctx.effect(() => registry.register(defineTool({
    name: READ_MEDIA,
    description: `Watch or listen to an audio/video file (${SUPPORTED_FORMATS}), up to 14 MiB, and see it yourself for the rest of this turn. `
      + 'Use it to see or hear media again — for example a file the user attached in an earlier turn, whose saved path appears in the conversation — or a media file in the workspace. '
      + 'Your earlier observations are still in the conversation; call this only when you need to re-examine the media itself.',
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the audio/video file: a saved attachment path from the conversation or a workspace file, resolved by the filesystem backend.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: 'Canonical absolute path in the filesystem execution world.' },
          file: FILE_VALUE_SCHEMA,
        },
      },
      render: (_args, value) => mediaReadContent(value),
      // Persist the resolved path only; the settled content already carries
      // the file block with the complete reference (see read_image).
      presentationMeta: (_args, value) => ({ path: value.path }),
    },
    // Content-addressed attachment writes are idempotent, so concurrent reads
    // of the same file cannot conflict.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args.file_path.trim().length === 0) throw new ToolArgsError(['file_path must be a non-empty string'])

      // Checks that need no I/O run first. An extension-less path declares no
      // format, so its kind and format checks wait for the bytes.
      const extension = extname(args.file_path).toLowerCase()
      const declaredKind = extension === '' ? undefined : mediaKindOf(fileMediaTypeFromName(basename(args.file_path)))
      if (extension !== '' && declaredKind === undefined) {
        throw new MediaInputError(
          `cannot read "${args.file_path}": the ${extension} extension does not declare an audio/video format; read_media accepts ${SUPPORTED_FORMATS} files, including extension-less files in those formats`,
          'MEDIA_UNSUPPORTED_FORMAT',
        )
      }
      const attachments = ctx.get('attachments')
      if (attachments === undefined) {
        throw new ToolContextUnavailableError(`cannot read "${args.file_path}" as audio/video: no attachment service is mounted`)
      }
      const route = await assertMediaCapableRoute(ctx, exec, args.file_path, declaredKind)

      const { target, info } = await resolveRegularReadTarget(ctx, exec, args.file_path)
      if (info.size !== undefined && info.size > READ_MEDIA_MAX_BYTES) throw tooLarge(target.displayPath, info.size)

      let data: Uint8Array
      try {
        data = await ctx.fs.readBytes(target, exec.signal, READ_MEDIA_MAX_BYTES)
      } catch (error: unknown) {
        // A backend without a stat size (or a file that grew) trips the read cap instead.
        if (error instanceof FsError && error.code === 'FS_TOO_LARGE') throw tooLarge(target.displayPath, undefined, error)
        throw error
      }
      const sourceName = basename(target.displayPath)
      const mediaType = sniffFileMediaType(data, sourceName)
      if (!Object.hasOwn(READ_MEDIA_TYPES, mediaType)) {
        const identified = mediaKindOf(mediaType) === undefined ? 'is not an audio/video format' : `is ${mediaType}`
        throw new MediaInputError(
          `cannot read "${target.displayPath}": the file content ${identified}, which the model cannot be shown; convert it to MP4 (video) or MP3 (audio) and read the converted copy`,
          'MEDIA_UNSUPPORTED_FORMAT',
        )
      }
      const kind = mediaKindOf(mediaType) as MediaKind
      if (!route.modalities.includes(kind)) throw unsupportedRoute(target.displayPath, route.model, kind)

      // Persist before returning: the file block must reference a durably
      // committed object by the time the tool/result event is appended.
      const ref = await attachments.saveFile({ data, name: storedName(sourceName, mediaType, kind) })
      ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
      const value: MediaReadValue = {
        path: ctx.fs.processPath(target),
        file: { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes, mediaType, kind },
      }
      return value
    },
    // Pure display: a generic card in the read family with a follow-along
    // location on the media file.
    presentCall(args): GenericCallView {
      return {
        card: 'generic',
        title: `Read media ${args.file_path}`,
        kind: 'read',
        locations: [{ path: args.file_path }],
      }
    },
  })), 'tool-fs.read_media')
  ctx.tools.include(registry)
  ctx.inject(['agents'], (agentsCtx) => { offerOnMediaRoutes(agentsCtx, registry) })
  return registry
}
