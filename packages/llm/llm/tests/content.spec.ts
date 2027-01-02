import { describe, expect, it } from 'vitest'
import type { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment/types'
import type { AttachmentStore, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  type ToolCallId,
  contentHasFile,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  fileHandleText,
  projectFilesToText,
  offloadedImageText,
  projectImagesForTextModel,
  projectOffloadedImages,
  projectToolUpdates,
  requiredImageOffload,
  resolveImageAttachmentAccess,
  requestImageHandleText,
  textOnlyImageText,
} from '../src/index.ts'
import type {
  ContentBlock, FileHandleNote, MessageId, ModelModality, RequestMessage, RequestUserInput, ToolHistory, ToolSchema,
} from '../src/index.ts'
import { fileMediaKind, projectFilesForRoute, projectNativeFiles } from '../src/native-files.ts'
import type { FileRouteProjectionPolicy } from '../src/native-files.ts'

const source = { kind: 'test' as const }

const OMITTED = '[omitted]'

function image(bytes: number, offloaded?: true): Extract<ContentBlock, { type: 'image' }> {
  return {
    type: 'image',
    attachment: {
      attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png',
      bytes,
      width: 1,
      height: 1,
    },
    ...offloaded === undefined ? {} : { offloaded },
  }
}

describe('requiredImageOffload traversal', () => {
  it('visits image occurrences in user and tool messages in message order', () => {
    const seen: number[] = []
    const messages = [
      createUserMessage({ content: [{ type: 'text', text: 'before' }, image(1)], source }),
      createToolResultMessage({
        callId: brandString<ToolCallId>('shot'),
        content: [{ type: 'text', text: 'x' }, image(2)],
        isError: false,
      }),
      createToolResultMessage({
        callId: brandString<ToolCallId>('second'),
        content: [image(4)],
        isError: false,
      }),
      createUserMessage({ content: [image(3)], source }),
    ]
    expect(requiredImageOffload(messages, { representation: 'raw', maxImages: 0 }, (block) => {
      seen.push(block.attachment.bytes)
      return block.attachment.bytes
    })).toBe(4)
    expect(seen).toEqual([1, 2, 4, 3])
  })
})

describe('projectOffloadedImages', () => {
  it('keeps request-only inputs identity-free when replacing image content', () => {
    const input: RequestUserInput = { role: 'user', content: [image(3, true)] }
    expect(projectOffloadedImages([input], () => OMITTED)).toEqual([
      { role: 'user', content: [{ type: 'text', text: OMITTED }] },
    ])
    expect(projectImagesForTextModel([input])).toEqual([
      { role: 'user', content: [{ type: 'text', text: `[image omitted because this model accepts text only; sha256:${'a'.repeat(64)}]` }] },
    ])
    expect(input.content).toEqual([image(3, true)])
  })

  it('keeps messages without offloaded occurrences by identity', () => {
    const messages = [createUserMessage({ content: [image(300)], source })]
    const projected = projectOffloadedImages(messages, () => OMITTED)
    expect(projected[0]).toBe(messages[0])
  })

  it('replaces marked user and tool occurrences with route placeholders', () => {
    const messages = [
      createToolResultMessage({
        callId: brandString<ToolCallId>('shot'),
        content: [image(3, true)],
        isError: false,
      }),
      createUserMessage({ content: [image(3, true), image(3)], source }),
    ]
    const projected = projectOffloadedImages(messages, ref => `${OMITTED}:${ref.bytes}`)
    expect(projected[0]?.content).toEqual([{ type: 'text', text: `${OMITTED}:3` }])
    expect(projected[1]?.content).toEqual([{ type: 'text', text: `${OMITTED}:3` }, image(3)])
    expect(messages[1]?.content[0]).toEqual(image(3, true))
  })

  it('keeps unchanged tool content while replacing a later image', () => {
    const unchanged = createToolResultMessage({
      callId: brandString<ToolCallId>('text-only'),
      content: [{ type: 'text', text: 'kept' }],
      isError: false,
    })
    const messages = [unchanged, createUserMessage({ content: [image(3, true)], source })]
    const projected = projectOffloadedImages(messages, () => OMITTED)
    expect(projected[0]).toBe(unchanged)
    expect(projected[1]?.content).toEqual([{ type: 'text', text: OMITTED }])
  })
})

describe('requiredImageOffload', () => {
  const request = (lengths: number[], offloaded: number[] = []) => [createUserMessage({
    content: lengths.map((bytes, index) => image(bytes, offloaded.includes(index) ? true : undefined)),
    source,
  })]
  const bytesOf = (block: Extract<ContentBlock, { type: 'image' }>): number => block.attachment.bytes
  const raw = { representation: 'raw' as const }

  it('removes nothing under unbounded budgets and whole quanta past them', () => {
    const lengths = [4, 4, 4, 4]
    expect(requiredImageOffload(request(lengths), raw, bytesOf)).toBe(0)
    expect(requiredImageOffload(request(lengths), { ...raw, maxBytes: 16 }, bytesOf)).toBe(0)
    expect(requiredImageOffload(request(lengths), { ...raw, maxImages: 4 }, bytesOf)).toBe(0)
    // One excess image rounds up to the whole count quantum.
    expect(requiredImageOffload(request([...lengths, 4]), { ...raw, maxImages: 4, countQuantum: 2 }, bytesOf)).toBe(2)
    // One excess byte removes a whole byte quantum, crossing the second image.
    expect(requiredImageOffload(request([...lengths, 1]), { ...raw, maxBytes: 16, byteQuantum: 5 }, bytesOf)).toBe(2)
    // 129 one-mebibyte images under a 128 MiB bound with a 64 MiB quantum offload the oldest 65.
    const mib = 1024 * 1024
    const budget = { ...raw, maxBytes: 128 * mib, byteQuantum: 64 * mib }
    expect(requiredImageOffload(request(Array.from({ length: 129 }, () => mib)), budget, bytesOf)).toBe(65)
  })

  it('skips offloaded occurrences and accounts inline bytes by their base64 length', () => {
    expect(requiredImageOffload(request([3, 3, 3]), { representation: 'base64', maxBytes: 8 }, bytesOf)).toBe(1)
    expect(requiredImageOffload(request([3, 3, 3], [0]), { representation: 'base64', maxBytes: 8 }, bytesOf)).toBe(0)
  })
})

describe('model-facing image access', () => {
  it('maps final preview pixels to the coordinate space of each image reference', () => {
    const ref = image(1).attachment
    const coordinateSpace = { width: 1440, height: 900 }
    const screenshot = { ...ref, coordinateSpace }
    const preview = { width: 1610, height: 1006 }
    expect(requestImageHandleText(screenshot, preview)).toContain(
      '<image_resize_notice>Coordinate space 1440x900. Convert preview pixels once using '
      + 'x = imageX * 1440 / 1610, y = imageY * 900 / 1006.</image_resize_notice>',
    )
    expect(requestImageHandleText(screenshot, { width: 960, height: 600 })).toContain('x = imageX * 1440 / 960, y = imageY * 900 / 600')
    expect(requestImageHandleText(screenshot, coordinateSpace)).toBe(requestImageHandleText(ref, coordinateSpace))
    expect(requestImageHandleText(ref, preview)).not.toContain('image_resize_notice')
  })

  it('describes the request preview, immutable normalized path, and source uncertainty', () => {
    const attachment = {
      attachmentId: brandString<AttachmentId>(`sha256:${'b'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 4_000,
      width: 2048,
      height: 1536,
      name: 'source "map".png',
    }
    const access = { readonlyPath: '/tmp/.dsh/attachments/v1/objects/bb/object' }
    const version = {
      variantId: brandString<ImageVariantId>(`sha256:${'c'.repeat(64)}`),
      attachment,
      data: Uint8Array.of(1),
      mediaType: 'image/png' as const,
      bytes: 1,
      width: 923,
      height: 692,
      depth: 'uchar' as const,
      space: 'srgb' as const,
      hasAlpha: true,
    }
    expect(requestImageHandleText(attachment, version, access)).toBe(
      `Image "source \\"map\\".png" (${attachment.attachmentId}); request preview 923x692px.`
      + ' Normalized copy (read-only; may be resized or re-encoded): "/tmp/.dsh/attachments/v1/objects/bb/object" (2048x1536px, image/png).'
      + ' Source dimensions, format, and byte size may differ.'
      + ' Copy to a writable path ending in .png before editing.',
    )
  })

  it('bridges a provider host object only through the mounted filesystem mapping', () => {
    const attachment = image(1).attachment
    const attachments = {
      imageHostPath: () => '/host/.dsh/attachments/object',
    } as unknown as AttachmentStore
    const mapped = (hostPath: string): string | undefined => hostPath === '/host/.dsh/attachments/object'
      ? '/workspace/.attachments/object'
      : undefined
    expect(resolveImageAttachmentAccess(
      attachments,
      mapped,
      attachment,
    )).toEqual({ readonlyPath: '/workspace/.attachments/object' })
    expect(resolveImageAttachmentAccess(
      attachments,
      () => undefined,
      attachment,
    )).toBeUndefined()
    expect(resolveImageAttachmentAccess(
      { imageHostPath: () => undefined } as unknown as AttachmentStore,
      mapped,
      attachment,
    )).toBeUndefined()
  })

  it('names each occurrence from its own reference when one prepared version is shared', () => {
    const attachment = {
      attachmentId: brandString<AttachmentId>(`sha256:${'b'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 4_000,
      width: 8,
      height: 8,
      name: 'second.png',
    }
    const version = {
      variantId: brandString<ImageVariantId>(`sha256:${'c'.repeat(64)}`),
      attachment,
      data: Uint8Array.of(1),
      mediaType: 'image/png' as const,
      bytes: 1,
      width: 8,
      height: 8,
      depth: 'uchar' as const,
      space: 'srgb' as const,
      hasAlpha: false,
    }
    expect(requestImageHandleText({ ...attachment, name: 'first.png' }, version))
      .toContain('"first.png"')
  })

  it('keeps a useful omission identity with and without a local path', () => {
    const ref = {
      attachmentId: brandString<AttachmentId>(`sha256:${'d'.repeat(64)}`),
      mediaType: 'image/jpeg' as const,
      bytes: 10,
      width: 10,
      height: 5,
      name: 'photo.jpg',
    }
    expect(offloadedImageText(ref)).toContain('No local normalized image path is available')
    expect(offloadedImageText(ref, { readonlyPath: '/tmp/object' })).toBe(
      `[image omitted to fit request image limits; "photo.jpg" (${ref.attachmentId}).`
      + ' Normalized copy (read-only; may be resized or re-encoded): "/tmp/object" (10x5px, image/jpeg).'
      + ' Source dimensions, format, and byte size may differ.'
      + ' Copy to a writable path ending in .jpg before editing.]',
    )
  })

  it('names a text-only omission by the whole attachment id, with the display name when there is one', () => {
    const ref = {
      attachmentId: brandString<AttachmentId>('store:image-1'),
      mediaType: 'image/png' as const,
      bytes: 10,
      width: 10,
      height: 5,
    }
    expect(textOnlyImageText(ref)).toBe('[image omitted because this model accepts text only; store:image-1]')
    expect(textOnlyImageText({ ...ref, name: 'photo.png' }))
      .toBe('[image omitted because this model accepts text only; "photo.png" (store:image-1)]')
  })

  it.each([
    ['image/png', '.png'],
    ['image/jpeg', '.jpg'],
    ['image/webp', '.webp'],
    ['image/gif', '.gif'],
  ] as const)('names the writable extension for %s', (mediaType, suffix) => {
    const ref = {
      attachmentId: brandString<AttachmentId>(`sha256:${'e'.repeat(64)}`),
      mediaType,
      bytes: 1,
      width: 1,
      height: 1,
    }
    expect(offloadedImageText(ref, { readonlyPath: '/tmp/object' }))
      .toContain(`writable path ending in ${suffix}`)
  })

  it('rejects a media type that escaped the closed union at runtime', () => {
    const ref = {
      attachmentId: brandString<AttachmentId>(`sha256:${'e'.repeat(64)}`),
      mediaType: 'image/tiff' as unknown as ImageMediaType,
      bytes: 1,
      width: 1,
      height: 1,
    }
    expect(() => offloadedImageText(ref, { readonlyPath: '/tmp/object' }))
      .toThrow('unreachable variant in image extension: "image/tiff"')
  })
})

describe('projectImagesForTextModel', () => {
  it('returns image-free history unchanged', () => {
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'plain' }], source })]
    expect(projectImagesForTextModel(messages)).toBe(messages)
    const results = [createToolResultMessage({
      callId: brandString<ToolCallId>('plain-result'),
      content: messages[0]!.content,
      isError: false,
    })]
    expect(projectImagesForTextModel(results)).toBe(results)
  })

  it('replaces direct images while retaining unaffected messages', () => {
    const plain = createUserMessage({ content: [{ type: 'text', text: 'plain' }], source })
    const unchangedTool = createToolResultMessage({
      callId: brandString<ToolCallId>('text-only'),
      content: [{ type: 'text', text: 'unchanged' }],
      isError: false,
    })
    const visual = createUserMessage({
      content: [{ type: 'text', text: 'lead' }, image(3)],
      source,
    })
    const visualTool = createToolResultMessage({
      callId: brandString<ToolCallId>('nested-image'),
      content: [
        { type: 'text', text: 'before' },
        image(3),
        { type: 'text', text: 'after' },
      ],
      isError: false,
    })

    const projected = projectImagesForTextModel([plain, visual, unchangedTool, visualTool])
    expect(projected[0]).toBe(plain)
    expect(projected[1]?.content).toEqual([
      { type: 'text', text: 'lead' },
      { type: 'text', text: `[image omitted because this model accepts text only; sha256:${'a'.repeat(64)}]` },
    ])
    expect(projected[2]).toBe(unchangedTool)
    expect(projected[3]?.content).toEqual([
      { type: 'text', text: 'before' },
      { type: 'text', text: `[image omitted because this model accepts text only; sha256:${'a'.repeat(64)}]` },
      { type: 'text', text: 'after' },
    ])
  })
})

describe('file projection', () => {
  function fileBlock(name: string): Extract<ContentBlock, { type: 'file' }> {
    return {
      type: 'file',
      attachment: {
        attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`),
        name,
        bytes: 42,
      },
    }
  }

  it('keeps request-only inputs identity-free when replacing file content', () => {
    const block = fileBlock('review.txt')
    const input: RequestUserInput = { role: 'user', content: [block] }
    expect(projectFilesToText([input], () => '/copies/review.txt')).toEqual([
      { role: 'user', content: [{ type: 'text', text: fileHandleText(block.attachment, '/copies/review.txt') }] },
    ])
    expect(input.content).toEqual([block])
  })

  it('detects file blocks anywhere in message content', () => {
    expect(contentHasFile([{ type: 'text', text: 'x' }])).toBe(false)
    expect(contentHasFile([fileBlock('a.txt')])).toBe(true)
  })

  it('scans frozen blocks and observes later mutations in file-free content', () => {
    const content: ContentBlock[] = [{ type: 'text', text: 'plain' }]
    Object.freeze(content[0])
    expect(contentHasFile(Object.freeze([]))).toBe(false)
    expect(contentHasFile(content)).toBe(false)
    content.push(fileBlock('later.txt'))
    expect(contentHasFile(content)).toBe(true)
    content.pop()
    expect(contentHasFile(content)).toBe(false)
    content.push(fileBlock('frozen.txt'))
    Object.freeze(content[1])
    Object.freeze(content)
    expect(contentHasFile(content)).toBe(true)
  })

  it('renders the handle with the read path or the explicit no-path fallback', () => {
    const withPath = fileHandleText(fileBlock('notes.pdf').attachment, '/home/.dsh/attachments/v1/files/ab/x/notes.pdf')
    expect(withPath).toContain('"notes.pdf"')
    expect(withPath).toContain('42 bytes')
    expect(withPath).toContain('sha256:abababab')
    expect(withPath).toContain('"/home/.dsh/attachments/v1/files/ab/x/notes.pdf"')
    expect(withPath).toContain('include this saved path in the delegation prompt')
    expect(withPath).toContain('only subagents sharing this execution environment can read it')
    const withoutPath = fileHandleText(fileBlock('notes.pdf').attachment, undefined)
    expect(withoutPath).toContain('current execution environment cannot access a readable path')
    expect(withoutPath).toContain('do not claim to have read it')
  })

  it('replaces every file occurrence with handle text and keeps file-free history identical', () => {
    const plain = [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source })]
    expect(projectFilesToText(plain, () => '/p')).toBe(plain)
    const messages = [
      plain[0]!,
      createUserMessage({
        content: [
          fileBlock('top.csv'),
          { type: 'text', text: 'keep' },
        ],
        source,
      }),
      createToolResultMessage({
        callId: brandString<ToolCallId>('call-3'),
        content: [fileBlock('nested.csv')],
        isError: false,
      }),
    ]
    const projected = projectFilesToText(messages, ref => `/copies/${ref.name}`)
    expect(projected).not.toBe(messages)
    expect(projected[0]).toBe(messages[0])
    const content = projected[1]!.content
    expect(content[0]).toEqual({ type: 'text', text: fileHandleText(fileBlock('top.csv').attachment, '/copies/top.csv') })
    expect(content[1]).toEqual({ type: 'text', text: 'keep' })
    expect(projected[2]!.content[0]).toEqual({
      type: 'text',
      text: fileHandleText(fileBlock('nested.csv').attachment, '/copies/nested.csv'),
    })
    // The durable message is untouched: projection returns shallow copies.
    expect(messages[1]!.content[0]!.type).toBe('file')
    expect(messages[2]!.content[0]!.type).toBe('file')
  })
})

describe('native file projection', () => {
  const MiB = 1024 * 1024
  const path = (ref: { name: string }): string => `/copies/${ref.name}`
  let serial = 0
  function media(name: string, bytes = 1024): Extract<ContentBlock, { type: 'file' }> {
    serial++
    return {
      type: 'file',
      attachment: {
        attachmentId: brandString<AttachmentId>(`sha256:${serial.toString(16).padStart(64, '0')}`),
        name,
        bytes,
      },
    }
  }
  const handle = (block: Extract<ContentBlock, { type: 'file' }>, note?: FileHandleNote): unknown => ({
    type: 'text', text: expect.stringContaining(fileHandleText(block.attachment, path(block.attachment), note)) as unknown,
  })
  const policy = (
    modalities: readonly ModelModality[],
    maxBytes = 14 * MiB,
    turnStartMessageId?: MessageId,
  ): FileRouteProjectionPolicy => ({
    modalities,
    target: () => ({ maxBytes }),
    ...turnStartMessageId === undefined ? {} : { turnStartMessageId },
  })
  const user = (content: ContentBlock[]) => createUserMessage({ content, source: { kind: 'user' } })
  const said = (text: string) => user([{ type: 'text', text }])
  const toolResult = (content: ContentBlock[]) => createToolResultMessage({
    callId: brandString<ToolCallId>(`call-${++serial}`), content, isError: false,
  })
  const reply = (text: string) => createAssistantMessage({
    content: [{ type: 'text', text }], source: { provider: 'test', model: 'test' },
  })
  const reminder = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source })

  it('classifies audio and video by extension alone, case-insensitively', () => {
    const kind = (name: string) => fileMediaKind({ attachmentId: brandString<AttachmentId>(`sha256:${'0'.repeat(64)}`), name, bytes: 1 })
    expect(['clip.mp4', 'a.MOV', 'b.webm', 'c.mkv', 'd.m4v'].map(kind)).toEqual(Array(5).fill('video'))
    expect(['a.mp3', 'b.WAV', 'c.m4a', 'd.aac', 'e.flac', 'f.ogg', 'g.opus'].map(kind)).toEqual(Array(7).fill('audio'))
    expect(['notes.pdf', 'image.png', 'mp4', 'archive.mp4.zip', ''].map(kind)).toEqual(Array(5).fill(undefined))
  })

  it('writes each note before the closing bracket and keeps two-argument handles unchanged', () => {
    const ref = media('clip.mp4').attachment
    const plain = fileHandleText(ref, '/copies/clip.mp4')
    expect(fileHandleText(ref, '/copies/clip.mp4', undefined)).toBe(plain)
    expect(plain.endsWith('can read it.]')).toBe(true)
    expect(fileHandleText(ref, '/copies/clip.mp4', 'earlier-turn')).toBe(`${plain.slice(0, -1)} Reference only in this request: this file is from an earlier turn. To inspect it, use read_media with the saved path if available.]`)
    expect(fileHandleText(ref, '/copies/clip.mp4', 'too-large')).toBe(`${plain.slice(0, -1)} Reference only in this request: the file exceeds the single-file media limit for this route.]`)
    expect(fileHandleText(ref, '/copies/clip.mp4', 'over-budget')).toBe(`${plain.slice(0, -1)} Reference only in this request: the selected media would exceed the per-request media budget.]`)
    const pathless = fileHandleText(ref, undefined)
    expect(fileHandleText(ref, undefined, 'too-large')).toBe(`${pathless.slice(0, -1)} Reference only in this request: the file exceeds the single-file media limit for this route.]`)
  })

  it('keeps audio and video of the current turn after their handle text on a supporting model', () => {
    const video = media('clip.mp4')
    const voice = media('voice.mp3')
    const doc = media('notes.pdf')
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'look' }, video, doc, voice], source })]
    const projected = projectFilesForRoute(messages, path, policy(['text', 'video', 'audio']))
    expect(projected[0]!.content).toEqual([
      { type: 'text', text: 'look' },
      handle(video), video,
      handle(doc),
      handle(voice), voice,
    ])
    // The durable message is untouched.
    expect(messages[0]!.content).toEqual([{ type: 'text', text: 'look' }, video, doc, voice])
  })

  it('explains reference-only delivery for a modality the model does not declare', () => {
    const earlier = media('earlier.wav')
    const video = media('clip.mp4')
    const voice = media('voice.wav')
    const messages = [user([earlier]), user([video, voice])]
    const audioOnly = projectFilesForRoute(messages, path, policy(['text', 'audio']))
    expect(audioOnly[0]!.content).toEqual([handle(earlier, 'earlier-turn')])
    expect(audioOnly[1]!.content).toEqual([handle(video, 'unsupported'), handle(voice), voice])
    expect(projectFilesForRoute(messages, path, policy(['text', 'image'])).map(message => message.content))
      .toEqual([[handle(earlier, 'unsupported')], [handle(video, 'unsupported'), handle(voice, 'unsupported')]])
  })

  it('starts the current turn at the marked message, delivering user and tool media from there to the end', () => {
    const earlier = media('earlier.mp4')
    const attached = media('attached.mp4')
    const read = media('read.mp4')
    const steered = media('steered.mp3')
    const start = said('second turn')
    const messages = [
      user([{ type: 'text', text: 'first turn' }, earlier]),
      reply('seen'),
      start,
      user([attached]),
      reply('reading'),
      toolResult([{ type: 'text', text: 'read' }, read]),
      reminder('<system-reminder>time</system-reminder>'),
      user([{ type: 'text', text: 'also this' }, steered]),
    ]
    const projected = projectFilesForRoute(messages, path, policy(['video', 'audio'], 14 * MiB, start.id))
    expect(projected[0]!.content).toEqual([{ type: 'text', text: 'first turn' }, handle(earlier, 'earlier-turn')])
    expect(projected[2]).toBe(messages[2])
    expect(projected[3]!.content).toEqual([handle(attached), attached])
    expect(projected[5]!.content).toEqual([{ type: 'text', text: 'read' }, handle(read), read])
    // Input that arrived mid-turn belongs to the same turn.
    expect(projected[7]!.content).toEqual([{ type: 'text', text: 'also this' }, handle(steered), steered])
    expect(projectFilesForRoute(messages, path, policy(['video', 'audio'], 14 * MiB, start.id))).toEqual(projected)
  })

  it('keeps every step of one turn native until the next turn starts', () => {
    const video = media('clip.mp4')
    const asked = user([{ type: 'text', text: 'look' }, video])
    const steps = [asked, reply('calling a tool'), toolResult([{ type: 'text', text: 'done' }])]
    expect(projectFilesForRoute(steps, path, policy(['video'], 14 * MiB, asked.id))[0]!.content)
      .toEqual([{ type: 'text', text: 'look' }, handle(video), video])
    const next = said('what is in the third shot?')
    const nextTurn = [...steps, reply('done'), next]
    expect(projectFilesForRoute(nextTurn, path, policy(['video'], 14 * MiB, next.id))[0]!.content)
      .toEqual([{ type: 'text', text: 'look' }, handle(video, 'earlier-turn')])
  })

  it('falls back to the latest user-sent, request-only, or file-carrying user message when the marker is absent or missing', () => {
    const earlier = media('earlier.mp4')
    const latest = media('latest.mp4')
    const read = media('read.mp4')
    const missing = brandString<MessageId>('summarized-away')
    const messages = [
      user([earlier]),
      reply('seen'),
      said('read it again'),
      toolResult([read]),
      reminder('<system-reminder>context</system-reminder>'),
    ]
    for (const turnStartMessageId of [undefined, missing]) {
      const projected = projectFilesForRoute(messages, path, policy(['video'], 14 * MiB, turnStartMessageId))
      expect(projected[0]!.content).toEqual([handle(earlier, 'earlier-turn')])
      expect(projected[3]!.content).toEqual([handle(read), read])
    }
    // A file-carrying message counts whatever its source; producer context without files does not.
    const fromProducer = [user([earlier]), createUserMessage({ content: [latest], source }), reminder('ctx')]
    const anchored = projectFilesForRoute(fromProducer, path, policy(['video'], 14 * MiB, missing))
    expect(anchored[0]!.content).toEqual([handle(earlier, 'earlier-turn')])
    expect(anchored[1]!.content).toEqual([handle(latest), latest])
    // Request-only input anchors the turn too.
    const input: RequestUserInput = { role: 'user', content: [{ type: 'text', text: 'one-shot' }] }
    const requestOnly = projectFilesForRoute([user([earlier]), input], path, policy(['video']))
    expect(requestOnly[0]!.content).toEqual([handle(earlier, 'earlier-turn')])
    expect(requestOnly[1]).toBe(input)
    // Without any anchor the whole request is the current turn.
    const anchorless = [toolResult([read]), reminder('ctx')]
    expect(projectFilesForRoute(anchorless, path, policy(['video']))[0]!.content).toEqual([handle(read), read])
  })

  it('never delivers media from assistant content', () => {
    const video = media('clip.mp4')
    const asked = said('go')
    const messages = [asked, createAssistantMessage({ content: [video], source: { provider: 'test', model: 'test' } })]
    expect(projectFilesForRoute(messages, path, policy(['video'], 14 * MiB, asked.id))[1]!.content)
      .toEqual([handle(video, 'unsupported')])
  })

  it('budgets separate MP4 uploads by raw bytes without raising inline limits', () => {
    const target: FileRouteProjectionPolicy = {
      modalities: ['video', 'audio'],
      target: () => ({ maxBytes: 32 * MiB, transport: 'upload' }),
    }
    const file = media('video.mp4', 32 * MiB)
    const over = media('other.mp4', 32 * MiB + 1)
    const audio = media('sample.mp3', 15 * MiB)
    const history = [user([media('older.mp4', MiB), file, over, audio])]
    expect(projectNativeFiles(history, path, target).occurrences.map(row => row.status))
      .toEqual(['over-budget', 'selected', 'too-large', 'too-large'])
    expect(projectNativeFiles([user([file])], path, policy(['video'], 32 * MiB)).occurrences[0]?.status).toBe('too-large')
  })

  it('notes a current-turn file above 14 MiB or above the route target as too large', () => {
    const limit = media('limit.mp4', 14 * MiB)
    const over = media('over.mp4', 14 * MiB + 1)
    const messages = [createUserMessage({ content: [limit, over], source })]
    expect(projectFilesForRoute(messages, path, policy(['video'], 20 * MiB))[0]!.content)
      .toEqual([handle(limit), limit, handle(over, 'too-large')])
    expect(projectFilesForRoute(messages, path, policy(['video'], 14 * MiB - 1))[0]!.content)
      .toEqual([handle(limit, 'too-large'), handle(over, 'too-large')])
  })

  it('notes an oversized file from an earlier turn as too large rather than earlier-turn', () => {
    const big = media('big.mp4', 14 * MiB + 1)
    const fits = media('fits.mp4', 2 * MiB)
    const capped = media('capped.mp4', 4 * MiB)
    const next = said('what was in them?')
    const messages = [user([big, fits, capped]), reply('seen'), next]
    // `capped` exceeds only this route's 3 MiB target; `big` exceeds the 14 MiB ceiling.
    expect(projectFilesForRoute(messages, path, policy(['video'], 3 * MiB, next.id))[0]!.content)
      .toEqual([handle(big, 'too-large'), handle(fits, 'earlier-turn'), handle(capped, 'too-large')])
    // Without a target only the per-file ceiling applies to earlier turns.
    const untargeted: FileRouteProjectionPolicy = { modalities: ['video'], target: () => undefined, turnStartMessageId: next.id }
    expect(projectFilesForRoute(messages, path, untargeted)[0]!.content)
      .toEqual([handle(big, 'too-large'), handle(fits, 'earlier-turn'), handle(capped, 'earlier-turn')])
  })

  it('keeps the precedence too large, then over budget, then earlier turn on a zero budget', () => {
    const oldBig = media('old-big.mp4', 15 * MiB)
    const oldSmall = media('old-small.mp4', 1024)
    const newBig = media('new-big.mp4', 15 * MiB)
    const newSmall = media('new-small.mp4', 1024)
    const start = said('now')
    const messages = [user([oldBig, oldSmall]), reply('seen'), start, user([newBig, newSmall])]
    const projected = projectFilesForRoute(messages, path, { ...policy(['video'], 14 * MiB, start.id), maxRequestBase64Bytes: 0 })
    expect(projected[0]!.content).toEqual([handle(oldBig, 'too-large'), handle(oldSmall, 'earlier-turn')])
    expect(projected[3]!.content).toEqual([handle(newBig, 'too-large'), handle(newSmall, 'over-budget')])
  })

  it('drops the earliest current-turn candidates until the base64 total fits 20 MiB, deterministically', () => {
    // 6 MiB raw = 8 MiB base64 each: three exceed 20 MiB, the newest two fit.
    const first = media('first.mp4', 6 * MiB)
    const second = media('second.mp3', 6 * MiB)
    const third = media('third.mp4', 6 * MiB)
    const messages = [createUserMessage({ content: [first, second, third], source })]
    const route = policy(['video', 'audio'])
    const projected = projectFilesForRoute(messages, path, route)
    expect(projected[0]!.content).toEqual([handle(first, 'over-budget'), handle(second), second, handle(third), third])
    expect(projectFilesForRoute(messages, path, route)).toEqual(projected)
    // The total counts ceil(n / 3) * 4: exactly 20 MiB of base64 fits, one byte more does not.
    const exact = media('exact.mp4', 15 * MiB)
    const fits = [createUserMessage({ content: [exact], source })]
    const wide = { ...policy(['video'], 15 * MiB), maxFileBytes: 15 * MiB }
    expect(projectFilesForRoute(fits, path, wide)[0]!.content).toEqual([handle(exact), exact])
    expect(projectFilesForRoute(fits, path, { ...wide, maxRequestBase64Bytes: 20 * MiB - 1 })[0]!.content)
      .toEqual([handle(exact, 'over-budget')])
  })

  it('charges each appearance under the explicit legacy policy', () => {
    // Two 9 MiB clips are 12 MiB of base64 each; only the later one fits.
    const a = media('a.mp4', 9 * MiB)
    const b = media('b.mp4', 9 * MiB)
    const start = user([{ type: 'text', text: 'compare' }, a])
    const messages = [start, reply('reading'), toolResult([b]), user([{ type: 'text', text: 'again' }, b])]
    const projected = projectFilesForRoute(messages, path, { ...policy(['video'], 14 * MiB, start.id), nativeFilePolicy: 'legacy' })
    expect(projected[0]!.content).toEqual([{ type: 'text', text: 'compare' }, handle(a, 'over-budget')])
    expect(projected[2]!.content).toEqual([handle(b, 'over-budget')])
    expect(projected[3]!.content).toEqual([{ type: 'text', text: 'again' }, handle(b), b])
  })

  it('explains reference-only delivery when the route offers no target or its target throws', () => {
    const video = media('clip.mp4')
    const messages = [createUserMessage({ content: [video], source })]
    expect(projectFilesForRoute(messages, path, { modalities: ['video'], target: () => undefined })[0]!.content)
      .toEqual([handle(video, 'unsupported')])
    expect(projectFilesForRoute(messages, path, { modalities: ['video'], target: () => { throw new Error('unknown model') } })[0]!.content)
      .toEqual([handle(video, 'unsupported')])
  })

  it.each([
    [7, ['duplicate', 'selected', 'duplicate', 'selected'], ['m2', 'm1']],
    [8, ['duplicate', 'over-budget', 'duplicate', 'selected'], ['m1']],
  ] as const)('budgets the last positions of A B A A at %i MiB per file', (mib, statuses, selectedIds) => {
    // Same display name and same digest prefix. Only the complete ids distinguish the files.
    const a = media('same.mp4', mib * MiB)
    const b = media('same.mp4', mib * MiB)
    const first = user([a, b])
    const history = [first, toolResult([a, a])]
    const result = projectNativeFiles(history, path, policy(['video'], 14 * MiB, first.id))
    expect(result.occurrences.map(item => item.status)).toEqual(statuses)
    expect(result.occurrences.filter(item => item.file).map(item => item.mediaId)).toEqual(selectedIds)
    expect(result.occurrences.map(item => [item.messageIndex, item.blockIndex])).toEqual([[0, 0], [0, 1], [1, 0], [1, 1]])
    const allBlocks = result.messages.flatMap(message => message.content)
    for (const { handle, file } of result.occurrences) {
      expect(allBlocks.includes(handle)).toBe(true)
      if (file) expect(allBlocks[allBlocks.indexOf(handle) + 1]).toBe(file)
    }
    expect(history[0]!.content).toEqual([a, b])
  })

  it('marks every alias of an evicted representative as reference only', () => {
    const a = media('A.mp4', 8 * MiB)
    const b = media('B.mp4', 8 * MiB)
    const result = projectNativeFiles([user([a, a, b])], path, policy(['video']))
    expect(result.occurrences.map(item => item.status)).toEqual(['over-budget', 'over-budget', 'selected'])
    for (const item of result.occurrences.slice(0, 2)) {
      expect(item.handle.text).toContain('Reference only in this request')
      expect(item.handle.text).not.toContain('preselected')
    }
  })

  it.each([{ bytes: 1023 }, { name: 'renamed.mp3' }])('rejects inconsistent eligible metadata for the entire id', (metadata) => {
    const a = media('A.mp4')
    const conflict = { ...a, attachment: { ...a.attachment, ...metadata } }
    const b = media('B.mp4')
    const result = projectNativeFiles([user([a, b, a, conflict])], path, policy(['audio', 'video']))
    expect(result.occurrences.map(item => item.status)).toEqual(['invalid-ref', 'selected', 'invalid-ref', 'invalid-ref'])
    expect(result.messages[0]!.content.filter(block => block.type === 'file')).toEqual([b])
  })

  it('ignores later occurrences that the route cannot target when selecting a representative', () => {
    const a = media('A.mp4')
    const alias = { ...a, attachment: { ...a.attachment, name: 'alias.mp4' } }
    const wrongKind = { ...a, attachment: { ...a.attachment, name: 'wrong.mp3' } }
    const tooLarge = { ...a, attachment: { ...a.attachment, bytes: 14 * MiB + 1 } }
    const invalid = { ...a, attachment: { ...a.attachment, bytes: -1 } }
    const result = projectNativeFiles([user([a, alias, wrongKind, tooLarge, invalid])], path, {
      modalities: ['video'], target: ref => ref.name === 'alias.mp4' ? undefined : { maxBytes: 14 * MiB },
    })
    expect(result.occurrences.map(item => item.status)).toEqual(['selected', 'unsupported', 'unsupported', 'too-large', 'invalid-ref'])
  })

  it.each(['tool', 'ptc'] as const)('retains two verified source ranges for identical bytes in %s results', (mode) => {
    const first = media('clip-ab1234567890-1000-2200ms.mp4')
    const second = { ...first, attachment: { ...first.attachment, name: 'clip-ab1234567890-2200-3000ms.mp4' } }
    const content: ContentBlock[] = [
      { type: 'text', text: `Prepared clip 1 · source 1000–2200 ms · ${first.attachment.name}\nencoded` }, first,
      { type: 'text', text: `Prepared clip 2 · source 2200–3000 ms · ${second.attachment.name}\nencoded` }, second,
    ]
    const callId = brandString<ToolCallId>('prepare')
    const history = mode === 'tool' ? [
      createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: callId, name: 'read_media', arguments: '{}' }] }),
      createToolResultMessage({ callId, isError: false, content }),
    ] : [createUserMessage({ source: { kind: 'ptc-mode' }, content })]
    const result = projectNativeFiles(history, path, policy(['video']))
    expect(result.occurrences.map(item => [item.rangeLabel, item.status])).toEqual([
      ['Clip 1 · source 1000–2200 ms · attachment m1', 'duplicate'],
      ['Clip 2 · source 2200–3000 ms · attachment m1', 'selected'],
    ])
    // Neither the generated-looking name nor a copied preparation summary attests to a user upload's range.
    const uploaded = projectNativeFiles([...history, user(content)], path, policy(['video']))
    expect(uploaded.occurrences.at(-1)?.rangeLabel).toBeUndefined()
    expect(uploaded.occurrences.at(-1)?.label).toBe(`"${second.attachment.name}" · attachment m1`)
    const unpaired = projectNativeFiles([toolResult(content)], path, policy(['video']))
    expect(unpaired.occurrences.every(item => item.rangeLabel === undefined)).toBe(true)
  })

  it('neutralizes only the old successful read_media result, leaving user and unknown PTC text intact', () => {
    const text = 'Read video "clip.mp4" (video/mp4, 64 bytes) from /clips/clip.mp4; it is shown below for the rest of this turn.'
    const oldSummary = { type: 'text' as const, text }
    const read = brandString<ToolCallId>('read')
    const other = brandString<ToolCallId>('other')
    const orphan = brandString<ToolCallId>('no retained call')
    const calls = createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [
      { type: 'tool-call', id: read, name: 'read_media', arguments: '{}' },
      { type: 'tool-call', id: other, name: 'run_code', arguments: '{}' },
    ] })
    const from = (callId: ToolCallId, isError = false) => createToolResultMessage({ callId, isError, content: [oldSummary] })
    const history = [user([oldSummary]), calls, from(other), from(read), from(orphan), calls, from(read, true)]
    const result = projectNativeFiles(history, path, policy(['video'])).messages
    expect(result[3]?.content).toEqual([{ type: 'text', text: 'Read video "clip.mp4" (video/mp4, 64 bytes) from /clips/clip.mp4.' }])
    expect(history[3]!.content).toEqual([oldSummary])
    for (const index of [0, 1, 2, 4, 5, 6]) expect(result[index]).toBe(history[index])
    expect(projectNativeFiles([from(orphan)], path, policy(['video'])).messages[0]?.content).toEqual([oldSummary])
  })

  it('returns file-free history unchanged', () => {
    const plain = [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source })]
    expect(projectFilesForRoute(plain, path, policy(['video']))).toBe(plain)
  })
})

describe('projectToolUpdates', () => {
  const search: ToolSchema = { name: 'search', description: 'Search', parameters: {} }
  const fetch: ToolSchema = { name: 'fetch', description: 'Fetch', parameters: {} }
  const developer = (content: ContentBlock[]) => createDeveloperMessage({ source, content })
  const prompt = createUserMessage({ source, content: [{ type: 'text', text: 'hi' }] })
  const roles = (messages: readonly RequestMessage[]) => messages.filter(message => message.role === 'developer').map(message => message.content)

  it('returns the input history and tools by identity when nothing is projected', () => {
    const messages = [prompt]
    const tools = [search]
    const projected = projectToolUpdates(messages, tools, 'in-history', { tools, updates: [] })
    expect(projected.messages).toBe(messages)
    expect(projected.tools).toEqual(tools)
    expect(projectToolUpdates(messages, tools, undefined).messages).toBe(messages)
  })

  it('strips deferred loading and developer updates when the route declares no mode', () => {
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }])
    const history: ToolHistory = { tools: [search], updates: [{ messageId: added.id, additions: [fetch] }] }
    const deferred = [search, { ...fetch, deferLoading: true as const }]
    const projected = projectToolUpdates([prompt, added, prompt], deferred, undefined, history)
    expect(projected.tools).toEqual([search, fetch])
    expect(projected.messages).toEqual([prompt, prompt])
    const plain = [search, fetch]
    expect(projectToolUpdates([prompt], plain, undefined, history).tools).toBe(plain)
    expect(projectToolUpdates([prompt], undefined, undefined, history).tools).toBeUndefined()
  })

  it.each(['addition-only', 'in-history'] as const)('activates explicitly deferred baseline tools on %s routes', (mode) => {
    const deferred = { ...search, deferLoading: true as const }
    const added = developer([{ type: 'tool-addition', toolName: 'search' }])
    const duplicate = developer([{ type: 'tool-addition', toolName: 'search' }])
    const removed = developer([{ type: 'tool-removal', toolName: 'search' }])
    const restored = developer([{ type: 'tool-addition', toolName: 'search' }])
    const history: ToolHistory = { tools: [deferred], updates: [
      { messageId: added.id, additions: [deferred] },
      { messageId: duplicate.id, additions: [deferred] },
      { messageId: removed.id, additions: [] },
      { messageId: restored.id, additions: [deferred] },
    ] }

    const projected = projectToolUpdates([prompt, added, duplicate, removed, restored], [deferred], mode, history)

    expect(projected.tools).toEqual(mode === 'in-history' ? [deferred] : [search])
    expect(projected.messages).toEqual(mode === 'in-history'
      ? [prompt, added, removed, restored]
      : [prompt])
  })

  it.each([false, true])('rebuilds when adding the first tools to an empty set (removed=%s)', (removed) => {
    const removal = developer([{ type: 'tool-removal', toolName: 'search' }])
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }, { type: 'text', text: 'Keep this guidance.' }])
    const later = developer([{ type: 'tool-addition', toolName: 'search' }])
    const history: ToolHistory = {
      tools: removed ? [search] : [],
      updates: [
        ...removed ? [{ messageId: removal.id, additions: [] }] : [],
        { messageId: added.id, additions: [fetch] },
        { messageId: later.id, additions: [search] },
      ],
    }
    const messages = [prompt, ...removed ? [removal] : [], added, prompt, later]
    const saved = JSON.stringify({ messages, history })
    const projected = projectToolUpdates(messages, [fetch, search], 'addition-only', history)
    expect(projected.tools).toEqual([fetch, { ...search, deferLoading: true }])
    expect(roles(projected.messages)).toEqual([
      [{ type: 'text', text: 'Keep this guidance.' }],
      [{ type: 'tool-addition', toolName: 'search' }],
    ])
    expect(JSON.stringify({ messages, history })).toBe(saved)
    const inHistory = projectToolUpdates(messages, [fetch, search], 'in-history', history)
    expect(roles(inHistory.messages)).toContainEqual(added.content)
  })

  it('keeps additions deferred when an unactivated deferred declaration already exists', () => {
    const deferred = { ...search, deferLoading: true as const }
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }])
    const messages = [prompt, added]
    const projected = projectToolUpdates(messages, [deferred, fetch], 'addition-only', {
      tools: [deferred], updates: [{ messageId: added.id, additions: [fetch] }],
    })
    expect(projected.tools).toEqual([deferred, { ...fetch, deferLoading: true }])
    expect(projected.messages).toBe(messages)
  })

  it('uses current declarations without updates when history is missing or the prefix omits an update', () => {
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }])
    const history: ToolHistory = { tools: [search], updates: [{ messageId: added.id, additions: [fetch] }] }
    const tools = [search, fetch]
    const missing = projectToolUpdates([prompt, added], tools, 'in-history')
    expect(missing.tools).toBe(tools)
    expect(missing.messages).toEqual([prompt])
    const prefix = projectToolUpdates([prompt], tools, 'in-history', history)
    expect(prefix.tools).toBe(tools)
    expect(prefix.messages).toEqual([prompt])
  })

  it('omits updates from an earlier declaration series', () => {
    const earlier = developer([{ type: 'tool-addition', toolName: 'search' }])
    const current = developer([{ type: 'tool-addition', toolName: 'fetch' }])
    const history: ToolHistory = { tools: [search], updates: [{ messageId: current.id, additions: [fetch] }] }

    const projected = projectToolUpdates([prompt, earlier, current], [search, fetch], 'in-history', history)

    expect(projected.messages).toEqual([prompt, current])
    expect(projected.tools).toEqual([search, { ...fetch, deferLoading: true }])
  })

  it('defers historical additions and retains removed definitions for in-history routes', () => {
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }, { type: 'text', text: 'fetch is available' }])
    const removed = developer([{ type: 'tool-removal', toolName: 'search' }])
    const history: ToolHistory = { tools: [search], updates: [
      { messageId: added.id, additions: [fetch] },
      { messageId: removed.id, additions: [] },
    ] }
    const projected = projectToolUpdates([prompt, added, prompt, removed, prompt], [fetch], 'in-history', history)
    expect(projected.tools).toEqual([search, { ...fetch, deferLoading: true }])
    expect(projected.messages[1]).toBe(added)
    expect(roles(projected.messages)).toEqual([
      [{ type: 'tool-addition', toolName: 'fetch' }, { type: 'text', text: 'fetch is available' }],
      [{ type: 'tool-removal', toolName: 'search' }],
    ])
  })

  it('omits removed definitions and removal blocks for addition-only routes', () => {
    const swapped = developer([{ type: 'tool-addition', toolName: 'fetch' }, { type: 'tool-removal', toolName: 'search' }])
    const removed = developer([{ type: 'tool-removal', toolName: 'fetch' }])
    const history: ToolHistory = { tools: [search], updates: [
      { messageId: swapped.id, additions: [fetch] },
      { messageId: removed.id, additions: [] },
    ] }
    const projected = projectToolUpdates([prompt, swapped, prompt, removed, prompt], [], 'addition-only', history)
    expect(projected.tools).toEqual([])
    expect(projected.messages).toEqual([prompt, prompt, prompt])
    const partial = projectToolUpdates([prompt, swapped, prompt], [fetch], 'addition-only', { tools: [search], updates: [history.updates[0]!] })
    expect(partial.tools).toEqual([fetch])
    expect(partial.messages).toEqual([prompt, prompt])
  })

  it('re-offers an unchanged restored tool through its recorded blocks', () => {
    const removed = developer([{ type: 'tool-removal', toolName: 'search' }])
    const restored = developer([{ type: 'tool-addition', toolName: 'search' }])
    const history: ToolHistory = { tools: [search, fetch], updates: [
      { messageId: removed.id, additions: [] },
      { messageId: restored.id, additions: [search] },
    ] }
    const messages = [prompt, removed, prompt, restored, prompt]
    const inHistory = projectToolUpdates(messages, [search, fetch], 'in-history', history)
    expect(inHistory.tools).toEqual([search, fetch])
    expect(roles(inHistory.messages)).toEqual([
      [{ type: 'tool-removal', toolName: 'search' }],
      [{ type: 'tool-addition', toolName: 'search' }],
    ])
    const additionOnly = projectToolUpdates(messages, [search, fetch], 'addition-only', history)
    expect(additionOnly.tools).toEqual([fetch, { ...search, deferLoading: true }])
    expect(roles(additionOnly.messages)).toEqual([[{ type: 'tool-addition', toolName: 'search' }]])
  })

  it('declares a deferred tool once across removal and re-addition', () => {
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }])
    const removed = developer([{ type: 'tool-removal', toolName: 'fetch' }])
    const restored = developer([{ type: 'tool-addition', toolName: 'fetch' }])
    const history: ToolHistory = { tools: [search], updates: [
      { messageId: added.id, additions: [fetch] },
      { messageId: removed.id, additions: [] },
      { messageId: restored.id, additions: [fetch] },
    ] }
    const messages = [prompt, added, prompt, removed, prompt, restored, prompt]
    const inHistory = projectToolUpdates(messages, [search, fetch], 'in-history', history)
    expect(inHistory.tools).toEqual([search, { ...fetch, deferLoading: true }])
    expect(roles(inHistory.messages)).toHaveLength(3)
    const additionOnly = projectToolUpdates(messages, [search, fetch], 'addition-only', history)
    expect(roles(additionOnly.messages)).toEqual([[{ type: 'tool-addition', toolName: 'fetch' }]])
  })

  it('rebases on a baseline removal and defers additions after the reset', () => {
    const later = { name: 'later', description: 'Later', parameters: {} }
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }, { type: 'text', text: 'Keep this guidance.' }])
    const removed = developer([{ type: 'tool-removal', toolName: 'search' }, { type: 'text', text: 'Keep this too.' }])
    const next = developer([{ type: 'tool-addition', toolName: 'later' }])
    const history: ToolHistory = { tools: [search], updates: [
      { messageId: added.id, additions: [fetch] }, { messageId: removed.id, additions: [] },
      { messageId: next.id, additions: [later] },
    ] }
    const messages = [prompt, added, prompt, removed, prompt, next]
    const saved = JSON.stringify({ messages, history })
    const projected = projectToolUpdates(messages, [fetch, later], 'addition-only', history)
    expect(projected.tools).toEqual([fetch, { ...later, deferLoading: true }])
    expect(roles(projected.messages)).toEqual([
      [{ type: 'text', text: 'Keep this guidance.' }], [{ type: 'text', text: 'Keep this too.' }],
      [{ type: 'tool-addition', toolName: 'later' }],
    ])
    expect(projected.messages.at(-1)).toBe(next)
    expect(JSON.stringify({ messages, history })).toBe(saved)
  })

  it.each([false, true])('rebuilds after removing a later-activated tool (replacement=%s)', (replace) => {
    const replacement = { name: 'replacement', description: 'Replacement', parameters: {} }
    const retained = { name: 'retained', description: 'Retained', parameters: {} }
    const later = { name: 'later', description: 'Later', parameters: {} }
    const added = developer([{ type: 'tool-addition', toolName: 'fetch' }, { type: 'tool-addition', toolName: 'retained' }])
    const swapped = developer([
      ...replace ? [{ type: 'tool-addition' as const, toolName: 'replacement' }] : [],
      { type: 'tool-removal', toolName: 'fetch' },
    ])
    const next = developer([{ type: 'tool-addition', toolName: 'later' }])
    const history: ToolHistory = { tools: [search], updates: [
      { messageId: added.id, additions: [fetch, retained] },
      { messageId: swapped.id, additions: replace ? [replacement] : [] },
      { messageId: next.id, additions: [later] },
    ] }
    const active = [search, retained, ...replace ? [replacement] : [], later]
    const projected = projectToolUpdates([prompt, added, prompt, swapped, next], active, 'addition-only', history)
    expect(projected.tools).toEqual([search, retained, ...replace ? [replacement] : [], { ...later, deferLoading: true }])
    expect(projected.messages[0]).toBe(prompt)
    expect(roles(projected.messages)).toEqual([[{ type: 'tool-addition', toolName: 'later' }]])
  })

  it.each([false, true])('preserves explicitly deferred baseline activation across a reset (activated=%s)', (activated) => {
    const deferred = { name: 'pending', description: 'Pending', parameters: {}, deferLoading: true as const }
    const activate = developer([{ type: 'tool-addition', toolName: 'pending' }])
    const swapped = developer([{ type: 'tool-removal', toolName: 'search' }, { type: 'tool-addition', toolName: 'fetch' }])
    const history: ToolHistory = { tools: [search, deferred], updates: [
      ...activated ? [{ messageId: activate.id, additions: [deferred] }] : [],
      { messageId: swapped.id, additions: [fetch] },
    ] }
    const messages = [prompt, ...activated ? [activate] : [], swapped]
    const projected = projectToolUpdates(messages, [fetch, deferred], 'addition-only', history)
    expect(projected.tools).toEqual([
      { name: 'pending', description: 'Pending', parameters: {}, ...activated ? {} : { deferLoading: true } }, fetch,
    ])
    expect(roles(projected.messages)).toEqual([])
    const reoffered = developer([{ type: 'tool-addition', toolName: 'pending' }])
    const later = projectToolUpdates([...messages, reoffered], [fetch, deferred], 'addition-only', {
      tools: history.tools, updates: [...history.updates, { messageId: reoffered.id, additions: [deferred] }],
    })
    expect(later.tools).toEqual(projected.tools)
    expect(roles(later.messages)).toEqual(activated ? [] : [[{ type: 'tool-addition', toolName: 'pending' }]])
  })

  it('uses each rebuilt baseline to detect subsequent replacements', () => {
    const replacement = { name: 'replacement', description: 'Replacement', parameters: {} }
    const first = developer([{ type: 'tool-removal', toolName: 'search' }, { type: 'tool-addition', toolName: 'fetch' }])
    const second = developer([{ type: 'tool-removal', toolName: 'fetch' }, { type: 'tool-addition', toolName: 'replacement' }])
    const history: ToolHistory = { tools: [search], updates: [
      { messageId: first.id, additions: [fetch] }, { messageId: second.id, additions: [replacement] },
    ] }
    const projected = projectToolUpdates([prompt, first, prompt, second], [replacement], 'addition-only', history)
    expect(projected.tools).toEqual([replacement])
    expect(roles(projected.messages)).toEqual([])
  })
})
