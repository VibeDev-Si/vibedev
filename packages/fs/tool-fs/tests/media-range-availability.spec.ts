import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { unavailableMediaRangeError } from '../src/media-range-availability.ts'

const film = { name: 'dsh-film', availability: 'profile', installed: true, enabled: true, version: '0.11.0' }
function setup(bundles: object[], version = '0.11.0', compatible = true) {
  const ctx = new Context()
  const entry = vi.fn(() => Promise.resolve({ defaultVersion: version, versions: [{ version, compatibility: { compatible } }] }))
  ctx.provide('pluginManager', { listBundles: () => Promise.resolve(bundles) })
  ctx.provide('pluginMarket', { listIndexes: () => [{ url: 'fixture' }], entry })
  return { ctx, entry }
}

describe('range preparation when Film provides no local decoder', () => {
  it('offers installation only for a missing plugin with a compatible range-capable release', async () => {
    const { ctx, entry } = setup([{ ...film, installed: false, enabled: false, availability: 'missing' }])
    await expect(unavailableMediaRangeError(ctx)).resolves.toMatchObject({ code: 'MEDIA_RANGE_FILM_NOT_INSTALLED' })
    expect(entry).toHaveBeenCalledExactlyOnceWith('fixture', 'dsh-film')
  })

  it('tells installed, disabled and incomplete installations apart without consulting the market', async () => {
    for (const [bundle, instruction] of [
      [film, 'not ready'], [{ ...film, enabled: false }, 'disabled'],
      [{ ...film, availability: 'missing' }, 'missing files'], [{ ...film, error: { code: 'incompatible-version' } }, 'incompatible-version'],
      [{ ...film, installed: false, availability: 'installation' }, 'not ready'],
    ] as const) {
      const { ctx, entry } = setup([bundle])
      const error = await unavailableMediaRangeError(ctx)
      expect(error.code).toBe('MEDIA_RANGE_UNAVAILABLE')
      expect(error.message).toContain(instruction)
      expect(entry).not.toHaveBeenCalled()
    }
  })

  it('advises updating an older installed version and does not recommend an incompatible install', async () => {
    await expect(unavailableMediaRangeError(setup([{ ...film, version: '0.10.6' }]).ctx)).resolves.toMatchObject({ message: expect.stringContaining('Update') as unknown })
    for (const [version, compatible] of [['0.10.6', true], ['0.11.0', false], ['0.11.0-alpha.1', true]] as const) {
      await expect(unavailableMediaRangeError(setup([], version, compatible).ctx)).resolves.toMatchObject({ code: 'MEDIA_RANGE_UNAVAILABLE' })
    }
  })

  it('keeps an unavailable catalog distinct from an uninstalled plugin, and propagates cancellation', async () => {
    const { ctx, entry } = setup([])
    entry.mockRejectedValueOnce(new Error('offline'))
    await expect(unavailableMediaRangeError(ctx)).resolves.toMatchObject({ code: 'MEDIA_RANGE_UNAVAILABLE' })
    await expect(unavailableMediaRangeError(new Context())).resolves.toMatchObject({ code: 'MEDIA_RANGE_UNAVAILABLE' })
    const signal = AbortSignal.abort(new Error('stopped'))
    await expect(unavailableMediaRangeError(ctx, signal)).rejects.toBe(signal.reason)
  })
})
