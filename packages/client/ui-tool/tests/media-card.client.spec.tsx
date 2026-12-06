// @vitest-environment jsdom
// The read_media render intent on the web side: the pure mediaCardModel
// derivation over a settled call's persisted path and its result content
// (`[{ type: 'text', envelope }, { type: 'file', attachment }]`), and the keyed
// ReadMediaRow that shows the returned audio/video file as a file tile with its
// read path. The Client has no authorized byte URL for verbatim files, so the
// card never embeds a player and never needs one to stay readable.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useDisclosure } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/use-disclosure.ts'
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { contextMenuHook, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { StartedToolCall, ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import type { AttachmentId, FileAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  formatMediaReadOutput,
  mediaKindOf,
  READ_MEDIA_MAX_BYTES,
  READ_MEDIA_TYPES,
} from '@deepseek-ai/dsh-tool-fs/src/read-media.ts'
import { rangeReadContent, type RangeReadValue } from '@deepseek-ai/dsh-tool-fs/src/read-media-output.ts'
import type { ToolTreeProps } from '../src/client/contract/slots.ts'
import { mediaCardModel, mediaKindFromName } from '../src/client/tool/models/media-card-model.ts'
import { classifyTool, toolTitleKey } from '../src/client/tool/models/tool-call-model.ts'
import { ReadMediaRow, readMediaToolview } from '../src/client/tool/toolviews/read-media-row.tsx'

afterEach(cleanup)

const SID = 's1' as SessionId
const t: ToolTreeProps['t'] = makeTranslate(zh, commonZh)
const ARGS = '{"file_path":"clips/demo.mp4"}'

/** The envelope read_media writes before its file block (plan §3.4). */
const ENVELOPE = 'Read video "demo.mp4" (video/mp4, 5.0 MiB) from /w/app/clips/demo.mp4; it is shown below for the rest of this turn.'

const sampleFile: FileAttachmentRef = {
  attachmentId: brandString<AttachmentId>('sha256:0f3c9e5b7a1d2c4e6f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6'),
  name: 'demo.mp4',
  bytes: 5 * 1024 * 1024,
}

const sourcePath = '/w/app/clips/original.mp4'

function rangeResult(): RangeReadValue {
  return {
    mode: 'ranges', path: sourcePath, source_version: 'v1', source_duration_ms: 80_000,
    clips: [30_000, 45_000].map((start, index) => ({
      range_index: index + 1, requested_start_ms: start, requested_end_ms: start + 15_000,
      actual_start_ms: start + 40, actual_end_ms: start + 15_000,
      video_start_ms: start + 40, video_end_ms: start + 15_000, video_stream: 2,
      audio_start_ms: index === 0 ? start + 10 : null, audio_end_ms: index === 0 ? start + 14_990 : null,
      audio_stream: index === 0 ? 0 : null, width: 640, height: 360, processing: 'H.264; stereo AAC',
      file: { ...sampleFile, name: `clip-${index + 1}.mp4`, kind: 'video', mediaType: 'video/mp4' },
    })),
  }
}

const missingFilm = { name: 'MediaInputError', code: 'MEDIA_RANGE_FILM_NOT_INSTALLED' }

const running = (): StartedToolCall => ({
  phase: 'start' as const, args: PartialArguments.fromText(ARGS), callId: 'c1', name: 'read_media', argsRaw: ARGS,
  turn: 1, step: 1, time: 1_000, subCalls: [],
})

const settled = (over?: Partial<ToolResultNode>): ToolResultNode => {
  const call = over?.call === undefined ? { name: 'read_media', argsRaw: ARGS } : over.call
  return {
    kind: 'tool-result', seq: 10, time: 2_000, callId: 'c1',
    name: call?.name ?? '', args: call === null ? PartialArguments.EMPTY : PartialArguments.fromText(call.argsRaw),
    call,
    callTime: 1_000,
    content: [
      { type: 'text', text: ENVELOPE },
      { type: 'file', attachment: sampleFile },
    ],
    isError: false,
    meta: { path: '/w/app/clips/demo.mp4' }, subCalls: [], ...over,
  }
}

const withFile = (attachment: unknown, envelope = ENVELOPE) => [
  { type: 'text', text: envelope },
  { type: 'file', attachment },
]

describe('mediaCardModel', () => {
  it('derives the card from the persisted path, the envelope, and the file block', () => {
    expect(mediaCardModel(settled())).toEqual({
      path: '/w/app/clips/demo.mp4',
      files: [{ attachment: sampleFile, kind: 'video', mediaType: 'video/mp4' }],
      extraText: null,
    })
  })

  it('reads an audio envelope, whatever quotes or parentheses the name carries', () => {
    const song = { ...sampleFile, name: 'take "1" (live).mp3', bytes: 1234 }
    const envelope = 'Read audio "take "1" (live).mp3" (audio/mpeg, 1.2 KiB) from C:\\w\\take "1" (live).mp3; it is shown below for the rest of this turn.'
    expect(mediaCardModel(settled({ content: withFile(song, envelope) } as never))?.files)
      .toEqual([{ attachment: song, kind: 'audio', mediaType: 'audio/mpeg' }])
  })

  it('rebuilds the reference from its three fields only', () => {
    const noisy = { ...sampleFile, extra: 'dropped' }
    expect(mediaCardModel(settled({ content: withFile(noisy) } as never))?.files[0]?.attachment).toEqual(sampleFile)
  })

  it('falls back to the extension for a file no envelope describes', () => {
    const second = { ...sampleFile, attachmentId: 'sha256:second', name: 'voice.wav', bytes: 10 }
    const model = mediaCardModel(settled({
      content: [...withFile(sampleFile), { type: 'file', attachment: second }],
    } as never))
    expect(model?.files.map(file => [file.kind, file.mediaType])).toEqual([['video', 'video/mp4'], ['audio', null]])
  })

  it('keeps appended non-envelope text', () => {
    const model = mediaCardModel(settled({
      content: [...withFile(sampleFile), { type: 'text', text: 'hook: transcoded copy available' }],
    } as never))
    expect(model?.extraText).toBe('hook: transcoded copy available')
  })

  it('also accepts the neutral whole-file summary', () => {
    const text = 'Read video "demo.mp4" (video/mp4, 5.0 MiB) from /w/app/clips/demo.mp4.'
    expect(mediaCardModel(settled({ content: [{ type: 'text', text }, { type: 'file', attachment: sampleFile }] })))
      .toEqual(mediaCardModel(settled()))
  })

  it('reads clip coordinates from the matching metadata, even if no result text was retained', () => {
    const meta = rangeResult()
    const content = rangeReadContent(meta).filter(block => block.type === 'file')
    expect(mediaCardModel(settled({ content, meta }))?.files.map(file => file.clip?.requested.start)).toEqual([30_000, 45_000])
  })

  it('keeps both labels for repeated intervals and preserves text appended to a prepared summary', () => {
    const meta = rangeResult(), clip = meta.clips[0]!
    meta.clips = [clip, { ...clip, range_index: 2 }]
    const content = rangeReadContent(meta).map(block => block.type === 'text' ? { ...block, text: `${block.text}\nHook detail` } : block)
    const result = mediaCardModel(settled({ meta, content }))
    expect(result?.files.map(file => [file.clip?.index, file.attachment.name])).toEqual([[1, 'clip-1.mp4'], [2, 'clip-1.mp4']])
    expect(result?.extraText).toBe('Hook detail\nHook detail')
  })

  it('preserves unrecognized summary text alongside a single verified clip', () => {
    const meta = rangeResult()
    meta.clips = meta.clips.slice(0, 1)
    const content = [{ type: 'text' as const, text: 'Different summary' }, ...rangeReadContent(meta).filter(part => part.type === 'file')]
    const result = mediaCardModel(settled({ meta, content, parentCallId: 'program' }))
    expect(result?.files).toHaveLength(1)
    expect(result?.extraText).toBe('Different summary')
  })

  it('keeps generic output for missing or inconsistent clip metadata and attachments', () => {
    const meta = rangeResult(), content = rangeReadContent(meta)
    const [first, second] = meta.clips
    for (const malformed of [
      {}, { ...meta, path: '' }, { ...meta, source_duration_ms: 0 }, { ...meta, clips: null },
      { ...meta, clips: [second, first] }, { ...meta, clips: [first] }, { ...meta, clips: [null, second] },
      { ...meta, clips: [{ ...first, file: {} }, second] }, { ...meta, clips: [{ ...first, width: 0 }, second] },
      { ...meta, clips: [{ ...first, audio_stream: null }, second] }, { ...meta, source_duration_ms: 52_000 },
      { ...meta, clips: [{ ...first, actual_end_ms: 10 }, second] }, { ...meta, source_version: null },
      { ...meta, clips: [{ ...first, video_end_ms: 100_000 }, second] },
    ]) expect(mediaCardModel(settled({ meta: malformed, content }))).toBeNull()
  })

  it('declines a block type the card does not render', () => {
    for (const extra of [
      { type: 'image', attachment: {} },
      { type: 'reasoning', text: 'thinking' },
      { type: 'text' },
      { type: 'text', text: 7 },
      'not-an-object',
      null,
    ]) {
      const node = settled({ content: [...settled().content, extra] } as never)
      expect(() => mediaCardModel(node)).not.toThrow()
      expect(mediaCardModel(node)).toBeNull()
    }
  })

  it('declines a malformed file reference', () => {
    for (const bad of [
      null, 'ref', [], {},
      { ...sampleFile, attachmentId: '' },
      { ...sampleFile, attachmentId: 7 },
      { ...sampleFile, name: '' },
      { ...sampleFile, name: 5 },
      { ...sampleFile, bytes: 0 },
      { ...sampleFile, bytes: 1.5 },
      { ...sampleFile, bytes: '5' },
    ]) {
      const node = settled({ content: withFile(bad) } as never)
      expect(() => mediaCardModel(node)).not.toThrow()
      expect(mediaCardModel(node)).toBeNull()
    }
  })

  it('reads the envelope read_media itself writes, for every inline media type', () => {
    // Contract with the Host tool: the card parses the sentence `formatMediaReadOutput` produces, so a
    // wording change on either side fails here instead of silently degrading the card to the generic row.
    const names = ['demo', 'take "1" (live)', 'a; b) from c']
    const paths = ['/w/app/clips/', 'C:\\w\\clips\\']
    const sizes = [512, 1234, 5 * 1024 * 1024, READ_MEDIA_MAX_BYTES]
    for (const [mediaType, extension] of Object.entries(READ_MEDIA_TYPES)) {
      const kind = mediaKindOf(mediaType)
      expect(kind).toBeDefined()
      for (const [index, stem] of names.entries()) {
        const name = `${stem}.${extension}`
        const bytes = sizes[index % sizes.length] as number
        const path = `${paths[index % paths.length] as string}${name}`
        const attachment = { ...sampleFile, name, bytes }
        const envelope = formatMediaReadOutput({
          path,
          file: { attachmentId: attachment.attachmentId, name, bytes, mediaType, kind: kind as 'audio' | 'video' },
        })
        expect(mediaCardModel(settled({ content: withFile(attachment, envelope), meta: { path } } as never)))
          .toEqual({ path, files: [{ attachment, kind, mediaType }], extraText: null })
      }
    }
  })

  it('declines a result without the envelope or without a file', () => {
    expect(mediaCardModel(settled({ content: [{ type: 'text', text: ENVELOPE }] } as never))).toBeNull()
    expect(mediaCardModel(settled({ content: [{ type: 'file', attachment: sampleFile }] } as never))).toBeNull()
    expect(mediaCardModel(settled({ content: withFile(sampleFile, 'Read video demo.mp4') } as never))).toBeNull()
    expect(mediaCardModel(settled({ content: [] }))).toBeNull()
  })

  it('declines an extra file that is neither audio nor video', () => {
    const pdf = { ...sampleFile, attachmentId: 'sha256:pdf', name: 'notes.pdf' }
    expect(mediaCardModel(settled({
      content: [...withFile(sampleFile), { type: 'file', attachment: pdf }],
    } as never))).toBeNull()
  })

  it('declines a root call without its persisted path, and falls back for a nested one', () => {
    for (const meta of [undefined, null, 'meta', [], {}, { path: '' }, { path: 7 }]) {
      expect(mediaCardModel(settled({ meta }))).toBeNull()
    }
    expect(mediaCardModel(settled({ parentCallId: 'parent', meta: undefined }))?.path).toBe('clips/demo.mp4')
    expect(mediaCardModel(settled({ parentCallId: 'parent', meta: { path: '/p/x.mp4' } }))?.path).toBe('/p/x.mp4')
  })

  it('declines a running call, an error, and another tool', () => {
    expect(mediaCardModel(running())).toBeNull()
    expect(mediaCardModel(settled({ isError: true }))).toBeNull()
    expect(mediaCardModel(settled({ call: { name: 'read_image', argsRaw: ARGS } }))).toBeNull()
    expect(mediaCardModel(settled({ call: { name: 'read_media', argsRaw: '{"file_path":"  "}' } }))).toBeNull()
  })

  it('classifies extensions like the model route', () => {
    expect(['a.MP4', 'a.mkv', 'a.webm', 'a.3gp'].map(mediaKindFromName)).toEqual(['video', 'video', 'video', 'video'])
    expect(['a.mp3', 'a.opus', 'a.AIF'].map(mediaKindFromName)).toEqual(['audio', 'audio', 'audio'])
    expect(['a.pdf', 'mp4', 'a.'].map(mediaKindFromName)).toEqual([undefined, undefined, undefined])
  })
})

describe('ReadMediaRow keyed toolview', () => {
  const list = () => createSnapshotStore<SessionListState>({
    ids: [SID],
    byId: { [SID]: { id: SID, displayTitle: 'r', running: false, retainedBy: {}, blank: false, updatedAt: 0, cwd: '/w/app' } },
    phase: 'ready',
    projectionsBySession: {},
  })

  const rowProps = (block: StartedToolCall | ToolResultNode): Parameters<typeof ReadMediaRow>[0] => ({
    useDisclosure, callId: 'c1', toolName: 'read_media',
    ...('kind' in block ? { phase: 'result' as const, block } : { phase: block.phase, block }),
    openFile: vi.fn(), loadImage: vi.fn(() => Promise.reject(new Error('not used'))),
    useContextMenu: contextMenuHook(), resolveFilePath: path => path,
    useFilmDiscovery: bindSnapshotSelector(createSnapshotStore(true)), openDiscover: vi.fn(() => true),
    sessionId: SID, useSessions: bindSnapshotSelector(list()), cwd: '/w/app',
    t,
  } as Parameters<typeof ReadMediaRow>[0])

  const toggleRow = (view: { container: HTMLElement }) => {
    fireEvent.click(view.container.querySelector('[data-expandable]')!)
  }

  it('joins the read family with its own title and an openable path', () => {
    expect(classifyTool('read_media')).toBe('read')
    expect(toolTitleKey('read_media')).toBe('tool.title.readMedia')
    const openFile = vi.fn()
    const view = render(<ReadMediaRow {...rowProps(settled())} openFile={openFile} />)
    expect(view.container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe('read')
    expect(view.container.textContent).toContain('查看媒体')
    const link = view.container.querySelector('button[class*="fileLink"]')
    expect(link).not.toBeNull()
    fireEvent.click(link!)
    expect(openFile).toHaveBeenCalledWith('/w/app/clips/demo.mp4')
  })

  it('expands to the file tile — name, kind, media type, size — then the full path', () => {
    const view = render(<ReadMediaRow {...rowProps(settled())} />)
    expect(view.container.querySelector('[data-media-kind]')).toBeNull()
    toggleRow(view)
    const tile = view.container.querySelector('[data-media-kind="video"]')
    expect(tile).not.toBeNull()
    expect(tile?.querySelector('[class*="mediaName"]')?.textContent).toBe('demo.mp4')
    expect(tile?.querySelector('[class*="mediaFacts"]')?.textContent).toBe('视频 · video/mp4 · 5.0MB')
    expect(view.container.querySelector('[class*="imageMeta"]')?.textContent).toBe('/w/app/clips/demo.mp4')
    // No player: the Client has no authorized URL for verbatim file bytes.
    expect(view.container.querySelector('video, audio')).toBeNull()
  })

  it('never prints the raw file block or the model-facing envelope', () => {
    const view = render(<ReadMediaRow {...rowProps(settled())} />)
    toggleRow(view)
    const text = view.container.textContent ?? ''
    expect(text).not.toContain('"attachmentId"')
    expect(text).not.toContain('"type": "file"')
    expect(text).not.toContain('it is shown below')
  })

  it.each([undefined, 'program'])('shows all selected occurrences using the recorded source intervals, parent %s', (parentCallId) => {
    const meta = rangeResult()
    const content = [...rangeReadContent(meta), { type: 'text' as const, text: 'Processing note' }]
    const view = render(<ReadMediaRow {...rowProps(settled({ ...(parentCallId && { parentCallId }), meta, content }))} />)
    toggleRow(view)
    const tiles = view.container.querySelectorAll<HTMLElement>('[data-media-kind="video"]')
    expect(tiles).toHaveLength(2)
    const first = within(tiles[0]!), second = within(tiles[1]!)
    expect(first.getByText('片段 1 · 原片 30–45 秒')).toBeTruthy()
    expect(first.getByText('视频轨 2 · 实际 30.04–45 秒 · 640×360')).toBeTruthy()
    expect(first.getByText('音轨 0 · 30.01–44.99 秒')).toBeTruthy()
    expect(first.getByText('H.264; stereo AAC')).toBeTruthy()
    expect(second.getByText('片段 2 · 原片 45–60 秒')).toBeTruthy()
    expect(second.getByText('无音轨')).toBeTruthy()
    expect(view.getByText(sourcePath)).toBeTruthy()
    expect(view.getByText('原片时长：80 秒')).toBeTruthy()
    expect(view.getByText('Processing note')).toBeTruthy()
    expect(view.queryByText(/Prepared clip/u)).toBeNull()
  })

  it('only offers navigation for a host-classified, failed read_media result', () => {
    const content = [{ type: 'text' as const, text: 'MEDIA_RANGE_FILM_NOT_INSTALLED: install Film' }]
    const openDiscover = vi.fn(() => true)
    const props = rowProps(settled({ isError: true, error: missingFilm, content }))
    const view = render(<ReadMediaRow {...props} openDiscover={openDiscover} />)
    expect(openDiscover).not.toHaveBeenCalled()
    const button = view.getByRole('button', { name: '查看插件' })
    button.focus()
    expect(document.activeElement).toBe(button)
    fireEvent.click(button)
    expect(openDiscover).toHaveBeenCalledOnce()
    for (const over of [
      { isError: false, error: missingFilm }, { isError: true },
      { isError: true, meta: { error: missingFilm } },
      { isError: true, error: { ...missingFilm, name: 'OtherError' } },
      { isError: true, error: missingFilm, call: null },
      { isError: true, error: missingFilm, call: { name: 'run_code', argsRaw: ARGS } },
    ]) {
      view.rerender(<ReadMediaRow {...rowProps(settled({ content, ...over }))} />)
      expect(view.queryByRole('button', { name: '查看插件' })).toBeNull()
    }
  })

  it('keeps each recorded unavailability reason, including enable and update, without an install action', () => {
    const error = { name: 'MediaInputError', code: 'MEDIA_RANGE_UNAVAILABLE' }
    for (const text of ['Enable the existing Film plugin.', 'Update Film.', 'Clipping is unavailable on this host.']) {
      const view = render(<ReadMediaRow {...rowProps(settled({ isError: true, error, content: [{ type: 'text', text }] }))} />)
      expect(view.getByText(text)).toBeTruthy()
      expect(view.queryByRole('button', { name: '查看插件' })).toBeNull()
      view.unmount()
    }
  })

  it('shows the text path when discovery is missing or the tab disappears before a click', () => {
    const props = rowProps(settled({ isError: true, error: missingFilm }))
    const view = render(<ReadMediaRow {...props} useFilmDiscovery={bindSnapshotSelector(createSnapshotStore(false))} />)
    expect(view.getByRole('status').textContent).toContain('插件 → 发现')
    view.rerender(<ReadMediaRow {...props} openDiscover={() => false} />)
    fireEvent.click(view.getByRole('button', { name: '查看插件' }))
    expect(view.getByRole('status').textContent).toContain('插件 → 发现')
  })

  it('labels audio and omits an unknown media type', () => {
    const song = { ...sampleFile, name: 'memo.m4a', bytes: 2048 }
    const view = render(<ReadMediaRow {...rowProps(settled({
      content: [...withFile(sampleFile), { type: 'file', attachment: song }],
    } as never))} />)
    toggleRow(view)
    expect(view.container.querySelector('[data-media-kind="audio"] [class*="mediaFacts"]')?.textContent)
      .toBe('音频 · 2.0KB')
  })

  it('a running call renders the summary row alone', () => {
    const view = render(<ReadMediaRow {...rowProps(running())} />)
    expect(view.container.querySelector('[data-media-kind]')).toBeNull()
    expect(view.container.querySelector('[data-expandable]')).toBeNull()
  })

  it('a refusal renders its error text without a media card', () => {
    const view = render(<ReadMediaRow {...rowProps(settled({
      isError: true,
      meta: undefined,
      content: [{ type: 'text', text: 'Error: model "claude" does not accept audio/video input; switch to a model that does' }],
    } as never))} />)
    expect(view.container.textContent).toContain('does not accept audio/video input')
    toggleRow(view)
    expect(view.container.querySelector('[data-media-kind]')).toBeNull()
  })

  it('registers under the read_media key of the keyed toolview slot', () => {
    const registered: { name: unknown; key?: unknown; locale?: unknown; children?: unknown }[] = []
    const ctx = { inject: () => undefined, slots: {
      inject: (_name: string, callback: () => () => void) => callback(),
      register: (options: { name: unknown; key?: unknown }) => {
        registered.push(options)
        return () => undefined
      },
    } } as unknown as Context
    readMediaToolview.apply(ctx)
    expect(registered).toMatchObject([{ name: 'tool.call.toolview', key: 'read_media', locale: 'conversation' }])
    expect(registered[0]).not.toHaveProperty('children')
    expect(readMediaToolview.inject).toEqual(['slots', 'sessions'])
  })
})
