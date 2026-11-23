/** Translating a chat selection: direction, the Host's answer, and the panel's choices. */
import { describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import {
  MESSAGES_TRANSLATE_MAX_CHARS,
  MessagesTranslationPanel,
  messagesTranslateTarget,
  parseMessagesTranslateResult,
  type MessagesTranslateRequest,
  type MessagesTranslationView,
} from '../src/messages-translate.ts'

describe('direction', () => {
  it('translates text with Chinese into English and anything else into Chinese', () => {
    expect(messagesTranslateTarget('明天下午开会')).toBe('en')
    expect(messagesTranslateTarget('Ship it 今天')).toBe('en')
    expect(messagesTranslateTarget('Ship it today')).toBe('zh')
    expect(messagesTranslateTarget('こんにちは')).toBe('zh')
  })
})

describe('answers', () => {
  it('accepts the protocol and fails anything else', () => {
    expect(parseMessagesTranslateResult({ status: 'translated', text: 'Hello' })).toEqual({ status: 'translated', text: 'Hello' })
    expect(parseMessagesTranslateResult({ status: 'unavailable' })).toEqual({ status: 'unavailable' })
    expect(parseMessagesTranslateResult({ status: 'failed', reason: 'HTTP 429' })).toEqual({ status: 'failed', reason: 'HTTP 429' })
    expect(parseMessagesTranslateResult({ status: 'translated', text: 'Hi', translatedChars: 9 }))
      .toEqual({ status: 'translated', text: 'Hi', translatedChars: 9 })
    for (const translatedChars of [0, -1, 1.5, MESSAGES_TRANSLATE_MAX_CHARS, '9']) {
      expect(parseMessagesTranslateResult({ status: 'translated', text: 'Hi', translatedChars })).toEqual({ status: 'translated', text: 'Hi' })
    }
    for (const value of [null, 'Hello', { status: 'translated', text: ' ' }, { status: 'translated' }, { status: 'other' }]) {
      expect(parseMessagesTranslateResult(value).status).toBe('failed')
    }
  })
})

describe('panel', () => {
  function fixture(answers: Array<number | undefined>, results: unknown[]) {
    const shown: MessagesTranslationView[] = []
    const pending: Array<(value: number | undefined) => void> = []
    const host = {
      locale: () => resolveDesktopLocale('zh'),
      // The working view stays open until the next view replaces it; every other view answers from `answers`.
      show: vi.fn(async (view: MessagesTranslationView) => {
        shown.push(view)
        if (view.message === '正在翻译…') return await new Promise<number | undefined>((resolve) => { pending.push(resolve) })
        for (const resolve of pending.splice(0)) resolve(undefined)
        const answer = answers.shift()
        if (answer === 0 && view.action !== undefined) await view.action.run()
        return answer === 0 && view.action !== undefined ? answers.shift() : answer
      }),
      canShow: vi.fn(() => true),
      translate: vi.fn(async (_request: MessagesTranslateRequest, _signal: AbortSignal) => results.shift()),
      copy: vi.fn(async (_text: string) => {}),
    }
    return { host, shown, panel: new MessagesTranslationPanel(host) }
  }

  it('shows the translation, copies it, and translates again in the other direction and with the other service', async () => {
    const f = fixture([0, 1, 2, 3], [
      { status: 'translated', text: '明天见' },
      { status: 'translated', text: 'See you tomorrow' },
      { status: 'translated', text: 'See you tomorrow!' },
    ])
    await f.panel.open('  See you tomorrow  ')
    expect(f.host.translate.mock.calls.map(([request]) => request)).toEqual([
      { text: 'See you tomorrow', targetLanguage: 'zh', provider: 'bing' },
      { text: 'See you tomorrow', targetLanguage: 'en', provider: 'bing' },
      { text: 'See you tomorrow', targetLanguage: 'en', provider: 'google' },
    ])
    expect(f.host.copy).toHaveBeenCalledExactlyOnceWith('明天见')
    const results = f.shown.filter(view => view.message !== '正在翻译…')
    expect(results[0]).toEqual(expect.objectContaining({ title: '翻译', message: '明天见',
      detail: '必应翻译 · 译成中文\n\n原文：\nSee you tomorrow', buttons: ['复制译文', '译成英文', '改用谷歌', '关闭'], cancelId: 3 }))
    expect(results[2]).toEqual(expect.objectContaining({ message: 'See you tomorrow!', buttons: ['复制译文', '译成中文', '改用必应', '关闭'] }))
  })

  it('offers a retry and the other service after a failure, with the reason among the details', async () => {
    const f = fixture([0, 2], [{ status: 'failed', reason: 'HTTP 429' }, new Error('ignored')])
    f.host.translate.mockResolvedValueOnce({ status: 'failed', reason: 'HTTP 429' }).mockRejectedValueOnce(new Error('the Host is not running'))
    await f.panel.open('你好')
    const failures = f.shown.filter(view => view.message === '翻译失败')
    expect(failures).toHaveLength(2)
    expect(failures[0]).toEqual(expect.objectContaining({ technicalDetails: 'HTTP 429', buttons: ['重试', '改用谷歌', '关闭'] }))
    expect(failures[1]!.technicalDetails).toBe('the Host is not running')
    expect(f.host.translate).toHaveBeenCalledTimes(2)
  })

  it('explains a profile that switched the translator off', async () => {
    const f = fixture([0], [{ status: 'unavailable' }])
    await f.panel.open('hello')
    expect(f.shown.at(-1)).toEqual(expect.objectContaining({ message: '翻译服务已关闭', buttons: ['关闭'] }))
    // The service has no Plugins-page entry: the dialog points to the configuration file.
    expect(f.shown.at(-1)!.detail).toContain('打开配置文件')
  })

  it('stops when the person closes the panel while it translates, and limits the text', async () => {
    const f = fixture([], [])
    let finish: (value: unknown) => void = () => {}
    f.host.translate.mockImplementationOnce(async () => await new Promise((resolve) => { finish = resolve }))
    f.host.show.mockImplementationOnce(async (view: MessagesTranslationView) => { f.shown.push(view); return 0 })
    await f.panel.open('a'.repeat(MESSAGES_TRANSLATE_MAX_CHARS + 10))
    finish({ status: 'translated', text: 'x' })
    expect(f.host.translate.mock.calls[0]![0].text).toHaveLength(MESSAGES_TRANSLATE_MAX_CHARS)
    expect(f.shown).toHaveLength(1)
    expect(f.shown[0]!.detail).toContain(`只翻译了前 ${String(MESSAGES_TRANSLATE_MAX_CHARS)} 个字符`)
  })

  it('says how much was translated when the Host cut the text further, counting an emoji as one character', async () => {
    const f = fixture([3], [{ status: 'translated', text: 'Smile', translatedChars: 6 }])
    await f.panel.open('😀😀😀 and the rest')
    const detail = f.shown.at(-1)!.detail ?? ''
    expect(detail).toContain('😀😀😀')
    expect(detail).not.toContain('the rest')
    expect(detail).toContain('只翻译了前 3 个字符')
    // The working view, before the answer, showed the whole selection without a note.
    expect(f.shown[0]!.detail).toContain('the rest')
    expect(f.shown[0]!.detail).not.toContain('只翻译了前')
  })

  it('ignores an empty selection', async () => {
    const f = fixture([], [])
    await f.panel.open('   ')
    expect(f.host.show).not.toHaveBeenCalled()
  })
})
