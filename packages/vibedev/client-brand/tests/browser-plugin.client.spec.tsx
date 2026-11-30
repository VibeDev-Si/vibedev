// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { apply, inject } from '../src/client/index.ts'
import { brandComponents } from '../src/client/Brand.tsx'
import { dictionaries } from '../src/client/locales.ts'
import { apply as hostApply } from '../src/index.ts'

afterEach(() => {
  cleanup()
})

const HOLES = [
  'sidebar.brand.mark',
  'sidebar.brand.name',
  'conversation.hero.brand.mark',
] as const

/** The client locale as the brand reads it: one namespace, the Chinese dictionary. */
function locale() {
  const registered: string[] = []
  return {
    registered,
    service: {
      register(ns: string) { registered.push(ns); return () => { registered.splice(registered.indexOf(ns), 1) } },
      bind: () => (key: 'name') => dictionaries.zh[key],
    },
  }
}

async function bench(declare = true) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const brandLocale = locale()
  ctx.provide('locale', brandLocale.service as never)
  const declareHoles = () => slots.register({
    name: 'root',
    children: Object.fromEntries(HOLES.map(name => [name, { kind: 'single', scope: 'root' }])),
  } as never, () => null)
  const disposeHoles = declare ? declareHoles() : undefined
  return { ctx, slots, declareHoles, disposeHoles, brandLocale }
}

describe('VibeDev browser-brand plugin', () => {
  it('keeps the host Loader entry inert', () => {
    expect(hostApply).not.toThrow()
  })

  it('declares only the services it uses', () => {
    expect(inject).toEqual(['slots', 'locale'])
  })

  it('fills all three brand holes in every build profile and removes them on teardown', async () => {
    const subject = await bench()
    const fiber = subject.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    for (const hole of HOLES) expect(subject.slots.entries(hole)).toHaveLength(1)
    expect(subject.brandLocale.registered).toEqual(['vibedevBrand'])

    subject.disposeHoles?.()
    for (const hole of HOLES) expect(subject.slots.entries(hole)).toHaveLength(0)
    subject.declareHoles()
    await Promise.resolve()
    for (const hole of HOLES) expect(subject.slots.entries(hole)).toHaveLength(1)

    await fiber.dispose()
    for (const hole of HOLES) expect(subject.slots.entries(hole)).toHaveLength(0)
    expect(subject.brandLocale.registered).toEqual([])
  })

  it('waits for holes declared after apply', async () => {
    const subject = await bench(false)
    await subject.ctx.plugin({ inject: [...inject], apply }).await()
    for (const hole of HOLES) expect(subject.slots.entries(hole)).toHaveLength(0)
    subject.declareHoles()
    await Promise.resolve()
    for (const hole of HOLES) expect(subject.slots.entries(hole)).toHaveLength(1)
  })

  it('renders the glyph at each requested size and the name from the locale', () => {
    const { VibeDevBrandMark, VibeDevBrandName, VibeDevHeroMark } = brandComponents(key => dictionaries.en[key])
    const mark = render(<VibeDevBrandMark size={34} />)
    expect(mark.container.querySelector('svg')?.getAttribute('width')).toBe('34')
    expect(mark.container.querySelector('svg')?.getAttribute('aria-label')).toBe('VibeDev')
    mark.rerender(<VibeDevBrandMark size={24} />)
    expect(mark.container.querySelector('svg')?.getAttribute('width')).toBe('24')
    mark.unmount()

    // The hero passes only the size: the mark carries no class of the hero's and inherits its ink.
    const hero = render(<VibeDevHeroMark size={56} />)
    expect(hero.container.querySelector('svg')?.getAttribute('width')).toBe('56')
    expect(hero.container.querySelector('svg')?.getAttribute('class')).toBeNull()
    expect(hero.container.querySelector('svg')?.getAttribute('aria-label')).toBe('VibeDev')
    expect(hero.container.querySelectorAll('path[fill="currentColor"]')).toHaveLength(4)
    hero.unmount()

    const name = render(<VibeDevBrandName />)
    expect(name.container.textContent).toBe('VibeDev')
  })
})
