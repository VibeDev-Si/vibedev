/**
 * `read_media` prepares a whole audio/video attachment or ordered clips from one workspace video.
 * Execution checks the calling route. Each later request decides which prepared files it can carry.
 * @module @deepseek-ai/dsh-tool-fs/src/read-media
 */

import { basename, extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { fileMediaTypeFromName, sniffFileMediaType } from '@deepseek-ai/dsh-attachment'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ModelModality } from '@deepseek-ai/dsh-llm'
import { NATIVE_FILE_MAX_BYTES, NATIVE_VIDEO_UPLOAD_BYTES } from '@deepseek-ai/dsh-llm/native-files'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { FsError } from '@deepseek-ai/dsh-fs'
import { MediaClipCache } from './media-clip-cache.ts'
import { MediaInputError } from './media-error.ts'
import { DEFAULT_MEDIA_RANGE_OPTIONS, type MediaRangeOptions } from './media-range-preview.ts'
import { mediaRefFromValue, RANGE_MEDIA_SCHEMA, rangeReadContent, WHOLE_MEDIA_SCHEMA, type MediaReadValue } from './read-media-output.ts'
import { normalizeRanges, rangeParameters, rangeRouteLimit, readMediaRanges } from './read-media-ranges.ts'
import { resolveRegularReadTarget } from './read-target.ts'
import { localFiles, type CallFileSelection } from './exec-host.ts'

export { mediaRefFromValue, type MediaReadValue } from './read-media-output.ts'

/** Media kind `read_media` delivers. */
export type MediaKind = 'audio' | 'video'

/** Default raw-byte ceiling when the route has no separate upload or workspace read target. */
export const READ_MEDIA_MAX_BYTES = NATIVE_FILE_MAX_BYTES

/**
 * Media types the model may be shown inline, as `sniffFileMediaType` spells
 * them, with the extension a saved copy gets when its name does not already
 * declare the same kind. Formats outside this table (AMR,
 * WMA, …) are refused with a conversion hint.
 */
export const READ_MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  'video/mp4': 'mp4',
  'video/mpeg': 'mpeg',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/x-flv': 'flv',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/x-ms-wmv': 'wmv',
  'video/3gpp': '3gp',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/opus': 'opus',
  'audio/wav': 'wav',
  'audio/aiff': 'aiff',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
})

const SUPPORTED_FORMATS = 'MP4, MOV, WebM, MKV, MPEG, AVI, FLV, WMV, 3GP; MP3, WAV, AAC, OGG, FLAC, AIFF, M4A, Opus'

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

/**
 * Format the model-facing summary placed before the media block.
 * @param value - the media-read outcome.
 * @returns one line naming the kind, file, type, size, and source path.
 */
export function formatMediaReadOutput(value: MediaReadValue): string {
  const { file } = value
  return `Read ${file.kind} "${file.name}" (${file.mediaType}, ${formatMediaBytes(file.bytes)}) from ${value.path}.`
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

const probeId = brandString<AttachmentId>(`sha256:${'0'.repeat(64)}`)

/** Resolve the byte limit before reading. The real media type and target are checked again after sniffing. */
function mediaReadTarget(ctx: Context, route: ModelSelection, name: string, bytes: number) {
  const target = ctx.get('llm')?.fileRequestTarget(route.provider, route.model, { attachmentId: probeId, name, bytes })
  let limit = READ_MEDIA_MAX_BYTES
  if (target !== undefined && Number.isSafeInteger(target.maxBytes) && target.maxBytes > 0) {
    if (target.transport === 'upload' && mediaKindOf(fileMediaTypeFromName(name)) === 'video') {
      limit = NATIVE_VIDEO_UPLOAD_BYTES
    } else if (target.toolMaxBytes !== undefined && Number.isSafeInteger(target.toolMaxBytes) && target.toolMaxBytes > 0) {
      limit = Math.min(target.toolMaxBytes, 20 * MIB)
    }
    limit = Math.min(limit, target.maxBytes)
  }
  return { limit, types: target?.mediaTypes }
}

/** Refusal text for a file above the route limit; `bytes` is undefined when only the read cap noticed. */
function tooLarge(displayPath: string, limit: number, bytes: number | undefined, cause?: unknown): MediaInputError {
  const maximum = limit % MIB === 0 ? `${limit / MIB} MiB` : formatMediaBytes(limit)
  const size = bytes === undefined ? `larger than ${maximum}` : `${(bytes / MIB).toFixed(1)} MiB`
  return new MediaInputError(
    `"${displayPath}" is ${size}; audio/video shown to the model is limited to ${maximum} — use a shorter or more compressed clip`,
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
): Promise<{ provider: string; model: string; modalities: readonly ModelModality[] }> {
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
  return { provider, model, modalities }
}

/** Name of the tool this module registers. */
const READ_MEDIA = 'read_media'

async function mediaOffer(
  ctx: Context,
  route: Readonly<ModelSelection> | undefined,
  allowRanges: boolean,
  signal?: AbortSignal,
): Promise<'whole' | 'ranges' | undefined> {
  const llm = ctx.get('llm')
  if (route === undefined || llm === undefined) return undefined
  try {
    const { inputModalities } = await llm.resolveModelInfo(route.provider, route.model, signal)
    if (!acceptsMedia(inputModalities)) return undefined
    return allowRanges && inputModalities?.includes('video') && rangeRouteLimit(ctx, route.provider, route.model) !== undefined ? 'ranges' : 'whole'
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
}

/**
 * Check whether the model declares audio or video input. Failed catalog lookups withdraw the optional tool.
 * @param ctx - the registration scope.
 * @param route - provider and model of an Agent's next step.
 * @param signal - caller cancellation.
 * @returns whether this route can be offered `read_media`.
 */
export async function mediaRouteAvailable(
  ctx: Context, route: Readonly<ModelSelection> | undefined, signal?: AbortSignal,
): Promise<boolean> {
  return (await mediaOffer(ctx, route, false, signal)) !== undefined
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
 * @param registry - the canonical registration, also used by confined wrappers to track media visibility.
 * @param wholeOnly - when ranges are enabled, holds the smaller declaration for other media routes.
 */
function offerOnMediaRoutes(ctx: Context, registry: AgentToolRegistry, wholeOnly: AgentToolRegistry | undefined): void {
  let closed = false
  ctx.effect(() => () => { closed = true }, 'tool-fs.read_media.checks')
  // The route each Agent's latest check read, keyed by identity so a newer check supersedes it.
  const checks = new WeakMap<Agent, { readonly route: Readonly<ModelSelection> | undefined }>()
  const check = async (agent: Agent, signal?: AbortSignal): Promise<void> => {
    const latest = { route: agent.model.current() }
    checks.set(agent, latest)
    const offered = await mediaOffer(ctx, latest.route, wholeOnly !== undefined, signal)
    if (!closed && checks.get(agent) === latest) {
      registry.set(agent, offered === undefined ? [] : [READ_MEDIA])
      wholeOnly?.set(agent, offered === 'whole' ? [READ_MEDIA] : [])
    }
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

function mediaDefinition(
  ctx: Context, options: MediaRangeOptions, cache: MediaClipCache, offerRanges: boolean, selection: CallFileSelection | undefined,
): ToolDefinition {
  return defineTool({
    name: READ_MEDIA,
    description: `Read a workspace or saved audio/video file (${SUPPORTED_FORMATS}) for inspection. Limits depend on the model and format. If the model supports joint input and the user asks to inspect a video and a separate audio file together, request both named files in the same step with one read_media call per path.`
      + (offerRanges ? ' To inspect part of a workspace video, including larger originals, request intervals from that one source.' : '')
      + ' Use an earlier attachment’s saved path when you need to examine it again.',
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the audio/video file: a saved attachment path from the conversation or a workspace file, resolved by the filesystem backend.' },
      ...offerRanges ? rangeParameters(options) : {},
    },
    output: {
      schema: { oneOf: [WHOLE_MEDIA_SCHEMA, RANGE_MEDIA_SCHEMA] },
      render: (_args, value) => 'clips' in value ? rangeReadContent(value) : mediaReadContent(value),
      presentationMeta: (_args, value) => 'clips' in value ? value : { path: value.path },
    },
    // Content-addressed attachment writes are idempotent, so concurrent reads
    // of the same file cannot conflict.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args.file_path.trim().length === 0) throw new ToolArgsError(['file_path must be a non-empty string'])
      const files = selection === undefined ? await localFiles(ctx, exec) : await selection.files(exec)
      if (Object.hasOwn(args, 'expected_source_version') && !Object.hasOwn(args, 'ranges')) {
        throw new ToolArgsError(['expected_source_version requires ranges'])
      }
      if (Object.hasOwn(args, 'ranges')) {
        if (!offerRanges || (exec.schema !== undefined && !declaresRanges(exec.schema.parameters))) {
          throw new MediaInputError('This read_media definition does not offer video ranges. Use a supported native video route with ranges enabled, or provide a pre-cut clip.', 'MEDIA_RANGE_UNAVAILABLE')
        }
        const rangesInput = args.ranges
        if (rangesInput === undefined) throw new ToolArgsError(['ranges must be present when range arguments are used'])
        const ranges = normalizeRanges(rangesInput, options)
        const route = await assertMediaCapableRoute(ctx, exec, args.file_path, 'video')
        return readMediaRanges(ctx, exec, options, cache, files, args.file_path, ranges, args.expected_source_version, route)
      }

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

      const { target, info } = await resolveRegularReadTarget(ctx, files, exec, args.file_path)
      const sourceName = basename(target.displayPath)
      const { limit } = mediaReadTarget(ctx, route, sourceName, info.size ?? 0)
      if (info.size !== undefined && info.size > limit) throw tooLarge(target.displayPath, limit, info.size)

      let data: Uint8Array
      try {
        data = await files.fs.readBytes(target, exec.signal, limit)
      } catch (error: unknown) {
        // A backend without a stat size (or a file that grew) trips the read cap instead.
        if (error instanceof FsError && error.code === 'FS_TOO_LARGE') throw tooLarge(target.displayPath, limit, undefined, error)
        throw error
      }
      const mediaType = sniffFileMediaType(data, sourceName)
      const name = Object.hasOwn(READ_MEDIA_TYPES, mediaType)
        ? storedName(sourceName, mediaType, mediaKindOf(mediaType) as MediaKind)
        : sourceName
      const actual = mediaReadTarget(ctx, route, name, data.byteLength)
      const optIn = mediaType === 'video/x-matroska' || mediaType === 'audio/mp4' || mediaType === 'audio/opus'
      if (!Object.hasOwn(READ_MEDIA_TYPES, mediaType) || (optIn && !actual.types?.includes(mediaType))
        || (actual.types !== undefined && !actual.types.includes(mediaType))) {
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
      if (data.byteLength > actual.limit) throw tooLarge(target.displayPath, actual.limit, data.byteLength)
      const ref = await attachments.saveFile({ data, name })
      ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
      const value: MediaReadValue = {
        path: files.fs.processPath(target),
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
  })
}

function declaresRanges(schema: Record<string, unknown>): boolean {
  return typeof schema.properties === 'object' && schema.properties !== null && Object.hasOwn(schema.properties, 'ranges')
}

/**
 * Register `read_media` while a durable attachment store is mounted. Each step receives a declaration for
 * the next model route. Paths and cached clips are checked again on execution.
 * @param ctx - registration scope, also owning the preparation cache and cancellation on unload.
 * @param options - resolved local processing limits. Omission uses the package defaults.
 * @param selection - optional filesystem selector shared with the other read tools.
 * @returns the canonical registry, whose per-Agent membership tracks media capability for wrappers.
 */
export function applyReadMediaTool(
  ctx: Context, options: MediaRangeOptions = DEFAULT_MEDIA_RANGE_OPTIONS, selection?: CallFileSelection,
): AgentToolRegistry {
  const registry = new AgentToolRegistry()
  const cache = new MediaClipCache(options.cacheEntries)
  ctx.effect(() => () => cache.dispose(), 'tool-fs.read_media.cache')
  ctx.effect(() => registry.register(mediaDefinition(ctx, options, cache, options.enabled, selection)), 'tool-fs.read_media')
  const wholeOnly = options.enabled ? new AgentToolRegistry() : undefined
  if (wholeOnly === undefined) {
    ctx.tools.include(registry)
  } else {
    ctx.effect(() => wholeOnly.register(mediaDefinition(ctx, options, cache, false, selection)), 'tool-fs.read_media.whole')
    ctx.tools.include({
      get: (name, scope) => (scope === undefined ? undefined : wholeOnly.get(name, scope)) ?? registry.get(name, scope),
      getAll: scope => scope !== undefined && wholeOnly.get(READ_MEDIA, scope) ? wholeOnly.getAll(scope) : registry.getAll(scope),
    })
  }
  ctx.inject(['agents'], (agentsCtx) => { offerOnMediaRoutes(agentsCtx, registry, wholeOnly) })
  return registry
}
