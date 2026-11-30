/** VibeDev occupants for the generic browser-brand slots. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { brandComponents } from './Brand.tsx'
import { dictionaries } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { /** The product name in the sidebar and the marks' accessible label. */ vibedevBrand: 'name' }
}

/** Required services: the UI slot registry and the client locale for the brand name. */
export const inject = ['slots', 'locale']

/**
 * Fill the sidebar mark and name as one registration set, and the
 * blank-session hero mark on its own: each fills as soon as its declaring
 * package declares the hole, and leaves with it.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('vibedevBrand', dictionaries), 'vibedev brand: locale')
  const { VibeDevBrandMark, VibeDevBrandName, VibeDevHeroMark } = brandComponents(ctx.locale.bind('vibedevBrand'))
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark' }, VibeDevBrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name' }, VibeDevBrandName)
    }))
  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark' }, VibeDevHeroMark))
}
