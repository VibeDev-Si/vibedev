// @vitest-environment jsdom
/** Cloud recognition guidance, location cues, classified failures, and the automatic preference. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SpeechCatalog, TranscriptionRequest } from '@deepseek-ai/dsh-experimental-api-speech-to-text/types'
import type { SpeechFailureCode, SpeechPreparationState, SpeechProviderId, SpeechProviderView, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { VoiceInput, type VoiceInputProps } from '../src/client/VoiceInput.tsx'
import { VoicePreparation } from '../src/client/PreparationCard.tsx'
import { VoiceSetupPrompt, type VoiceSetupPromptProps } from '../src/client/VoiceSetupPrompt.tsx'
import { automaticProviders, guidanceAccount, offeredLanguages, providerLabel, speechAccount, voiceGuidance } from '../src/client/guidance.ts'
import { Recording } from '../src/client/audio.ts'
import type { SpeechReadiness } from '../src/client/readiness.ts'
import { zh } from '../src/client/locales.ts'

beforeEach(() => { vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1)); vi.stubGlobal('cancelAnimationFrame', vi.fn()) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const t = makeTranslate(zh, commonZh)
const CLOUD = 'deepseek-asr' as SpeechProviderId, LOCAL = 'sensevoice-local' as SpeechProviderId
/** The VibeDev account plugin's recognizer, which VibeDev's voice bundle tries first. */
const VIBEDEV = 'vibedev-asr' as SpeechProviderId
/** The automatic order VibeDev's voice bundle configures: DeepSeek's recognizer is used only when chosen. */
const VIBEDEV_ORDER = [VIBEDEV, LOCAL]
const signedOut: SpeechPreparationState = { phase: 'unavailable', reason: 'sign-in-required' }

/** Providers present in a test catalog by their states, and the selection the Host reports. */
interface CatalogOptions {
  cloud?: SpeechPreparationState
  local?: SpeechPreparationState
  vibedev?: SpeechPreparationState
  mode?: 'auto' | 'explicit'
  selected?: SpeechProviderId
  language?: string
  /** The automatic order the Host reports; absent, as from an upstream Host. */
  order?: readonly SpeechProviderId[]
}

function catalog(options: CatalogOptions): SpeechCatalog {
  const providers: SpeechProviderView[] = []
  if (options.local) providers.push({ id: LOCAL, name: 'SenseVoiceSmall (INT8)', location: 'host-local', languages: ['auto', 'zh', 'en', 'yue', 'ja', 'ko'], preparation: options.local,
    setupEstimate: { recommendedDiskBytes: 1e9, expectedMemoryBytes: 1e9, minimumMinutes: 1, maximumMinutes: 10 } })
  if (options.cloud) providers.push({ id: CLOUD, name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation: options.cloud })
  // Registered last, as an account plugin that loads after the bundle would, so the card order cannot come from registration.
  if (options.vibedev) providers.push({ id: VIBEDEV, name: 'VibeDev', location: 'cloud', languages: ['auto'], preparation: options.vibedev })
  return { providers, maxAudioBytes: 1000, maxDurationSeconds: 120, ...options.order === undefined ? {} : { autoOrder: options.order },
    selection: { mode: options.mode ?? 'auto', providerId: options.selected ?? CLOUD, language: options.language ?? 'zh' } }
}

describe('guidance', () => {
  it('derives the microphone guidance from the selected provider', () => {
    expect(voiceGuidance(null, true)).toBe('unavailable')
    expect(voiceGuidance(catalog({ cloud: { phase: 'ready' } }), false)).toBe('unavailable')
    expect(voiceGuidance(catalog({ cloud: { phase: 'ready' } }), true)).toBeNull()
    expect(voiceGuidance(catalog({ cloud: signedOut, mode: 'explicit' }), true)).toBe('sign-in')
    expect(voiceGuidance(catalog({ cloud: { phase: 'failed', message: 'no token' } }), true)).toBe('unavailable')
    expect(voiceGuidance(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL }), true)).toBe('install-or-sign-in')
    expect(voiceGuidance(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL, mode: 'explicit' }), true)).toBe('install')
    expect(voiceGuidance(catalog({ cloud: { phase: 'ready' }, local: { phase: 'unprepared' }, selected: LOCAL }), true)).toBe('install')
    expect(voiceGuidance(catalog({ local: { phase: 'checking', startedAt: 0 }, selected: LOCAL }), true)).toBe('unavailable')
  })

  it('lists the providers of the automatic order the Host reports, or every provider for a Host that reports none', () => {
    const all = { cloud: signedOut, local: { phase: 'unprepared' }, vibedev: signedOut } as const
    expect(automaticProviders(catalog({ ...all, order: VIBEDEV_ORDER })).map(row => row.id)).toEqual([VIBEDEV, LOCAL])
    // An ordered id that is not registered, as with an account plugin without VibeDev's recognizer, is skipped.
    expect(automaticProviders(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, order: VIBEDEV_ORDER })).map(row => row.id)).toEqual([LOCAL])
    expect(automaticProviders(catalog(all)).map(row => row.id)).toEqual([LOCAL, CLOUD, VIBEDEV])
    expect(automaticProviders(null)).toEqual([])
  })

  it('offers a sign-in beside the local download only for a cloud provider of the automatic order, naming its account', () => {
    expect(speechAccount(catalog({ vibedev: signedOut }).providers[0]!)).toBe('vibedev')
    expect(speechAccount(catalog({ cloud: signedOut }).providers[0]!)).toBe('deepseek')
    expect(guidanceAccount(catalog({ vibedev: signedOut, mode: 'explicit', selected: VIBEDEV }), 'sign-in')).toBe('vibedev')
    expect(guidanceAccount(catalog({ vibedev: signedOut, cloud: signedOut, mode: 'explicit' }), 'sign-in')).toBe('deepseek')
    const unprepared = { local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER } as const
    // Signed in to neither account, or to DeepSeek only: VibeDev's recognizer waits, DeepSeek's is outside the order.
    for (const cloud of [signedOut, { phase: 'ready' }] as const) {
      const fallback = catalog({ ...unprepared, vibedev: signedOut, cloud })
      expect(voiceGuidance(fallback, true)).toBe('install-or-sign-in')
      expect(guidanceAccount(fallback, 'install-or-sign-in')).toBe('vibedev')
    }
    // Without VibeDev's recognizer, or while it waits for no sign-in, a DeepSeek sign-in would not change Automatic.
    expect(voiceGuidance(catalog({ ...unprepared, cloud: signedOut }), true)).toBe('install')
    expect(voiceGuidance(catalog({ ...unprepared, cloud: signedOut, vibedev: { phase: 'failed', message: 'gateway' } }), true)).toBe('install')
    // An upstream Host, or a saved order that still lists DeepSeek first, offers DeepSeek's sign-in as upstream does.
    expect(guidanceAccount(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL }), 'install-or-sign-in')).toBe('deepseek')
    const saved = catalog({ ...unprepared, cloud: signedOut, vibedev: signedOut, order: [CLOUD, LOCAL] })
    expect([voiceGuidance(saved, true), guidanceAccount(saved, 'install-or-sign-in')]).toEqual(['install-or-sign-in', 'deepseek'])
    expect(guidanceAccount(catalog({ ...unprepared, vibedev: signedOut }), 'install')).toBe('deepseek')
    expect(guidanceAccount(null, null)).toBe('deepseek')
  })

  it('labels providers by processing location and offers every listed language in menu order', () => {
    const both = catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' } })
    expect(both.providers.map(row => providerLabel(row, t))).toEqual(['SenseVoiceSmall (INT8) 本地识别', 'DeepSeek 云端识别'])
    expect(offeredLanguages(both, ['auto', 'zh', 'en', 'ja', 'es'])).toEqual(['auto', 'zh', 'en', 'ja', 'yue', 'ko'])
    expect(offeredLanguages(catalog({ local: { phase: 'ready' }, selected: LOCAL }), ['auto', 'es', 'zh'])).toEqual(['auto', 'zh', 'en', 'yue', 'ja', 'ko'])
    expect(offeredLanguages(null, ['auto'])).toEqual([])
  })
})

function composer(initial: SpeechCatalog, options: { signIn?: boolean; vibedevSignIn?: boolean; navigable?: boolean } = {}) {
  const capture = Object.assign(new Recording(() => {}), { start: vi.fn<Recording['start']>(async () => {}), stop: vi.fn(async () => new Uint8Array(48)),
    amplitude: () => 0, dispose: vi.fn(async () => {}) })
  const inputActions = { notify: vi.fn(), insertQuote: () => false, captureInsertion: vi.fn(() => ({ start: 0, end: 0, draftRev: 1 })),
    insertText: vi.fn(() => true), setDraft: vi.fn(), persistDraft: vi.fn(), addAttachments: vi.fn(() => true), removeAttachment: vi.fn(),
    pruneAttachments: vi.fn(), submit: vi.fn() }
  const readiness = createSnapshotStore<SpeechReadiness>({ connected: true, error: null, catalog: initial })
  const settle = Promise.withResolvers<RemoteResult<Transcript>>()
  const transcribe = vi.fn<(request: TranscriptionRequest, signal: AbortSignal) => Promise<RemoteResult<Transcript>>>(() => settle.promise)
  const props: VoiceInputProps = { sessionId: 'one' as SessionId, inputActions, transcribe, locked: false, onActiveChange: vi.fn(),
    openSettings: vi.fn(), prepare: vi.fn(async () => {}), cancelPreparation: vi.fn(async () => {}), configure: vi.fn(async () => {}),
    selectMicrophone: vi.fn(), useMicrophoneDevice: bindSnapshotSelector(createSnapshotStore({ id: '', label: '' })),
    useSpeechReadiness: bindSnapshotSelector(readiness), createRecording: () => capture,
    usePluginNavigation: bindSnapshotSelector(createSnapshotStore(options.navigable ?? true)),
    useAccountSignIn: bindSnapshotSelector(createSnapshotStore(options.signIn ?? true)),
    useVibedevSignIn: bindSnapshotSelector(createSnapshotStore(options.vibedevSignIn ?? true)), signIn: vi.fn(), t }
  render(<VoiceInput {...props} />)
  return { props, settle, transcribe, inputActions, readiness }
}

async function record(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await screen.findByRole('button', { name: zh.stop })
}

describe('composer', () => {
  it('marks cloud recognition in the tooltip and transcription status without a recording badge', async () => {
    const b = composer(catalog({ cloud: { phase: 'ready' }, local: { phase: 'unprepared' } }))
    fireEvent.pointerEnter(screen.getByRole('button', { name: zh.start }).parentElement!)
    expect((await screen.findByRole('tooltip')).textContent).toBe(zh.dictateCloud)
    await record()
    expect(screen.getByRole('img', { name: zh.recording })).toBeTruthy()
    expect(screen.queryByText('云端')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.stop }))
    expect(await screen.findByText(zh.transcribingCloud)).toBeTruthy()
    // The status follows the provider this recording was sent to, not a selection that changed meanwhile.
    act(() => { b.readiness.set({ connected: true, error: null, catalog: catalog({ cloud: signedOut, local: { phase: 'ready' }, selected: LOCAL }) }) })
    expect(screen.getByText(zh.transcribingCloud)).toBeTruthy()
    const [sent] = b.transcribe.mock.calls[0]!
    expect(Object.keys(sent).sort()).toEqual(['audioBase64', 'language', 'providerId'])
    expect([sent.providerId, sent.language]).toEqual([CLOUD, 'zh'])
    act(() => { b.settle.resolve({ ok: true, value: { text: '你好', audioSeconds: 1, inferenceSeconds: 1 } }) })
    await waitFor(() => { expect(b.inputActions.insertText).toHaveBeenCalledWith('你好', { start: 0, end: 0, draftRev: 1 }) })
  })

  async function fail(b: ReturnType<typeof composer>, code: SpeechFailureCode | undefined): Promise<void> {
    await record()
    fireEvent.click(screen.getByRole('button', { name: zh.stop }))
    await waitFor(() => { expect(b.transcribe).toHaveBeenCalledOnce() })
    act(() => { b.settle.resolve({ ok: false, error: new RemoteError('speech/transcription-failed', 'HTTP 503',
      code === undefined ? { reason: 'HTTP 503' } : { reason: 'HTTP 503', code }) }) })
  }

  it('localizes classified failures and offers sign-in after an expired account', async () => {
    const b = composer(catalog({ cloud: { phase: 'ready' } }))
    await fail(b, 'sign-in-required')
    expect(await screen.findByText(zh['failure.sign-in-required'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.signIn }))
    expect(b.props.signIn).toHaveBeenCalledExactlyOnceWith('deepseek')
    expect(screen.queryByText(zh['failure.sign-in-required'])).toBeNull()
  })

  it('names the VibeDev account after its recognizer rejects the sign-in, and opens only its entry', async () => {
    const b = composer(catalog({ vibedev: { phase: 'ready' }, cloud: { phase: 'ready' }, mode: 'explicit', selected: VIBEDEV }))
    await fail(b, 'sign-in-required')
    expect(await screen.findByText('VibeDev 登录已失效，请重新登录')).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.signIn })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh['vibedev.signIn'] }))
    expect(b.props.signIn).toHaveBeenCalledExactlyOnceWith('vibedev')
    cleanup()
    // DeepSeek's entry does not stand in for a missing VibeDev one.
    const absent = composer(catalog({ vibedev: { phase: 'ready' }, mode: 'explicit', selected: VIBEDEV }), { vibedevSignIn: false })
    await fail(absent, 'sign-in-required')
    expect(await screen.findByText(zh['vibedev.failure.sign-in-required'])).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^登录/ })).toBeNull()
  })

  it('names the VibeDev balance and offers local recognition once VibeDev\'s allowance is used up', async () => {
    const b = composer(catalog({ vibedev: { phase: 'ready' }, local: { phase: 'standby' }, mode: 'explicit', selected: VIBEDEV }))
    await fail(b, 'quota-exceeded')
    expect(await screen.findByText(zh['vibedev.failure.quota-exceeded'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.useLocal }))
    await waitFor(() => { expect(b.props.configure).toHaveBeenCalledWith({ providerId: LOCAL }) })
  })

  it('names VibeDev\'s key, not DeepSeek\'s, when VibeDev\'s recognizer rejects an API key', async () => {
    const b = composer(catalog({ vibedev: { phase: 'ready' }, mode: 'explicit', selected: VIBEDEV }))
    await fail(b, 'api-key-invalid')
    expect(await screen.findByText(zh['vibedev.failure.api-key-invalid'])).toBeTruthy()
    expect(screen.queryByText(zh['failure.api-key-invalid'])).toBeNull()
  })

  it('omits sign-in recovery while the account UI offers no entry and keeps unclassified messages', async () => {
    const b = composer(catalog({ cloud: { phase: 'ready' } }), { signIn: false })
    await fail(b, 'sign-in-required')
    expect(await screen.findByText(zh['failure.sign-in-required'])).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.signIn })).toBeNull()
    cleanup()
    const plain = composer(catalog({ cloud: { phase: 'ready' } }))
    await fail(plain, undefined)
    expect(await screen.findByText('语音识别失败：HTTP 503')).toBeTruthy()
  })

  it('reports a rejected API key without a recovery action', async () => {
    const b = composer(catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' } }))
    await fail(b, 'api-key-invalid')
    expect(await screen.findByText(zh['failure.api-key-invalid'])).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.signIn })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.useLocal })).toBeNull()
  })

  it('keeps the microphone from recording until the switch to local recognition reaches the catalog', async () => {
    const b = composer(catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' } }))
    await fail(b, 'service-unavailable')
    fireEvent.click(await screen.findByRole('button', { name: zh.useLocal }))
    await waitFor(() => { expect(b.props.configure).toHaveBeenCalledWith({ providerId: LOCAL }) })
    expect(screen.queryByRole('button', { name: zh.start })).toBeNull()
    expect(screen.getByRole('button', { name: zh['setupPrompt.trigger'] })).toBeTruthy()
    act(() => { b.readiness.set({ connected: true, error: null, catalog: catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' }, mode: 'explicit', selected: LOCAL }) }) })
    expect(await screen.findByRole('button', { name: zh.start })).toBeTruthy()
  })

  it('switches to local recognition after a cloud outage and opens setup for an unprepared model', async () => {
    const b = composer(catalog({ cloud: { phase: 'ready' }, local: { phase: 'unprepared' } }))
    await fail(b, 'service-unavailable')
    expect(await screen.findByText(zh['failure.service-unavailable'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.useLocal }))
    await waitFor(() => { expect(b.props.openSettings).toHaveBeenCalledOnce() })
    expect(b.props.configure).toHaveBeenCalledWith({ providerId: LOCAL })
  })

  it('switches to a prepared local model without leaving the composer', async () => {
    const b = composer(catalog({ cloud: signedOut, local: { phase: 'standby' }, mode: 'explicit' }))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: zh.useLocal }))
    await waitFor(() => { expect(b.props.configure).toHaveBeenCalledWith({ providerId: LOCAL }) })
    expect(b.props.openSettings).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('offers local recognition once the daily cloud allowance is used up', async () => {
    const b = composer(catalog({ cloud: { phase: 'ready' }, local: { phase: 'standby' } }))
    await fail(b, 'quota-exceeded')
    expect(await screen.findByText(zh['failure.quota-exceeded'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.useLocal }))
    await waitFor(() => { expect(b.props.configure).toHaveBeenCalledWith({ providerId: LOCAL }) })
    expect(b.props.openSettings).not.toHaveBeenCalled()
    cleanup()
    const cloudOnly = composer(catalog({ cloud: { phase: 'ready' } }))
    await fail(cloudOnly, 'quota-exceeded')
    expect(await screen.findByText(zh['failure.quota-exceeded'])).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.useLocal })).toBeNull()
  })

  it('reports a failed switch to local recognition in the toolbar', async () => {
    const b = composer(catalog({ cloud: signedOut, local: { phase: 'ready' }, mode: 'explicit' }))
    vi.mocked(b.props.configure).mockRejectedValueOnce(new Error('settings are read-only'))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    const dialog = screen.getByRole('dialog', { name: zh['signInPrompt.title'] })
    fireEvent.click(within(dialog).getByRole('button', { name: zh.useLocal }))
    expect(await screen.findByText('语音识别失败：settings are read-only')).toBeTruthy()
    expect(b.props.openSettings).not.toHaveBeenCalled()
  })

  it('asks a signed-out user of explicit cloud recognition to sign in before recording', () => {
    const b = composer(catalog({ cloud: signedOut, local: { phase: 'ready' }, mode: 'explicit' }))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    const dialog = screen.getByRole('dialog', { name: zh['signInPrompt.title'] })
    expect(within(dialog).getByText(zh['signInPrompt.body'])).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: zh.useLocal })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: zh.signIn }))
    expect(b.props.signIn).toHaveBeenCalledExactlyOnceWith('deepseek')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(b.transcribe).not.toHaveBeenCalled()
  })

  it('asks a signed-out user of VibeDev cloud recognition to sign in to VibeDev before recording', () => {
    const b = composer(catalog({ vibedev: signedOut, cloud: signedOut, local: { phase: 'ready' }, mode: 'explicit', selected: VIBEDEV }))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    const dialog = screen.getByRole('dialog', { name: '云端识别需要登录 VibeDev 账号' })
    expect(within(dialog).getByText(zh['vibedev.signInPrompt.body'])).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: zh.signIn })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: zh['vibedev.signIn'] }))
    expect(b.props.signIn).toHaveBeenCalledExactlyOnceWith('vibedev')
    expect(b.transcribe).not.toHaveBeenCalled()
  })

  it('offers the VibeDev sign-in beside the local download when automatic selection falls back to an unprepared model', () => {
    const b = composer(catalog({ vibedev: signedOut, cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    const dialog = screen.getByRole('dialog', { name: zh['choicePrompt.title'] })
    expect(within(dialog).getByText('登录 VibeDev 账号后即可使用云端识别，无需下载模型。也可以下载本地模型，录音只在运行 VibeDev 的机器上识别。')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: zh['choicePrompt.download'] })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: zh['vibedev.signIn'] }))
    expect(b.props.signIn).toHaveBeenCalledExactlyOnceWith('vibedev')
    cleanup()
    // Without the VibeDev entry the prompt still names VibeDev and offers the download, but no sign-in.
    composer(catalog({ vibedev: signedOut, cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }), { vibedevSignIn: false })
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    const without = screen.getByRole('dialog', { name: zh['choicePrompt.title'] })
    expect(within(without).getByText(zh['vibedev.choicePrompt.body'])).toBeTruthy()
    expect(within(without).queryByRole('button', { name: /^登录/ })).toBeNull()
  })

  it('signed in to DeepSeek only with no local model, offers the local download or the VibeDev sign-in and never DeepSeek', () => {
    const b = composer(catalog({ vibedev: signedOut, cloud: { phase: 'ready' }, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    const dialog = screen.getByRole('dialog', { name: zh['choicePrompt.title'] })
    expect(within(dialog).getByText(zh['vibedev.choicePrompt.body'])).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: zh.signIn })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: zh['choicePrompt.download'] }))
    expect(b.props.openSettings).toHaveBeenCalledOnce()
    expect([b.props.signIn, b.props.configure, b.transcribe].map(spy => vi.mocked(spy).mock.calls.length)).toEqual([0, 0, 0])
  })

  it('offers only the local setup when no cloud provider of the automatic order waits, as with an older account plugin', () => {
    const b = composer(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    const dialog = screen.getByRole('dialog', { name: zh['setupPrompt.title'] })
    expect(within(dialog).getByText(zh['setupPrompt.body'])).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: /^登录/ })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: zh['setupPrompt.open'] }))
    expect(b.props.openSettings).toHaveBeenCalledOnce()
  })

  it('omits the sign-in button without a sign-in entry and offers both paths for automatic selection', () => {
    composer(catalog({ cloud: signedOut, mode: 'explicit' }), { signIn: false })
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    let dialog = screen.getByRole('dialog', { name: zh['signInPrompt.title'] })
    expect(within(dialog).getByText(zh['signInPrompt.body'])).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: zh.signIn })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: zh['setupPrompt.later'] }))
    cleanup()
    const b = composer(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL }))
    fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
    dialog = screen.getByRole('dialog', { name: zh['choicePrompt.title'] })
    fireEvent.click(within(dialog).getByRole('button', { name: zh['choicePrompt.download'] }))
    expect(b.props.openSettings).toHaveBeenCalledOnce()
  })
})

function preferences(initial: SpeechCatalog, signIn = true, vibedevSignIn = signIn) {
  const store = createSnapshotStore<SpeechReadiness>({ connected: true, error: null, catalog: initial })
  const props = { useSpeechReadiness: bindSnapshotSelector(store), configure: vi.fn(async () => {}), t,
    useMicrophoneDevice: bindSnapshotSelector(createSnapshotStore({ id: '', label: '' })), selectMicrophone: vi.fn(),
    createRecording: () => new Recording(() => {}), prepare: vi.fn(async () => {}), cancelPreparation: vi.fn(async () => {}),
    useAccountSignIn: bindSnapshotSelector(createSnapshotStore(signIn)),
    useVibedevSignIn: bindSnapshotSelector(createSnapshotStore(vibedevSignIn)), signIn: vi.fn() }
  render(<VoicePreparation {...props} />)
  return { props, store }
}

describe('preferences', () => {
  const cardIds = (): (string | null)[] => [...document.querySelectorAll('[data-speech-provider]')].map(card => card.getAttribute('data-speech-provider'))
  it('offers the automatic preference and explains its current choice, cost, and guide', async () => {
    const b = preferences(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL }))
    const service = screen.getByLabelText<HTMLSelectElement>(zh.provider)
    expect(service.value).toBe('auto')
    expect(within(service).getAllByRole('option').map(option => option.textContent))
      .toEqual([zh.providerAuto, 'SenseVoiceSmall (INT8) 本地识别', 'DeepSeek 云端识别'])
    expect(screen.getByText('当前使用：SenseVoiceSmall (INT8) 本地识别')).toBeTruthy()
    expect(screen.getByText(zh.cloudBilling)).toBeTruthy()
    const guide = screen.getByRole<HTMLAnchorElement>('link', { name: zh.cloudGuide })
    expect([guide.href, guide.target, guide.rel]).toEqual(['https://api-docs.deepseek.com/zh-cn/guides/asr', '_blank', 'noopener noreferrer'])
    expect(screen.getByText(zh['selection.autoHelp'])).toBeTruthy()
    expect(screen.getAllByText(/本地识别$/).length).toBeGreaterThan(0)
    // Automatic lists cloud before local regardless of which one is in use.
    expect(cardIds()).toEqual([CLOUD, LOCAL])
    expect(screen.getByText(zh['unavailable.sign-in-required'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.signIn }))
    expect(b.props.signIn).toHaveBeenCalledExactlyOnceWith('deepseek')
    fireEvent.change(service, { target: { value: CLOUD } })
    await waitFor(() => { expect(b.props.configure).toHaveBeenCalledWith({ providerId: CLOUD }) })
    fireEvent.change(service, { target: { value: 'auto' } })
    await waitFor(() => { expect(b.props.configure).toHaveBeenCalledWith({ providerId: 'auto' }) })
  })

  it('offers the languages some provider lists and notes that cloud recognition detects the language', async () => {
    const b = preferences(catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' }, language: 'zh' }))
    const language = screen.getByLabelText<HTMLSelectElement>(zh.language)
    expect(language.disabled).toBe(false)
    expect(language.value).toBe('zh')
    expect(within(language).getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['auto', 'zh', 'en', 'ja', 'yue', 'ko'])
    expect(within(language).getAllByRole('option').map(option => option.textContent).slice(0, 3)).toEqual([zh.auto, zh.zh, zh.en])
    expect(screen.getByText(zh['languageFallback.cloud'])).toBeTruthy()
    fireEvent.change(language, { target: { value: 'en' } })
    await waitFor(() => { expect(b.props.configure).toHaveBeenCalledWith({ language: 'en' }) })
    expect(cardIds()).toEqual([CLOUD, LOCAL])
    expect(screen.getByText(zh.cloudReady)).toBeTruthy()
    act(() => { b.store.set({ connected: true, error: null, catalog: catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' }, mode: 'explicit', selected: LOCAL, language: 'zh' }) }) })
    expect(screen.queryByText(zh['languageFallback.cloud'])).toBeNull()
    expect(screen.queryByText(zh.cloudBilling)).toBeNull()
    expect(cardIds()).toEqual([LOCAL])
    act(() => { b.store.set({ connected: true, error: null, catalog: catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' }, mode: 'explicit', selected: LOCAL, language: 'es' }) }) })
    expect(screen.getByText('本地识别不支持西班牙语，将自动识别')).toBeTruthy()
    act(() => { b.store.set({ connected: true, error: null, catalog: catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' }, mode: 'explicit', selected: CLOUD, language: 'auto' }) }) })
    expect(screen.queryByText(zh['languageFallback.cloud'])).toBeNull()
    expect(screen.getByText(zh.cloudBilling)).toBeTruthy()
    expect(cardIds()).toEqual([CLOUD])
  })

  it('hides sign-in without an account entry', () => {
    preferences(catalog({ cloud: signedOut, mode: 'explicit' }), false)
    expect(screen.queryByRole('button', { name: zh.signIn })).toBeNull()
  })

  it('leads Automatic with VibeDev: its card, its cost, its sign-in, and DeepSeek last and unbilled', () => {
    const b = preferences(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, vibedev: signedOut, selected: LOCAL, order: VIBEDEV_ORDER }))
    // Automatic's own providers come in its order; DeepSeek's recognizer, outside it, follows them.
    expect(cardIds()).toEqual([VIBEDEV, LOCAL, CLOUD])
    expect(screen.getByText('自动：已登录 VibeDev 时使用 VibeDev 云端识别，否则使用本地识别；DeepSeek 云端识别不参与自动选择，需要时请在识别服务中手动选择')).toBeTruthy()
    expect(screen.queryByText(zh['selection.autoHelp'])).toBeNull()
    // Automatic never picks DeepSeek's recognizer, so only VibeDev's cost shows.
    expect(screen.getByText(zh['vibedev.cloudBilling'])).toBeTruthy()
    expect(screen.queryByText(zh.cloudBilling)).toBeNull()
    expect(screen.queryByRole('link', { name: zh.cloudGuide })).toBeNull()
    const vibedevCard = document.querySelector<HTMLElement>(`[data-speech-provider="${VIBEDEV}"]`)!
    expect(within(vibedevCard).getByText('登录 VibeDev 账号后即可使用，无需下载模型')).toBeTruthy()
    fireEvent.click(within(vibedevCard).getByRole('button', { name: zh['vibedev.signIn'] }))
    expect(b.props.signIn).toHaveBeenLastCalledWith('vibedev')
    const deepSeekCard = document.querySelector<HTMLElement>(`[data-speech-provider="${CLOUD}"]`)!
    expect(within(deepSeekCard).getByText(zh['unavailable.sign-in-required'])).toBeTruthy()
    fireEvent.click(within(deepSeekCard).getByRole('button', { name: zh.signIn }))
    expect(b.props.signIn).toHaveBeenLastCalledWith('deepseek')
  })

  it('states only VibeDev\'s cost for an explicit VibeDev choice and offers each sign-in only while its entry exists', () => {
    preferences(catalog({ cloud: { phase: 'ready' }, vibedev: { phase: 'ready' }, mode: 'explicit', selected: VIBEDEV }))
    expect(screen.getByText(zh['vibedev.cloudBilling'])).toBeTruthy()
    expect(screen.queryByText(zh.cloudBilling)).toBeNull()
    expect(screen.queryByRole('link', { name: zh.cloudGuide })).toBeNull()
    cleanup()
    preferences(catalog({ cloud: signedOut, vibedev: signedOut, local: { phase: 'ready' } }), true, false)
    expect(screen.queryByRole('button', { name: zh['vibedev.signIn'] })).toBeNull()
    expect(screen.getByRole('button', { name: zh.signIn })).toBeTruthy()
    cleanup()
    // Chosen explicitly, DeepSeek's recognizer states its own cost and guide.
    preferences(catalog({ cloud: { phase: 'ready' }, vibedev: { phase: 'ready' }, mode: 'explicit', selected: CLOUD, order: VIBEDEV_ORDER }))
    expect(screen.getByText(zh.cloudBilling)).toBeTruthy()
    expect(screen.getByRole('link', { name: zh.cloudGuide })).toBeTruthy()
    expect(screen.queryByText(zh['vibedev.cloudBilling'])).toBeNull()
  })

  it('describes a local-only Automatic without any cloud cost when no VibeDev recognizer is registered', () => {
    const b = preferences(catalog({ cloud: { phase: 'ready' }, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }))
    expect(screen.getByText(zh['selection.autoHelpLocal'])).toBeTruthy()
    expect(screen.queryByText(zh.cloudBilling)).toBeNull()
    expect(cardIds()).toEqual([LOCAL, CLOUD])
    // DeepSeek stays one choice away.
    fireEvent.change(screen.getByLabelText<HTMLSelectElement>(zh.provider), { target: { value: CLOUD } })
    expect(b.props.configure).toHaveBeenCalledWith({ providerId: CLOUD })
  })

  it('states DeepSeek\'s cost under Automatic while a saved order still lists DeepSeek', () => {
    preferences(catalog({ cloud: { phase: 'ready' }, local: { phase: 'ready' }, vibedev: signedOut, selected: CLOUD, order: [CLOUD, LOCAL] }))
    expect(screen.getByText(zh['selection.autoHelp'])).toBeTruthy()
    expect(screen.getByText(zh.cloudBilling)).toBeTruthy()
    expect(screen.queryByText(zh['vibedev.cloudBilling'])).toBeNull()
    expect(cardIds()).toEqual([CLOUD, LOCAL, VIBEDEV])
  })
})

describe('activation prompt', () => {
  function prompt(initial: SpeechCatalog, vibedevSignIn = true) {
    const onDismiss = vi.fn(), onOpenDetails = vi.fn(), signIn = vi.fn()
    const props = { packageName: 'voice-bundle', t, onDismiss, onOpenDetails, signIn,
      useSpeechReadiness: bindSnapshotSelector(createSnapshotStore<SpeechReadiness>({ connected: true, error: null, catalog: initial })),
      useAccountSignIn: bindSnapshotSelector(createSnapshotStore(true)),
      useVibedevSignIn: bindSnapshotSelector(createSnapshotStore(vibedevSignIn)) } as VoiceSetupPromptProps
    render(<VoiceSetupPrompt {...props} />)
    return { onDismiss, onOpenDetails, signIn }
  }

  it('enables a signed-in cloud selection without a prompt', () => {
    const b = prompt(catalog({ cloud: { phase: 'ready' }, local: { phase: 'unprepared' } }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(b.onDismiss).toHaveBeenCalled()
  })

  it('makes signing in the primary choice when automatic selection falls back to an unprepared model', () => {
    const b = prompt(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL }))
    const dialog = screen.getByRole('dialog', { name: zh['choicePrompt.title'] })
    const primary = within(dialog).getByRole('button', { name: zh.signIn })
    expect(primary.hasAttribute('data-modal-autofocus')).toBe(true)
    fireEvent.click(primary)
    expect(b.onDismiss).toHaveBeenCalled()
    expect(b.signIn).toHaveBeenCalledExactlyOnceWith('deepseek')
  })

  it('makes the VibeDev sign-in the primary choice while VibeDev\'s recognizer waits for it', () => {
    const b = prompt(catalog({ cloud: signedOut, vibedev: signedOut, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }))
    const dialog = screen.getByRole('dialog', { name: zh['choicePrompt.title'] })
    expect(within(dialog).getByText(zh['vibedev.choicePrompt.body'])).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: zh.signIn })).toBeNull()
    const primary = within(dialog).getByRole('button', { name: zh['vibedev.signIn'] })
    expect(primary.hasAttribute('data-modal-autofocus')).toBe(true)
    fireEvent.click(primary)
    expect(b.signIn).toHaveBeenCalledExactlyOnceWith('vibedev')
    cleanup()
    prompt(catalog({ cloud: signedOut, vibedev: signedOut, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }), false)
    const without = screen.getByRole('dialog', { name: zh['choicePrompt.title'] })
    expect(within(without).queryByRole('button', { name: /^登录/ })).toBeNull()
    expect(within(without).getByRole('button', { name: zh['choicePrompt.download'] }).hasAttribute('data-modal-autofocus')).toBe(true)
  })

  it('offers only the local setup on activation when DeepSeek, outside the automatic order, is the only one signed out', () => {
    const b = prompt(catalog({ cloud: signedOut, local: { phase: 'unprepared' }, selected: LOCAL, order: VIBEDEV_ORDER }))
    const dialog = screen.getByRole('dialog', { name: zh['setupPrompt.title'] })
    expect(within(dialog).queryByRole('button', { name: /^登录/ })).toBeNull()
    const primary = within(dialog).getByRole('button', { name: zh['setupPrompt.open'] })
    expect(primary.hasAttribute('data-modal-autofocus')).toBe(true)
    fireEvent.click(primary)
    expect(b.onOpenDetails).toHaveBeenCalledOnce()
    expect(b.signIn).not.toHaveBeenCalled()
  })

  it('enables a signed-in VibeDev selection without a prompt', () => {
    const b = prompt(catalog({ cloud: signedOut, vibedev: { phase: 'ready' }, local: { phase: 'unprepared' }, selected: VIBEDEV }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(b.onDismiss).toHaveBeenCalled()
  })
})
