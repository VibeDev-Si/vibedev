/**
 * VibeDev Messages: translate text the person selected in the chat. The selection reaches only the main process and
 * the Host, whose `translator` service (the one the VibeDev island uses) translates it through Bing by default or
 * Google; the application document never sees it, and the translation is shown only to the person, in a shell panel
 * with copy, direction and provider choices.
 */
import type { DesktopLocale } from './locale.ts'
import { formatDesktopMessage } from './locale.ts'

/** Providers the panel offers: the anonymous ones, which need no Session. */
export type MessagesTranslateProvider = 'bing' | 'google'
/** Target languages: Chinese, or English for text that holds Chinese. */
export type MessagesTranslateLanguage = 'zh' | 'en'

/** One translation the shell asks the Host for (apps/desktop-host/src/messages-translate.ts checks the same). */
export interface MessagesTranslateRequest {
  readonly text: string
  readonly targetLanguage: MessagesTranslateLanguage
  readonly provider: MessagesTranslateProvider
}

/** The Host's answer after checking. */
export type MessagesTranslateResult =
  /** `translatedChars`: the UTF-16 length of the part the Host translated, when its translator's limit cut the text. */
  | { readonly status: 'translated'; readonly text: string; readonly translatedChars?: number }
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed'; readonly reason: string }

/** Longest text translated at once, in UTF-16 code units; the translator's own default limit. */
export const MESSAGES_TRANSLATE_MAX_CHARS = 4000
/** How long the shell waits for the Host, a little longer than the Host's own 20-second deadline. */
export const MESSAGES_TRANSLATE_DEADLINE_MS = 25_000
/** Longest part of the source the panel repeats under the translation. */
const SOURCE_PREVIEW_CHARS = 600

const HAS_CHINESE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

/**
 * @param text - any text.
 * @param max - most UTF-16 code units to keep.
 * @returns the text cut to at most `max` code units without splitting a surrogate pair, so no emoji is cut in half.
 */
export function messagesTranslateLimit(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

/**
 * @param text - the selection.
 * @returns English for text that holds Chinese characters, Chinese otherwise.
 */
export function messagesTranslateTarget(text: string): MessagesTranslateLanguage {
  return HAS_CHINESE.test(text) ? 'en' : 'zh'
}

/**
 * @param value - the Host's unchecked answer.
 * @returns the answer, or `failed` for anything outside the protocol.
 */
export function parseMessagesTranslateResult(value: unknown): MessagesTranslateResult {
  if (typeof value !== 'object' || value === null || !('status' in value)) return { status: 'failed', reason: 'malformed answer' }
  if (value.status === 'translated' && 'text' in value && typeof value.text === 'string' && value.text.trim() !== '') {
    const cut = 'translatedChars' in value && typeof value.translatedChars === 'number' && Number.isSafeInteger(value.translatedChars)
      && value.translatedChars > 0 && value.translatedChars < MESSAGES_TRANSLATE_MAX_CHARS ? value.translatedChars : undefined
    return cut === undefined ? { status: 'translated', text: value.text } : { status: 'translated', text: value.text, translatedChars: cut }
  }
  if (value.status === 'unavailable') return { status: 'unavailable' }
  const reason = value.status === 'failed' && 'reason' in value && typeof value.reason === 'string' ? value.reason.slice(0, 300) : 'malformed answer'
  return { status: 'failed', reason }
}

/** The panel content the shell shows; the shell's dialog renders it. */
export interface MessagesTranslationView {
  readonly title: string
  readonly message: string
  readonly detail: string
  readonly buttons: readonly string[]
  readonly cancelId: number
  readonly technicalDetails?: string
  /** A button that runs `run` and keeps the panel open. */
  readonly action?: { readonly index: number; run(): Promise<boolean> }
}

/** Shell services the panel uses. */
export interface MessagesTranslationPanelHost {
  locale(): DesktopLocale
  /** @returns whether the panel can be shown now (no mandatory update, a window to show it in). */
  canShow(): boolean
  /**
   * @param view - the content.
   * @returns the button the person chose, or undefined when the panel was closed, replaced or could not be shown.
   */
  show(view: MessagesTranslationView): Promise<number | undefined>
  /**
   * @param request - one translation.
   * @param signal - aborted when the panel no longer waits for it; the Host then stops the translation.
   * @returns the Host's unchecked answer; rejects when the Host is unavailable or the request is aborted.
   */
  translate(request: MessagesTranslateRequest, signal: AbortSignal): Promise<unknown>
  /** @param text - text for the clipboard. @returns after it is written. */
  copy(text: string): Promise<void>
}

/** The translation panel; opening it again replaces what it shows. */
export class MessagesTranslationPanel {
  private generation = 0

  /** @param host - shell services. */
  constructor(private readonly host: MessagesTranslationPanelHost) {}

  /**
   * Translate a selection and show the result until the person closes the panel.
   * @param selection - text the person selected in the chat.
   * @returns after the panel closed or was replaced; never rejects.
   */
  async open(selection: string): Promise<void> {
    const generation = ++this.generation
    const whole = selection.trim()
    const text = messagesTranslateLimit(whole, MESSAGES_TRANSLATE_MAX_CHARS)
    // Nothing leaves the shell unless the panel that shows the result can be shown.
    if (text === '' || !this.host.canShow()) return
    let target = messagesTranslateTarget(text)
    let provider: MessagesTranslateProvider = 'bing'
    const current = (): boolean => generation === this.generation
    for (;;) {
      const messages = this.host.locale().messages
      const source = this.source(text, whole.length > text.length ? text.length : undefined)
      const working = this.host.show({ title: messages.messagesTranslateTitle, message: messages.messagesTranslateWorking,
        detail: source, buttons: [messages.messagesTranslateClose], cancelId: 0 })
      const abort = new AbortController()
      const translation = this.host.translate({ text, targetLanguage: target, provider }, abort.signal)
        .then(parseMessagesTranslateResult, (error: unknown): MessagesTranslateResult =>
          ({ status: 'failed', reason: error instanceof Error ? error.message.slice(0, 300) : 'the Host did not answer' }))
      const first = await Promise.race([working.then(() => 'closed' as const), translation])
      if (first === 'closed' || !current()) {
        // Closed, replaced, or ended by a mandatory update: the Host stops the translation.
        abort.abort()
        return
      }
      // The Host may have translated less than it was sent; the result then says how much.
      const translated = first.status === 'translated' && first.translatedChars !== undefined && first.translatedChars < text.length
        ? this.source(text, first.translatedChars) : source
      const choice = await this.result(first, text, translated, target, provider)
      if (!current() || choice === 'close') return
      if (choice === 'direction') target = target === 'zh' ? 'en' : 'zh'
      if (choice === 'provider') provider = provider === 'bing' ? 'google' : 'bing'
    }
  }

  /**
   * @param text - the text sent for translation.
   * @param translated - UTF-16 length of the part translated when not all of the selection was; undefined for all.
   * @returns the source line of the panel, with the number of characters translated when the text was cut.
   */
  private source(text: string, translated: number | undefined): string {
    const messages = this.host.locale().messages
    const part = translated === undefined ? text : text.slice(0, translated)
    const preview = part.length > SOURCE_PREVIEW_CHARS ? `${part.slice(0, SOURCE_PREVIEW_CHARS)}…` : part
    const source = formatDesktopMessage(messages.messagesTranslateSource, { text: preview })
    if (translated === undefined) return source
    // Counted in characters as the person sees them: an emoji, even one made of several, counts as one.
    const count = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(part)).length
    return `${source}\n${formatDesktopMessage(messages.messagesTranslateTruncated, { count: String(count) })}`
  }

  /** @returns what the person chose on the result. */
  private async result(result: MessagesTranslateResult, _text: string, source: string, target: MessagesTranslateLanguage,
    provider: MessagesTranslateProvider): Promise<'close' | 'direction' | 'provider' | 'retry'> {
    const messages = this.host.locale().messages
    const providerName = provider === 'bing' ? messages.messagesTranslateBing : messages.messagesTranslateGoogle
    const otherProvider = provider === 'bing' ? messages.messagesTranslateUseGoogle : messages.messagesTranslateUseBing
    if (result.status === 'unavailable') {
      await this.host.show({ title: messages.messagesTranslateTitle, message: messages.messagesTranslateUnavailable,
        detail: messages.messagesTranslateUnavailableDetail, buttons: [messages.messagesTranslateClose], cancelId: 0 })
      return 'close'
    }
    if (result.status === 'failed') {
      const choice = await this.host.show({ title: messages.messagesTranslateTitle, message: messages.messagesTranslateFailed,
        detail: `${formatDesktopMessage(messages.messagesTranslateFailedDetail, { provider: providerName })}\n\n${source}`,
        buttons: [messages.messagesTranslateRetry, otherProvider, messages.messagesTranslateClose], cancelId: 2,
        technicalDetails: result.reason })
      return choice === 0 ? 'retry' : choice === 1 ? 'provider' : 'close'
    }
    const language = target === 'zh' ? messages.messagesTranslateChinese : messages.messagesTranslateEnglish
    const choice = await this.host.show({
      title: messages.messagesTranslateTitle,
      message: result.text,
      detail: `${formatDesktopMessage(messages.messagesTranslateVia, { provider: providerName, language })}\n\n${source}`,
      buttons: [messages.messagesTranslateCopy, target === 'zh' ? messages.messagesTranslateToEnglish : messages.messagesTranslateToChinese,
        otherProvider, messages.messagesTranslateClose],
      cancelId: 3,
      action: { index: 0, run: async () => { await this.host.copy(result.text); return false } },
    })
    return choice === 1 ? 'direction' : choice === 2 ? 'provider' : 'close'
  }
}
