/** Which account the configured synthesizer needs, and the VibeDev sign-in entry its prompts open. */
import type {} from '@deepseek-ai/cordis'
import type { SynthesisProviderId } from '@deepseek-ai/dsh-text-to-speech/types'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Cross-plugin entry to the VibeDev sign-in. The VibeDev account plugin (`@vibedev-si/dsh-vibedev` 0.12.0 and
     * later) provides it while this Peer may view the VibeDev account; older releases never do.
     */
    vibedevSignIn: {
      /** Open the VibeDev sign-in; call it from the user's click. */
      open(): void
    }
  }
}

/** The account whose sign-in a synthesizer needs. */
export type SynthesisAccount = 'vibedev' | 'deepseek'

/**
 * Name the account a reading's sign-in needs. The VibeDev account plugin registers its synthesizer under a `vibedev-`
 * id and authenticates it with the VibeDev sign-in; any other synthesizer, DeepSeek's included, is treated as DeepSeek's.
 * @param provider - configured provider the Host reports; absent from a Host that reports none.
 * @returns `vibedev` for VibeDev's synthesizer, else `deepseek`.
 */
export function synthesisAccount(provider: SynthesisProviderId | undefined): SynthesisAccount {
  return provider?.startsWith('vibedev-') === true ? 'vibedev' : 'deepseek'
}
