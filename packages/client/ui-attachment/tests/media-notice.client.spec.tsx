// @vitest-environment jsdom
// The composer's advisory notice for attached audio/video files the model will
// see only as a name and path: an oversized file or a format off
// the inline media allowlist. It reads only the file's name and size, never the
// model, and it never blocks sending.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx'
import type {
  ComposerAttachment, ComposerAttachmentsProps,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { en, zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { ComposerAttachments } from '../src/client/ComposerAttachments.tsx'
import { MEDIA_ATTACHMENT_MAX_BYTES, mediaAttachmentNotice } from '../src/client/media-notice.ts'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const MIB = 1024 * 1024

describe('mediaAttachmentNotice', () => {
  it('pins the 14 MiB default', () => {
    expect(MEDIA_ATTACHMENT_MAX_BYTES).toBe(14 * MIB)
  })

  it.each([
    'clip.mp4', 'clip.M4V', 'clip.mov', 'clip.webm', 'clip.avi', 'clip.mpeg', 'clip.mpg', 'clip.3gp', 'clip.flv',
    'clip.wmv', 'clip.mkv',
  ])('describes whole-video delivery for %s at and under the ceiling', (name) => {
    expect(mediaAttachmentNotice(name, 1)).toBe('whole-video')
    expect(mediaAttachmentNotice(name, 14 * MIB)).toBe('whole-video')
  })

  it.each(['voice.m4a', 'voice.opus', 'song.mp3', 'song.wav', 'song.aac', 'song.flac', 'song.ogg', 'song.oga', 'song.aiff', 'song.aif'])('accepts %s at and under the ceiling', (name) => {
    expect(mediaAttachmentNotice(name, 1)).toBeNull()
    expect(mediaAttachmentNotice(name, 14 * MIB)).toBeNull()
  })

  it.each([['clip.mp4', 32], ['song.MP3', 25], ['take.mov', 32], ['take.WEBM', 32], ['take.mkv', 32], ['a.flac', 25], ['a.aac', 25], ['a.opus', 25]] as const)('uses the format ceiling for %s', (name, limit) => {
    expect(mediaAttachmentNotice(name, limit * MIB)).not.toBe('too-large')
    expect(mediaAttachmentNotice(name, limit * MIB + 1)).toBe('too-large')
  })

  it.each(['voice.amr', 'song.WMA'])('flags %s as a format the model cannot view', (name) => {
    expect(mediaAttachmentNotice(name, 1)).toBe('unsupported-format')
    // Format first: converting to MP4/MP3 is the way out for both.
    expect(mediaAttachmentNotice(name, 20 * MIB)).toBe('unsupported-format')
  })

  it.each(['report.pdf', 'archive.zip', 'notes', 'photo.png', 'mp4', ''])('leaves %j alone whatever its size', (name) => {
    expect(mediaAttachmentNotice(name, 50 * MIB)).toBeNull()
  })
})

/** Interpolating translator over one real conversation locale table. */
function translator(table: Readonly<Record<string, string>>): ComposerAttachmentsProps['t'] {
  return (key: string, params?: Readonly<Record<string, unknown>>) =>
    (table[key] ?? key).replace(/\{(\w+)\}/gu, (whole, name: string) => {
      const value = params?.[name]
      return typeof value === 'string' || typeof value === 'number' ? String(value) : whole
    })
}

/** A draft file whose reported size is `bytes` without allocating it. */
function mediaDraft(id: string, name: string, bytes: number): ComposerAttachment {
  const file = new File([Uint8Array.of(1)], name)
  Object.defineProperty(file, 'size', { value: bytes })
  return { kind: 'file', id: id as ComposerAttachment['id'], file }
}

/** The renderer's portal into this test document, as a mounted Slot receives it. */
const Portal = createDocumentPortal(document)

function renderRail(attachments: readonly ComposerAttachment[], t = translator(zh)) {
  return render(
    <ComposerAttachments
      attachments={attachments}
      canAcceptDrop
      onAddFiles={() => {}}
      onRemoveAttachment={() => {}}
      uploads={{}}
      onRetryFile={() => {}}
      uploadFailureText={reason => reason}
      t={t}
      readFileDrag={() => undefined}
      useDocumentPortal={() => Portal}
    />,
  )
}

describe('ComposerAttachments media notice', () => {
  it('names each affected file with its reason, in draft order', () => {
    const view = renderRail([
      mediaDraft('a', 'big.mp4', 33 * MIB),
      mediaDraft('b', 'small.mp4', 2 * MIB),
      mediaDraft('c', 'talk.wma', 3 * MIB),
      mediaDraft('d', 'report.pdf', 30 * MIB),
    ])
    const items = [...view.container.querySelectorAll('[data-media-notice]')]
    expect(items.map(item => item.getAttribute('data-media-notice'))).toEqual(['too-large', 'unsupported-format'])
    expect(items.map(item => item.textContent)).toEqual([
      'big.mp4：这个文件超过 32 MiB，模型只能看到文件名和路径',
      'talk.wma：这种格式模型无法直接查看，可转成 MP4 或 MP3',
    ])
  })

  it('renders the English copy from the same keys', () => {
    const view = renderRail([mediaDraft('a', 'big.mov', 33 * MIB), mediaDraft('b', 'voice.amr', 1)], translator(en))
    expect([...view.container.querySelectorAll('[data-media-notice]')].map(item => item.textContent)).toEqual([
      'big.mov: This file is over 32 MiB, so the model sees only its name and path',
      "voice.amr: The model can't view this format directly; convert it to MP4 or MP3",
    ])
  })

  it('explains whole-video delivery once before sending and offers a workspace path for a time range', () => {
    const image: ComposerAttachment = {
      kind: 'image', id: 'img' as ComposerAttachment['id'],
      file: new File([Uint8Array.of(1)], 'shot.png', { type: 'image/png' }), previewUrl: 'blob:img',
    }
    const view = renderRail([mediaDraft('a', 'clip.mp4', 14 * MIB), mediaDraft('b', 'other.mov', MIB), image])
    const notices = view.container.querySelectorAll('[data-whole-video-notice]')
    expect(notices).toHaveLength(1)
    expect(notices[0]?.textContent).toBe(zh['file.fullVideoNotice'])
    expect(view.container.querySelector('[data-media-notice]')).toBeNull()
  })

  it('keeps the file card itself unchanged, so sending is not blocked', () => {
    const view = renderRail([mediaDraft('a', 'big.mp4', 33 * MIB)])
    // The card still shows the ordinary uploading state; the notice is a separate line.
    expect(view.container.querySelector('[title="big.mp4"]')).not.toBeNull()
    expect(view.container.querySelector('[data-media-notices]')).not.toBeNull()
  })
})
