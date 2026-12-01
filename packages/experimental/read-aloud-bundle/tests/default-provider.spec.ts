/** VibeDev's read-aloud bundle reads through the VibeDev account plugin's synthesizer and stays usable without it. */
import { readFile } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import ReadAloudController from '@deepseek-ai/dsh-read-aloud'
import TextToSpeech from '@deepseek-ai/dsh-text-to-speech'
import type { SynthesisAvailability, SynthesisProvider, SynthesisProviderId } from '@deepseek-ai/dsh-text-to-speech/types'
import { afterEach, expect, it } from 'vitest'

/** The `text-to-speech` row fields the bundle states. */
interface SynthesisRow {
  readonly id: string
  readonly config?: { readonly defaultProvider: string }
}

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => root.fiber.dispose())) })

async function synthesisConfig(): Promise<NonNullable<SynthesisRow['config']>> {
  const patch = parseEntryYaml(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')) as { insert?: SynthesisRow[] }[]
  const config = patch.flatMap(item => item.insert ?? []).find(row => row.id === 'text-to-speech')?.config
  if (config === undefined) throw new Error('the bundle patch inserts no configured text-to-speech row')
  return config
}

function synthesizer(id: string, availability: SynthesisAvailability) {
  const spoken: string[] = []
  const provider: SynthesisProvider = {
    info: { id: id as SynthesisProviderId, name: id, location: 'cloud', audio: { encoding: 'pcm-s16le', sampleRate: 24_000 }, maxCharacters: 100, voices: ['solo'] },
    availability: { snapshot: () => availability, subscribe: () => () => {} },
    async* synthesize(input) {
      spoken.push(input.text)
      yield new Uint8Array(480)
    },
  }
  return { provider, spoken }
}

it('configures the VibeDev account plugin\'s synthesizer', async () => {
  expect(await synthesisConfig()).toEqual({ defaultProvider: 'vibedev-tts' })
})

it('reports reading unavailable while no account plugin registers vibedev-tts, and never speaks through DeepSeek\'s', async () => {
  const ctx = new Context()
  roots.push(ctx)
  const tts = new TextToSpeech(ctx, TextToSpeech.Config(await synthesisConfig()))
  const api = new ReadAloudController(ctx, { segmentSeconds: 30, dispatchBelowSeconds: 15 })
  const stop = new AbortController()
  const statuses = api.follow(stop.signal)[Symbol.asyncIterator]()
  try {
    // An older account plugin: the Client shows no read-aloud control and the details say reading is unavailable.
    expect((await statuses.next()).value).toEqual({ state: 'unavailable', provider: 'vibedev-tts' })
    const deepSeek = synthesizer('deepseek-tts', { phase: 'ready' })
    tts.register(deepSeek.provider)
    await expect(api.sample({ voice: 'solo', language: 'zh' }, stop.signal)[Symbol.asyncIterator]().next())
      .rejects.toMatchObject({ code: 'readAloud/synthesis-failed', details: { code: 'service-unavailable' } })
    expect(deepSeek.spoken).toEqual([])
    // Account plugin 0.12.0 and later: signed out of VibeDev, the details name the VibeDev sign-in.
    tts.register(synthesizer('vibedev-tts', { phase: 'unavailable', reason: 'sign-in-required' }).provider)
    expect((await statuses.next()).value)
      .toEqual({ state: 'sign-in-required', synthesis: { voices: ['solo'], voice: 'solo', sampleRate: 24_000 }, provider: 'vibedev-tts' })
  } finally {
    stop.abort()
    await statuses.return?.()
  }
})
