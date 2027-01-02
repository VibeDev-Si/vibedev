/** Source-safe lifecycle for the optional speech Remote and browser UI. */
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-experimental-api-speech-to-text/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { VoiceInput, type VoiceInputInjected } from './VoiceInput.tsx'
import { Recording } from './audio.ts'
import { createMicrophoneDeviceStore } from './microphone-device.ts'
import { en, ja, es, fr, de, ru, pt, NS, zh } from './locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-account/client'
import { observeReadiness } from './readiness.ts'
import { VoicePreparation } from './PreparationCard.tsx'
import { VoiceSetupPrompt } from './VoiceSetupPrompt.tsx'

/** Value mirror of the `FiberState.FAILED` const enum member, which has no runtime object to import. */
const FIBER_FAILED = 3 as FiberState.FAILED

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Cross-plugin entry to the VibeDev sign-in. The VibeDev account plugin (`@vibedev-si/dsh-vibedev` 0.12.0 and
     * later) provides it while this Peer may view the VibeDev account; older releases never do.
     */
    vibedevSignIn: {
      /** Show the VibeDev sign-in; call it from the user's click. */
      open(): void
    }
  }
}

export const inject = ['remote', 'slots', 'locale']

/** Follow a Client service that is provided only while the current Peer may use it, such as a sign-in entry. */
function presence(ctx: Context, service: 'pluginNavigation' | 'accountSignIn' | 'vibedevSignIn'): SnapshotStore<boolean> {
  const present = createSnapshotStore(false)
  ctx.inject([service], (scope: Context) => {
    scope.effect(() => {
      present.set(true)
      return () => { present.set(false) }
    }, `voice-input: ${service} presence`)
  })
  return present
}

function registerUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }))
  const recordings = new Set<Recording>()
  const microphone = createMicrophoneDeviceStore()
  const readiness = observeReadiness(ctx)
  ctx.effect(() => readiness.dispose)
  ctx.effect(() => async () => { await Promise.all([...recordings].map(recording => recording.dispose())) })
  // The Plugins page provides its navigation, and DeepSeek's account UI and the VibeDev account plugin each their sign-in,
  // only while the current Peer may use them.
  const pluginNavigation = presence(ctx, 'pluginNavigation')
  const accountSignIn = presence(ctx, 'accountSignIn'), vibedevSignIn = presence(ctx, 'vibedevSignIn')
  const actions: VoiceInputInjected = {
    openSettings: () => { ctx.get('pluginNavigation')?.openBundle('@deepseek-ai/dsh-experimental-voice-input-bundle') },
    signIn: (account) => { (account === 'vibedev' ? ctx.get('vibedevSignIn') : ctx.get('accountSignIn'))?.open() },
    hooks: { speechReadiness: readiness.state, microphoneDevice: microphone, pluginNavigation, accountSignIn, vibedevSignIn },
    selectMicrophone: (device) => { microphone.set(device) },
    createRecording: () => {
      const recording = new Recording(() => { recordings.delete(recording) }, microphone.getSnapshot().id)
      recordings.add(recording)
      return recording
    },
    transcribe: async (request, signal) =>
      await ctx.remote.speech.transcribe(request, signal),
    configure: async (patch) => { const result = await ctx.remote.speech.configure(patch); if (!result.ok) throw result.error },
    prepare: async (providerId, options) => {
      const result = await ctx.remote.speech.prepare(providerId, options); if (!result.ok) throw result.error
    },
    cancelPreparation: async (providerId) => {
      const result = await ctx.remote.speech.cancelPreparation(providerId); if (!result.ok) throw result.error
    },
  }
  ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({
    name: 'conversation.input.activity', locale: NS, inject: () => actions,
  }, VoiceInput))
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config',
    key: '@deepseek-ai/dsh-experimental-voice-input-bundle', locale: NS, inject: () => actions,
  }, VoicePreparation))
  ctx.slots.inject('plugins.bundle.activation', () => ctx.slots.register({ name: 'plugins.bundle.activation',
    key: '@deepseek-ai/dsh-experimental-voice-input-bundle', locale: NS, inject: () => actions,
  }, VoiceSetupPrompt))

}

/**
 * Mount this experimental namespace without adding it to stable API Remotes.
 * @param ctx - Client runtime owning the Remote, dictionaries and slots.
 * @param contribution - generated speech Remote definitions.
 * @returns disposer joining UI and Remote withdrawal.
 */
export async function mountVoiceInput(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote:speech', 'slots', 'locale'], registerUi)
  const settled = await ui.settle()
  if (settled.state === FIBER_FAILED) { await ui.dispose(); await disposeRemote(); throw settled.reason }
  return async () => { await ui.dispose(); await disposeRemote() }
}
