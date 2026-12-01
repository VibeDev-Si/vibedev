/** VibeDev's recognizer order from the bundle patch, across the sign-in states of both accounts and the local models. */
import { readFile } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import SpeechToText from '@deepseek-ai/dsh-experimental-speech-to-text'
import type { SpeechPreparationState, SpeechProvider, SpeechProviderId } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { afterEach, expect, it } from 'vitest'

/** The `speech-to-text` row fields the bundle states. */
interface SpeechRow {
  readonly id: string
  readonly config?: { readonly defaultProvider: string; readonly autoOrder: readonly string[] }
}

const READY: SpeechPreparationState = { phase: 'ready' }
const SIGNED_OUT: SpeechPreparationState = { phase: 'unavailable', reason: 'sign-in-required' }
/** Downloaded local models: the worker wakes when a recording starts. */
const PREPARED: SpeechPreparationState = { phase: 'standby' }
const UNPREPARED: SpeechPreparationState = { phase: 'unprepared' }

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => root.fiber.dispose())) })

async function speechConfig(): Promise<NonNullable<SpeechRow['config']>> {
  const patch = parseEntryYaml(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')) as { insert?: SpeechRow[] }[]
  const config = patch.flatMap(item => item.insert ?? []).find(row => row.id === 'speech-to-text')?.config
  if (config === undefined) throw new Error('the bundle patch inserts no configured speech-to-text row')
  return config
}

function provider(id: string, location: 'cloud' | 'host-local', state: SpeechPreparationState): SpeechProvider {
  return {
    info: { id: id as SpeechProviderId, name: id, location, languages: ['auto'] },
    preparation: { snapshot: () => state, subscribe: () => () => {}, prepare: () => {}, cancel: async () => {} },
    transcribe: async () => { throw new Error('Selection must not transcribe') },
  }
}

/** Register the bundle's two recognizers and, when the account plugin provides it, VibeDev's; read the observation. */
async function observe(states: { vibedev?: SpeechPreparationState; deepseek: SpeechPreparationState; local: SpeechPreparationState }) {
  const ctx = new Context()
  roots.push(ctx)
  const config = await speechConfig()
  await ctx.plugin(SpeechToText, { defaultProvider: config.defaultProvider, autoOrder: [...config.autoOrder] })
  const speech = ctx.get('speechToText')!
  speech.register(provider('sensevoice-local', 'host-local', states.local))
  speech.register(provider('deepseek-asr', 'cloud', states.deepseek))
  if (states.vibedev !== undefined) speech.register(provider('vibedev-asr', 'cloud', states.vibedev))
  return speech.snapshot()
}

it('selects Automatic with VibeDev cloud first and local SenseVoice next, leaving DeepSeek cloud out of the order', async () => {
  expect(await speechConfig()).toEqual({ defaultProvider: 'auto', autoOrder: ['vibedev-asr', 'sensevoice-local'] })
  // The Client reads the order from the observation to tell which cloud recognizers Automatic may use.
  expect((await observe({ deepseek: READY, local: PREPARED })).autoOrder).toEqual(['vibedev-asr', 'sensevoice-local'])
})

it.each([
  ['signed in to VibeDev only, local models prepared', { vibedev: READY, deepseek: SIGNED_OUT, local: PREPARED }, 'vibedev-asr'],
  ['signed in to VibeDev only, local models unprepared', { vibedev: READY, deepseek: SIGNED_OUT, local: UNPREPARED }, 'vibedev-asr'],
  ['signed in to both accounts', { vibedev: READY, deepseek: READY, local: UNPREPARED }, 'vibedev-asr'],
  ['signed in to DeepSeek only, local models prepared', { vibedev: SIGNED_OUT, deepseek: READY, local: PREPARED }, 'sensevoice-local'],
  // DeepSeek's ready recognizer is outside the order, so its account is never billed automatically; the Client offers
  // the local download beside the VibeDev sign-in.
  ['signed in to DeepSeek only, local models unprepared', { vibedev: SIGNED_OUT, deepseek: READY, local: UNPREPARED }, 'sensevoice-local'],
  ['signed in to neither, local models prepared', { vibedev: SIGNED_OUT, deepseek: SIGNED_OUT, local: PREPARED }, 'sensevoice-local'],
  ['signed in to neither, local models unprepared', { vibedev: SIGNED_OUT, deepseek: SIGNED_OUT, local: UNPREPARED }, 'sensevoice-local'],
  // Both ordered recognizers refuse; the first one explains why, VibeDev's sign-in.
  ['signed in to neither, local preparation failed', { vibedev: SIGNED_OUT, deepseek: SIGNED_OUT, local: { phase: 'failed', message: 'download failed' } }, 'vibedev-asr'],
  // An account plugin without vibedev-asr leaves local SenseVoice as the whole order; DeepSeek still needs a choice.
  ['an account plugin without vibedev-asr, signed in to DeepSeek, local models unprepared', { deepseek: READY, local: UNPREPARED }, 'sensevoice-local'],
  ['an account plugin without vibedev-asr, signed in to DeepSeek, local models prepared', { deepseek: READY, local: PREPARED }, 'sensevoice-local'],
  ['an account plugin without vibedev-asr, signed in to neither', { deepseek: SIGNED_OUT, local: UNPREPARED }, 'sensevoice-local'],
] as const)('uses the expected recognizer when %s', async (_state, states, expected) => {
  expect((await observe(states)).selection).toMatchObject({ mode: 'auto', providerId: expected })
})
